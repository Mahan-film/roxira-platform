import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after } from 'node:test';
import { SentenceCap, SentenceSplitter, JudgeError, askJudge, clean, endsSentence, type JudgeInfo } from './brain.js';
import { cfg } from './config.js';
import { closeHttp } from './http.js';
import { countSentences, errorWord, evaluate, evaluateTts } from './phone-check-lib.js';

cfg.judgeGatewayKey = 'g'.repeat(40);
cfg.judgeToken = '';
after(() => closeHttp());

const LONG = 'مهلت تجدیدنظر بیست روز است. این مهلت از ابلاغ رأی شروع می‌شود. برای مقیم خارج دو ماه است. '
  + 'اگر وکیل دارید به او بگویید. در پایان با وکیل مشورت کنید.';

/** A fake Smart Judge /chat/stream: replies with the given SSE frames; records the request headers. */
async function withJudge(frames: string[], run: () => Promise<void>, opts: { delayMs?: number } = {}) {
  const seen: http.IncomingHttpHeaders[] = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers);
    req.resume();
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const f of frames) res.write(f);
      res.end();
    }, opts.delayMs ?? 0);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const old = cfg.judgeBase;
  cfg.judgeBase = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try { await run(); } finally {
    cfg.judgeBase = old;
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
  return seen;
}

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

test('endsSentence counts . ! ? ؟ but not clause marks', () => {
  assert.ok(endsSentence('بیست روز است.'));
  assert.ok(endsSentence('آیا؟'));
  assert.ok(!endsSentence('اگر بخواهید،'));
  assert.ok(!endsSentence('نکته:'));
});

test('SentenceCap stops after N sentence ends and ignores clause pieces', () => {
  const cap = new SentenceCap(3);
  const taken = ['اول،', 'دوم.', 'سوم.', 'چهارم،', 'پنجم.', 'ششم.', 'هفتم.'].filter((p) => cap.take(p));
  assert.deepEqual(taken, ['اول،', 'دوم.', 'سوم.', 'چهارم،', 'پنجم.']);
  const off = new SentenceCap(0);
  assert.ok(['اول.', 'دوم.', 'سوم.', 'چهارم.'].every((p) => off.take(p)));
});

test('clean drops markdown, list marks, links and server legal tags', () => {
  const out = clean('**نتیجه** را ببینید [ماده 10] و [سایت](https://x.example) و https://y.example\n1. اول\n- دوم');
  for (const bad of ['*', '[', ']', 'http', '1.', '- ']) assert.ok(!out.includes(bad), bad);
  assert.ok(out.includes('سایت') && out.includes('اول') && out.includes('دوم'));
});

test('askJudge yields at most three sentences, sends the gateway header, and keeps the done body', async () => {
  const info: JudgeInfo = { noSource: false };
  const got: string[] = [];
  const seen = await withJudge(
    [frame('meta', { replay: false }), frame('delta', { content: LONG }), frame('done', { tier: 'VIP', reply: LONG, spoken_reply: LONG })],
    async () => { for await (const s of askJudge('سؤال', [], new AbortController().signal, info)) got.push(s); },
  );
  assert.equal(got.length, 3);
  assert.ok(got.every((s) => endsSentence(s)));
  assert.equal(seen[0]['x-phone-gateway-key'], 'g'.repeat(40));
  assert.equal(info.done?.tier, 'VIP');
});

test('askJudge ends with a 504 JudgeError when no sentence arrives in time', async () => {
  const old = cfg.judgeFirstSentenceMs;
  cfg.judgeFirstSentenceMs = 150;
  try {
    await withJudge([frame('done', { tier: 'VIP', reply: '' })], async () => {
      await assert.rejects(
        async () => { for await (const _ of askJudge('سؤال', [], new AbortController().signal)) { /* none */ } },
        (e: unknown) => e instanceof JudgeError && e.status === 504,
      );
    }, { delayMs: 800 });
  } finally { cfg.judgeFirstSentenceMs = old; }
});

