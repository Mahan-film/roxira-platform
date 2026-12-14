import { FormData } from 'undici';
import { IN_RATE, wav } from './audio.js';
import { cfg } from './config.js';
import { fetchDirect, fetchProxied } from './http.js';
import { KeyCooldowns } from './key-cooldown.js';
import { repairLegalTerms } from './legal-terms.js';

function buildForm(wavBuf: Buffer, model?: string): FormData {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wavBuf)], { type: 'audio/wav' }), 'utt.wav');
  if (model) {
    form.append('model', model);
    form.append('language', 'fa');
    form.append('temperature', '0');
    // verbose_json carries per-segment avg_logprob: the confidence gate in session.ts uses it
    form.append('response_format', 'verbose_json');
    if (cfg.sttPrompt) form.append('prompt', cfg.sttPrompt);
  }
  return form;
}

function buildAssemblyAiForm(wavBuf: Buffer): FormData {
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(wavBuf)], { type: 'audio/wav' }), 'utt.wav');
  form.append('language_code', 'fa');
  if (cfg.assemblyaiKeyterms.length > 0) {
    form.append('keyterms_prompt', JSON.stringify(cfg.assemblyaiKeyterms));
  }
  return form;
}

export interface Transcript {
  text: string;
  /** Duration-weighted Whisper avg_logprob (0 = certain); null when the provider gives none. */
  logprob: number | null;
  provider: string;
  /** why the preferred Gemini model did not give the text (status codes only), for the turn log */
  note?: string;
}

interface WhisperJson {
  text?: string;
  segments?: { start?: number; end?: number; avg_logprob?: number }[];
}

export function weightedLogprob(j: WhisperJson): number | null {
  let sum = 0;
  let dur = 0;
  for (const s of j.segments ?? []) {
    if (typeof s.avg_logprob !== 'number') continue;
    const d = Math.max(0.05, (s.end ?? 0) - (s.start ?? 0));
    sum += s.avg_logprob * d;
    dur += d;
  }
  return dur ? sum / dur : null;
}

/** Persian speech -> text. Returns '' when nothing intelligible was heard. */
export async function transcribe(
  pcm16k: Int16Array,
  signal: AbortSignal,
  doFetch: typeof fetchProxied = fetchProxied,
): Promise<string> {
  return (await transcribeDetailed(pcm16k, signal, doFetch)).text;
}

type Settled = { ok: true; text: string; model: string } | { ok: false; err: string; model: string };

const settle = (p: Promise<string>, model: string): Promise<Settled> =>
  p.then((text) => ({ ok: true as const, text, model }), (e) => ({ ok: false as const, err: (e as Error).message, model }));

/** First result with text among `ps`, or null once all failed/are empty or `ms` passed. */
function firstWithText(ps: Promise<Settled>[], ms: number): Promise<Settled | null> {
  return new Promise((resolve) => {
    let left = ps.length;
    const t = setTimeout(() => resolve(null), Math.max(0, ms));
    if (!left) { clearTimeout(t); resolve(null); }
    for (const p of ps) {
      void p.then((r) => {
        if (r.ok && r.text) { clearTimeout(t); resolve(r); }
        else if (--left === 0) { clearTimeout(t); resolve(null); }
      });
    }
  });
}

async function resolveHybridGate(
  gate: Transcript,
  gateKind: 'whisper' | 'assemblyai',
  gem: Promise<Settled>[],
  gemDone: (Settled | undefined)[],
  t0: number,
): Promise<Transcript> {
  // the preferred model (all its parallel copies) up to GEMINI_WAIT_MS; then any backup that already answered
  const preferred = cfg.geminiSttModels[0];
  const isPref = (_: unknown, i: number) => cfg.geminiSttModels[i] === preferred;
  const best = (await firstWithText(gem.filter(isPref), t0 + cfg.geminiWaitMs - Date.now()))
    ?? (await firstWithText(gem.filter((p, i) => !isPref(p, i)), 50));
  const note = best?.model === preferred ? '' : geminiNote(gemDone, preferred);
  // gate's own result, rebuilt field by field so a turn always has text and provider
  if (!best || !best.ok) {
    return {
      text: gate.text ?? '',
      logprob: gate.logprob ?? null,
      provider: gate.provider || gateKind,
      ...(note ? { note } : {}),
    };
  }
  return {
    text: best.text,
    logprob: gate.logprob,
    provider: `gemini:${best.model}+${gateKind}-gate`,
    ...(note ? { note } : {}),
  };
}

