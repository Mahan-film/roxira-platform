/**
 * Pure helpers of the phone line health check (see phone-check.ts), apart from the entry point so tests can import them.
 */
import { JudgeError, endsSentence, type JudgeInfo } from './brain.js';
import { cfg } from './config.js';
export interface CheckLine { ok: boolean; name: string; detail: string }

export interface Observed {
  sentences: string[];
  info: JudgeInfo;
  firstMs: number | null;
  error?: unknown;
}

const MARKUP = /[*#_`|~>]|^\s*(?:[-•]|\d{1,2}[.)])\s+|\[[^\]]*\]\([^)]*\)|https?:\/\//m;

export function errorWord(e: unknown): string {
  if (e instanceof JudgeError) {
    if (e.status === 401 || e.status === 403) return `auth (${e.status})`;
    if (e.status === 429) return 'quota (429)';
    if (e.status === 504) return 'slow (no first sentence in time)';
    return e.status >= 500 ? `server (${e.status})` : `http (${e.status})`;
  }
  return (e as Error)?.name === 'TypeError' ? 'network' : 'error';
}

export function countSentences(sentences: string[]): number {
  return sentences.filter((s) => endsSentence(s)).length + (sentences.length && !endsSentence(sentences[sentences.length - 1]) ? 1 : 0);
}

/** Pure: turns what was observed into OK/FAIL lines. */
export function evaluate(o: Observed, max = cfg.phoneMaxSentences, firstTargetMs = cfg.judgeFirstSentenceMs): CheckLine[] {
  const out: CheckLine[] = [];
  const add = (ok: boolean, name: string, detail = '') => out.push({ ok, name, detail });
  if (o.error) {
    add(false, 'judge reachable', errorWord(o.error));
    return out;
  }
  add(true, 'judge reachable');
  const done = o.info.done;
  // The server maps a valid phone-gateway key to the VIP tier; no/short/unknown key on the server means anonymous (FREE).
  const tier = String(done?.tier ?? '');
  add(tier.toUpperCase() === 'VIP', 'gateway identity', tier ? `tier ${tier.toUpperCase()}` : 'no done event');
  add(!done?.upsell, 'no upsell or busy text', done?.upsell ? 'free-tier upsell returned' : '');
  add(o.sentences.length > 0, 'answer not empty', `${o.sentences.length} piece(s)`);
  const n = countSentences(o.sentences);
  add(max <= 0 || n <= max, 'short answer', `${n} sentence(s), cap ${max || 'off'}`);
  add(!o.sentences.some((s) => MARKUP.test(s)), 'plain spoken text', 'no markdown, list marks or links');
  const ms = o.firstMs;
  add(ms !== null && ms <= firstTargetMs, 'first sentence time', ms === null ? 'none' : `${ms} ms (give-up deadline ${firstTargetMs} ms)`);
  return out;
}

/** Pure: the TTS sidecar /health body -> lines. A missing local engine is information, not a failure (edge-tts is the fallback). */
export function evaluateTts(h: Record<string, unknown> | null): CheckLine[] {
  if (!h || h.ok !== true) return [{ ok: false, name: 'tts sidecar', detail: 'no healthy answer' }];
  const local = h.local_engine_ready === true ? 'ready' : h.local_tts_enabled === true ? 'enabled but model or sherpa-onnx missing' : 'off (edge-tts in use)';
  return [
    { ok: true, name: 'tts sidecar', detail: 'up' },
    { ok: h.spoken_normaliser === true, name: 'spoken numbers', detail: h.spoken_normaliser === true ? 'normaliser on' : 'normaliser missing or off: digits are read raw' },
    { ok: true, name: 'local persian engine', detail: local },
  ];
}