test('a caller barge-in is not reported as a first-sentence timeout', async () => {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 50);
  await withJudge([frame('done', {})], async () => {
    await assert.rejects(
      async () => { for await (const _ of askJudge('سؤال', [], ctl.signal)) { /* none */ } },
      (e: unknown) => !(e instanceof JudgeError),
    );
  }, { delayMs: 600 });
});

const okObserved = (over: Partial<Parameters<typeof evaluate>[0]> = {}) => ({
  sentences: ['مهلت بیست روز است.', 'از ابلاغ شروع می‌شود.'],
  info: { noSource: false, done: { tier: 'VIP', upsell: false } } as JudgeInfo,
  firstMs: 2500,
  ...over,
});

test('phone-check passes a short plain gateway answer', () => {
  const lines = evaluate(okObserved(), 3);
  assert.ok(lines.every((l) => l.ok), JSON.stringify(lines.filter((l) => !l.ok)));
});

test('phone-check fails an anonymous (FREE) identity, an upsell, markdown, a long or empty answer, a slow answer', () => {
  const failing = (o: ReturnType<typeof okObserved>) => evaluate(o, 3).filter((l) => !l.ok).map((l) => l.name);
  assert.deepEqual(failing(okObserved({ info: { noSource: false, done: { tier: 'FREE' } } })), ['gateway identity']);
  assert.ok(failing(okObserved({ info: { noSource: false, done: { tier: 'VIP', upsell: true } } })).includes('no upsell or busy text'));
  assert.deepEqual(failing(okObserved({ sentences: ['**مهم** است.'] })), ['plain spoken text']);
  assert.deepEqual(failing(okObserved({ sentences: ['اول.', 'دوم.', 'سوم.', 'چهارم.'] })), ['short answer']);
  assert.ok(failing(okObserved({ sentences: [], firstMs: null })).includes('answer not empty'));
  assert.deepEqual(failing(okObserved({ firstMs: 90000 })), ['first sentence time']);
  assert.equal(countSentences(['اول،', 'دوم']), 1);
});

test('phone-check reports error words, never raw messages', () => {
  assert.equal(errorWord(new JudgeError(401, 'secret-ish body')), 'auth (401)');
  assert.equal(errorWord(new JudgeError(429, 'x')), 'quota (429)');
  assert.equal(errorWord(new JudgeError(504, 'x')), 'slow (no first sentence in time)');
  assert.equal(errorWord(new JudgeError(503, 'x')), 'server (503)');
  const lines = evaluate({ sentences: [], info: { noSource: false }, firstMs: null, error: new JudgeError(403, 'body text') });
  assert.deepEqual(lines, [{ ok: false, name: 'judge reachable', detail: 'auth (403)' }]);
});

test('SentenceSplitter output feeds the cap the way a call does', () => {
  const sp = new SentenceSplitter();
  const cap = new SentenceCap(2);
  const spoken = [...sp.push(LONG), ...sp.flush()].filter((p) => cap.take(p));
  assert.equal(spoken.length, 2);
});

test('tts health: raw digits fail, a missing local engine is only information', () => {
  const ok = evaluateTts({ ok: true, local_tts_enabled: false, local_engine_ready: false, spoken_normaliser: true });
  assert.ok(ok.every((l) => l.ok));
  assert.match(ok[2].detail, /edge-tts/);
  const raw = evaluateTts({ ok: true, spoken_normaliser: false });
  assert.deepEqual(raw.filter((l) => !l.ok).map((l) => l.name), ['spoken numbers']);
  assert.deepEqual(evaluateTts(null).map((l) => l.ok), [false]);
  assert.match(evaluateTts({ ok: true, local_tts_enabled: true, local_engine_ready: false, spoken_normaliser: true })[2].detail, /missing/);
});

test('abbreviation dots do not end a sentence (same rule as the server policy)', () => {
  assert.ok(!endsSentence('طبق ماده 10 ق.م.'));
  assert.ok(!endsSentence('بند م.'));
  assert.ok(endsSentence('ماده 10.'));
  assert.ok(endsSentence('مهلت بیست روز است.'));
  assert.ok(endsSentence('آیا ق.م. است؟'));
});