/**
 * transcribe() plus confidence.
 * hybrid (default when Gemini keys exist): Whisper and Gemini run in parallel. Whisper (~0.4 s) gives
 * avg_logprob, the gate for "real speech or noise" (Gemini invents plausible questions from noise);
 * Gemini's text is used when it arrives in time, because on real phone calls it hears Persian far
 * better (2026-11-15 call: Whisper "آخر آده رای بحث زدیه", Gemini "آخرین آرای وحدت رویه چی هستش").
 * Fallbacks when Whisper fails entirely: AssemblyAI Sync EU (if keys exist), Gemini, then Smart Judge STT.
 */
export async function transcribeDetailed(
  pcm16k: Int16Array,
  signal: AbortSignal,
  doFetch: typeof fetchProxied = fetchProxied,
  /** called with Whisper's result as soon as it is in (before Gemini), e.g. to skip the filler on echo/noise */
  onWhisper?: (w: Transcript) => void,
): Promise<Transcript> {
  const wavBuf = wav(pcm16k, IN_RATE);
  if (cfg.sttProvider === 'smartjudge') {
    return { text: await smartjudgeStt(wavBuf, signal), logprob: null, provider: 'smartjudge' };
  }
  const t0 = Date.now();
  const gctl = new AbortController();
  const stop = () => gctl.abort();
  signal.addEventListener('abort', stop, { once: true });
  const hybrid = cfg.sttMode === 'hybrid' && cfg.geminiKeys.length > 0;
  // each model starts on a different key so parallel requests do not share one key's per-minute quota
  const gem = hybrid
    ? cfg.geminiSttModels.map((m, i) => settle(geminiStt(wavBuf, gctl.signal, doFetch, m, i), m))
    : [];
  const gemDone: (Settled | undefined)[] = [];
  gem.forEach((p, i) => { void p.then((r) => { gemDone[i] = r; }); });
  try {
    let w: Transcript | null = null;
    let why = '';
    try {
      w = await whisperStt(wavBuf, signal, doFetch);
    } catch (e) {
      if (signal.aborted) throw e;
      why = (e as Error).message.slice(0, 80);
    }
    if (w) {
      onWhisper?.(w);
      // no speech, or Whisper unsure: the gate in session.ts decides (asks the caller to repeat)
      if (!hybrid || !w.text || (w.logprob !== null && w.logprob < cfg.sttMinLogprob)) return w;
      return await resolveHybridGate(w, 'whisper', gem, gemDone, t0);
    }
    if (cfg.assemblyaiKeys.length > 0) {
      let a: Transcript | null = null;
      try {
        a = await assemblyaiStt(wavBuf, signal, doFetch);
      } catch (e) {
        if (signal.aborted) throw e;
        const aWhy = (e as Error).message.slice(0, 80);
        why = why ? `${why}; ${aWhy}` : aWhy;
      }
      if (a) {
        onWhisper?.(a);
        // below confidence floor (empty text) or non-hybrid: never let Gemini hallucinate on noise
        if (!hybrid || !a.text) return a;
        return await resolveHybridGate(a, 'assemblyai', gem, gemDone, t0);
      }
    }
    // Whisper (and AssemblyAI if configured) down: Gemini alone (parallel calls already running, or started now), then Smart Judge
    const gs = gem.length ? gem : cfg.geminiKeys.length ? [settle(geminiStt(wavBuf, gctl.signal, doFetch, cfg.geminiSttModels[0], 0), cfg.geminiSttModels[0])] : [];
    const g = await firstWithText(gs, 8000);
    if (g && g.ok) return { text: g.text, logprob: null, provider: `gemini-fallback:${g.model} (${why})` };
    if (signal.aborted) throw new Error('aborted');
    if (!(cfg.judgeGatewayKey || cfg.judgeToken)) throw new Error(`stt failed: ${why}`);
    const text = await smartjudgeStt(wavBuf, signal);
    return { text, logprob: null, provider: `smartjudge-fallback (${why})` };
  } finally {
    gctl.abort(); // drop Gemini requests nobody waits for
    signal.removeEventListener('abort', stop);
  }
}

