/**
 * Phone line -> Smart Judge health check. Sends ONE test utterance through the same code the calls use
 * (cfg + askJudge: env file, gateway key header, SSE, sentence cap, first-sentence deadline) and checks
 * what a caller would get. No audio, no STT, no TTS: `node dist/smoke.js` covers those.
 *
 *   node dist/phone-check.js ["utterance"] [--show]
 *
 * Prints status words and counts only (never keys, addresses or env values). Exit 1 on any FAIL.
 * Each run uses one request of the phone gateway's daily budget: run it by hand after an install or
 * a key change, not from a timer.
 */
import { askJudge, type JudgeInfo } from './brain.js';
import { cfg } from './config.js';
import { closeHttp, fetchDirect } from './http.js';
import { type CheckLine, type Observed, evaluate, evaluateTts } from './phone-check-lib.js';

async function ttsHealth(): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetchDirect(`${cfg.edgeTtsUrl}/health`, { signal: AbortSignal.timeout(5000) });
    return r.ok ? (await r.json()) as Record<string, unknown> : null;
  } catch { return null; }
}

async function observe(utterance: string): Promise<Observed> {
  const info: JudgeInfo = { noSource: false };
  const sentences: string[] = [];
  const t0 = Date.now();
  let firstMs: number | null = null;
  try {
    for await (const s of askJudge(utterance, [], AbortSignal.timeout(cfg.judgeTimeoutMs + 5000), info)) {
      if (firstMs === null) firstMs = Date.now() - t0;
      sentences.push(s);
    }
    return { sentences, info, firstMs };
  } catch (error) {
    return { sentences, info, firstMs, error };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const show = args.includes('--show');
  const utterance = args.find((a) => !a.startsWith('--')) ?? 'مهلت تجدیدنظرخواهی از رأی دادگاه حقوقی چقدر است؟';
  const lines: CheckLine[] = [];
  if (!cfg.judgeGatewayKey) lines.push({ ok: false, name: 'gateway key in env', detail: 'SMARTJUDGE_PHONE_GATEWAY_KEY empty' });
  else lines.push({ ok: true, name: 'gateway key in env', detail: `set, ${cfg.judgeGatewayKey.length} chars` });
  const o = await observe(utterance);
  lines.push(...evaluate(o));
  lines.push(...evaluateTts(await ttsHealth()));
  for (const l of lines) console.log(`${l.ok ? 'OK  ' : 'FAIL'} ${l.name}${l.detail ? ` - ${l.detail}` : ''}`);
  if (show) console.log(o.sentences.join(' '));
  await closeHttp();
  process.exit(lines.every((l) => l.ok) ? 0 : 1);
}

await main();