/** e.g. "gemini-3-flash-preview lost: 429,timeout" when the preferred model's copies gave no text. */
export function geminiNote(done: (Settled | undefined)[], preferred: string): string {
  const why = cfg.geminiSttModels.flatMap((m, i) => {
    if (m !== preferred) return [];
    const r = done[i];
    if (!r) return ['timeout'];
    if (!r.ok) return [r.err.replace(/^gemini stt /, '').slice(0, 40)];
    return r.text ? [] : ['empty'];
  });
  return why.length ? `${preferred} lost: ${why.join(',')}` : '';
}

let geminiCursor = 0;
/** Gemini keys resting after 401/403/429 (GEMINI_KEY_COOLDOWN_MIN) */
export const geminiCooldowns = new KeyCooldowns();

export async function geminiStt(
  wavBuf: Buffer, signal: AbortSignal, doFetch: typeof fetchProxied, model: string, keyOffset: number,
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const body = JSON.stringify({
    contents: [{ parts: [
      { text: cfg.geminiSttPrompt },
      { inline_data: { mime_type: 'audio/wav', data: wavBuf.toString('base64') } },
    ] }],
    generationConfig: { temperature: 0 },
  });
  let lastErr = '';
  const base = geminiCursor + keyOffset;
  geminiCursor = (geminiCursor + 1) % Math.max(1, cfg.geminiKeys.length);
  for (const key of geminiCooldowns.order(cfg.geminiKeys, base)) {
    const r = await doFetch(url, {
      method: 'POST', body, signal,
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    });
    if (r.ok) {
      const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      return clean((j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join(''));
    }
    lastErr = `${r.status}`;
    // dead (401/403) or exhausted (429) key: rest it and rotate to the next one
    if (r.status === 401 || r.status === 403 || r.status === 429) { geminiCooldowns.mark(key, cfg.geminiKeyCooldownMs); continue; }
    if (r.status < 500) break;
  }
  throw new Error(`gemini stt ${lastErr}`);
}

async function smartjudgeStt(wavBuf: Buffer, signal: AbortSignal): Promise<string> {
  const headers: Record<string, string> = {};
  if (cfg.judgeToken) headers.Authorization = `Bearer ${cfg.judgeToken}`;
  if (cfg.judgeGatewayKey) headers['X-Phone-Gateway-Key'] = cfg.judgeGatewayKey;
  const r = await fetchDirect(`${cfg.judgeBase}/transcribe-audio`, {
    method: 'POST',
    body: buildForm(wavBuf),
    headers,
    signal,
  });
  const j = (await r.json().catch(() => ({}))) as { text?: string; message?: string };
  if (!r.ok) throw new Error(`smartjudge stt ${r.status}: ${j.message ?? ''}`);
  return clean(j.text ?? '');
}

let keyCursor = 0;
/** Groq keys resting after 401/403/429 (GROQ_KEY_COOLDOWN_MIN) */
export const groqCooldowns = new KeyCooldowns();

export async function whisperStt(
  wavBuf: Buffer,
  signal: AbortSignal,
  doFetch: typeof fetchProxied = fetchProxied,
): Promise<Transcript> {
  const openai = cfg.sttProvider === 'openai';
  const keys = openai ? [cfg.openaiKey].filter(Boolean) : cfg.groqKeys;
  if (!keys.length) throw new Error(`${cfg.sttProvider.toUpperCase()}_API_KEY is empty`);
  const model = openai ? cfg.openaiSttModel : cfg.groqSttModel;
  const url = openai
    ? 'https://api.openai.com/v1/audio/transcriptions'
    : 'https://api.groq.com/openai/v1/audio/transcriptions';
  let lastErr = '';
  const base = keyCursor;
  keyCursor = (keyCursor + 1) % Math.max(1, keys.length);
  const ordered = openai ? keys : groqCooldowns.order(keys, base);
  for (const key of ordered) {
    const r = await doFetch(url, {
      method: 'POST',
      body: buildForm(wavBuf, model),
      headers: { Authorization: `Bearer ${key}` },
      signal,
    });
    if (r.ok) {
      const j = (await r.json()) as WhisperJson;
      const text = clean(j.text ?? '');
      return { text, logprob: text ? weightedLogprob(j) : null, provider: `${cfg.sttProvider}:${model}` };
    }
    lastErr = `${r.status}: ${(await r.text()).slice(0, 160)}`;
    if (r.status === 401 || r.status === 403 || r.status === 429) {
      if (!openai) groqCooldowns.mark(key, cfg.groqKeyCooldownMs);
      continue;
    }
    if (r.status < 500) break;
  }
  throw new Error(`${cfg.sttProvider} stt ${lastErr}`);
}

let assemblyaiCursor = 0;
/** AssemblyAI keys resting after 401/403/429 (ASSEMBLYAI_KEY_COOLDOWN_MIN) */
export const assemblyaiCooldowns = new KeyCooldowns();

interface AssemblyAiJson {
  text?: string;
  confidence?: number | null;
}

export async function assemblyaiStt(
  wavBuf: Buffer,
  signal: AbortSignal,
  doFetch: typeof fetchProxied = fetchProxied,
): Promise<Transcript> {
  const keys = cfg.assemblyaiKeys;
  if (!keys.length) throw new Error('ASSEMBLYAI_API_KEY is empty');
  const model = cfg.assemblyaiModel;
  let lastErr = '';
  const base = assemblyaiCursor;
  assemblyaiCursor = (assemblyaiCursor + 1) % Math.max(1, keys.length);
  for (const key of assemblyaiCooldowns.order(keys, base)) {
    const r = await doFetch(cfg.assemblyaiUrl, {
      method: 'POST',
      body: buildAssemblyAiForm(wavBuf),
      headers: {
        Authorization: key,
        'X-AAI-Model': model,
      },
      signal,
    });
    if (r.ok) {
      const j = (await r.json()) as AssemblyAiJson;
      const provider = `assemblyai:${model}`;
      if (typeof j.confidence === 'number' && Number.isFinite(j.confidence) && j.confidence < cfg.assemblyaiMinConfidence) {
        return { text: '', logprob: null, provider };
      }
      const text = clean(j.text ?? '');
      return { text, logprob: null, provider };
    }
    lastErr = `${r.status}: ${(await r.text()).slice(0, 160)}`;
    if (r.status === 401 || r.status === 403 || r.status === 429) {
      assemblyaiCooldowns.mark(key, cfg.assemblyaiKeyCooldownMs);
      continue;
    }
    if (r.status < 500) break;
  }
  throw new Error(`assemblyai stt ${lastErr}`);
}

// Whisper hallucinates these on silence/noise; treat as "nothing heard".
const HALLUCINATIONS = [/زیرنویس/, /امیدوارم از این ویدیو/, /لطفا سابسکرایب/, /^[\s.،؟!…]*$/];

/** true when `s` is Whisper reading its own vocabulary prompt back (near-silence), not a caller's term. */
export function isPromptEcho(s: string, prompt: string = cfg.sttPrompt): boolean {
  const core = s.replace(/[.،]+$/, '').trim();
  if (!prompt || core.length < 12 || !prompt.includes(core)) return false;
  // a caller may say exactly one term of the list ("قانون مبارزه با پولشویی"): only the prompt's
  // header or a run of several list items (a comma or colon inside, or 5+ words) is an echo
  return /[،:]/.test(core) || core.split(/\s+/).length >= 5;
}

export function clean(t: string): string {
  const s = t.replace(/\s+/g, ' ').trim();
  if (s.length < 2 || HALLUCINATIONS.some((re) => re.test(s))) return '';
  if (isPromptEcho(s)) return '';
  return repairLegalTerms(s);
}
