import assert from 'node:assert/strict';
import test from 'node:test';
import { FormData, Response } from 'undici';
import { cfg } from './config.js';
import {
  assemblyaiCooldowns, assemblyaiStt, geminiCooldowns, geminiStt, groqCooldowns, whisperStt,
} from './stt.js';
import { KeyCooldowns } from './key-cooldown.js';

const ok = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'مهریه را چطور بگیرم؟' }] } }] }),
  { status: 200, headers: { 'Content-Type': 'application/json' } });
type F = typeof import('./http.js').fetchProxied;

const reset = () => (geminiCooldowns as unknown as { until: Map<string, number> }).until.clear();

test('KeyCooldowns skips a rested key until the cooldown ends, never returns zero keys', () => {
  let t = 1000;
  const c = new KeyCooldowns(() => t);
  const keys = ['a', 'b', 'c'];
  assert.deepEqual(c.order(keys, 1), ['b', 'c', 'a']);
  c.mark('b', 60_000);
  assert.deepEqual(c.order(keys, 1), ['c', 'a']);
  t += 59_999; assert.equal(c.isCooled('b'), true);
  t += 2; assert.deepEqual(c.order(keys, 1), ['b', 'c', 'a']);
  c.mark('a', 10_000); c.mark('b', 20_000); c.mark('c', 5_000);
  assert.deepEqual(c.order(keys, 0), ['c']); // all resting: the one back soonest
  assert.deepEqual(c.order([], 0), []);
});

for (const status of [401, 403, 429]) {
  test(`Gemini key answering ${status} is skipped for the cooldown, then retried`, async () => {
    const prev = { k: cfg.geminiKeys, ms: cfg.geminiKeyCooldownMs };
    cfg.geminiKeys = ['bad', 'good'];
    cfg.geminiKeyCooldownMs = 60_000;
    const used: string[] = [];
    const doFetch = (async (_u: unknown, init: { headers: Record<string, string> }) => {
      const k = init.headers['x-goog-api-key'];
      used.push(k);
      return k === 'bad' ? new Response('no', { status }) : ok();
    }) as unknown as F;
    const call = () => geminiStt(Buffer.alloc(8), new AbortController().signal, doFetch, 'm', 0);
    try {
      // the rotation cursor advances per call, so within 4 calls the bad key is tried first once and the pool rotates to the good one
      reset();
      for (let i = 0; i < 4 && !used.includes('bad'); i++) await call();
      assert.ok(used.includes('bad'), 'bad key was tried once');
      assert.equal(geminiCooldowns.isCooled('bad'), true);
      assert.equal(geminiCooldowns.isCooled('good'), false);
      used.length = 0;
      for (let i = 0; i < 5; i++) assert.equal(await call(), 'مهریه را چطور بگیرم؟');
      assert.deepEqual([...new Set(used)], ['good'], 'cooled key is not touched again');
    } finally {
      cfg.geminiKeys = prev.k; cfg.geminiKeyCooldownMs = prev.ms;
      reset();
    }
  });
}

test('Gemini 400 stops the rotation without resting the key; 503 rotates without resting', async () => {
  const prev = cfg.geminiKeys;
  cfg.geminiKeys = ['k1', 'k2'];
  try {
    let n = 0;
    const f400 = (async () => { n++; return new Response('bad', { status: 400 }); }) as unknown as F;
    await assert.rejects(geminiStt(Buffer.alloc(8), new AbortController().signal, f400, 'm', 0), /gemini stt 400/);
    assert.equal(n, 1);
    n = 0;
    const f503 = (async () => { n++; return new Response('down', { status: 503 }); }) as unknown as F;
    await assert.rejects(geminiStt(Buffer.alloc(8), new AbortController().signal, f503, 'm', 0), /gemini stt 503/);
    assert.equal(n, 2);
    assert.equal(geminiCooldowns.isCooled('k1') || geminiCooldowns.isCooled('k2'), false);
  } finally { cfg.geminiKeys = prev; }
});

const clearMap = (c: KeyCooldowns) => (c as unknown as { until: Map<string, number> }).until.clear();
const groqOk = () => new Response(
  JSON.stringify({ text: 'مهریه را چطور بگیرم؟', segments: [{ start: 0, end: 2, avg_logprob: -0.2 }] }),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
);
const aaiOk = (text = 'مهریه را چطور بگیرم؟', confidence = 0.78) => new Response(
  JSON.stringify({ text, confidence }),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
);

for (const status of [401, 403, 429]) {
  test(`Groq key answering ${status} is skipped for the cooldown, then healthy key handles calls`, async () => {
    const prev = { p: cfg.sttProvider, k: cfg.groqKeys, ms: cfg.groqKeyCooldownMs };
    cfg.sttProvider = 'groq';
    cfg.groqKeys = ['bad', 'good'];
    cfg.groqKeyCooldownMs = 60_000;
    const used: string[] = [];
    const doFetch = (async (_u: unknown, init: { headers: Record<string, string> }) => {
      const k = init.headers.Authorization.replace(/^Bearer /, '');
      used.push(k);
      return k === 'bad' ? new Response('no', { status }) : groqOk();
    }) as unknown as F;
    const call = () => whisperStt(Buffer.alloc(16), new AbortController().signal, doFetch);
    try {
      clearMap(groqCooldowns);
      for (let i = 0; i < 4 && !used.includes('bad'); i++) await call();
      assert.ok(used.includes('bad'), 'bad Groq key was tried once');
      assert.equal(groqCooldowns.isCooled('bad'), true);
      assert.equal(groqCooldowns.isCooled('good'), false);
      used.length = 0;
      for (let i = 0; i < 5; i++) assert.equal((await call()).text, 'مهریه را چطور بگیرم؟');
      assert.deepEqual([...new Set(used)], ['good'], 'cooled Groq key is not touched again');
    } finally {
      cfg.sttProvider = prev.p; cfg.groqKeys = prev.k; cfg.groqKeyCooldownMs = prev.ms;
      clearMap(groqCooldowns);
    }
  });
}

test('Groq 400 stops rotation without resting the key; 503 rotates without resting', async () => {
  const prev = { p: cfg.sttProvider, k: cfg.groqKeys };
  cfg.sttProvider = 'groq';
  cfg.groqKeys = ['g1', 'g2'];
  try {
    clearMap(groqCooldowns);
    let n = 0;
    const f400 = (async () => { n++; return new Response('bad', { status: 400 }); }) as unknown as F;
    await assert.rejects(whisperStt(Buffer.alloc(16), new AbortController().signal, f400), /groq stt 400/);
    assert.equal(n, 1);
    n = 0;
    const f503 = (async () => { n++; return new Response('down', { status: 503 }); }) as unknown as F;
    await assert.rejects(whisperStt(Buffer.alloc(16), new AbortController().signal, f503), /groq stt 503/);
    assert.equal(n, 2);
    assert.equal(groqCooldowns.isCooled('g1') || groqCooldowns.isCooled('g2'), false);
  } finally {
    cfg.sttProvider = prev.p; cfg.groqKeys = prev.k;
    clearMap(groqCooldowns);
  }
});

for (const status of [401, 403, 429]) {
  test(`AssemblyAI key answering ${status} is skipped for cooldown; headers use raw key and audio FormData`, async () => {
    const prev = {
      k: cfg.assemblyaiKeys, ms: cfg.assemblyaiKeyCooldownMs,
      url: cfg.assemblyaiUrl, model: cfg.assemblyaiModel, kt: cfg.assemblyaiKeyterms,
    };
    cfg.assemblyaiKeys = ['aai-bad', 'aai-good'];
    cfg.assemblyaiKeyCooldownMs = 60_000;
    cfg.assemblyaiKeyterms = [];
    const used: string[] = [];
    const seenForms: FormData[] = [];
    const doFetch = (async (u: unknown, init: { headers: Record<string, string>; body: FormData }) => {
      assert.equal(String(u), cfg.assemblyaiUrl);
      const auth = init.headers.Authorization;
      assert.ok(!auth.startsWith('Bearer '), 'AssemblyAI Authorization must not use Bearer prefix');
      assert.equal(init.headers['X-AAI-Model'], cfg.assemblyaiModel);
      assert.ok(init.body instanceof FormData);
      assert.ok(init.body.get('audio') instanceof Blob);
      assert.equal(init.body.get('file'), null);
      assert.equal(init.body.get('language_code'), 'fa');
      assert.equal(init.body.get('keyterms_prompt'), null);
      seenForms.push(init.body);
      used.push(auth);
      return auth === 'aai-bad' ? new Response('no', { status }) : aaiOk();
    }) as unknown as F;
    const call = () => assemblyaiStt(Buffer.alloc(16), new AbortController().signal, doFetch);
    try {
      clearMap(assemblyaiCooldowns);
      for (let i = 0; i < 4 && !used.includes('aai-bad'); i++) await call();
      assert.ok(used.includes('aai-bad'), 'bad AssemblyAI key was tried once');
      assert.equal(assemblyaiCooldowns.isCooled('aai-bad'), true);
      assert.equal(assemblyaiCooldowns.isCooled('aai-good'), false);
      if (seenForms.length >= 2) assert.notStrictEqual(seenForms[0], seenForms[1]);
      used.length = 0;
      for (let i = 0; i < 5; i++) {
        const res = await call();
        assert.equal(res.text, 'مهریه را چطور بگیرم؟');
        assert.equal(res.logprob, null);
        assert.equal(res.provider, `assemblyai:${cfg.assemblyaiModel}`);
      }
      assert.deepEqual([...new Set(used)], ['aai-good'], 'cooled AssemblyAI key is not touched again');
    } finally {
      cfg.assemblyaiKeys = prev.k; cfg.assemblyaiKeyCooldownMs = prev.ms;
      cfg.assemblyaiUrl = prev.url; cfg.assemblyaiModel = prev.model; cfg.assemblyaiKeyterms = prev.kt;
      clearMap(assemblyaiCooldowns);
    }
  });
}

test('AssemblyAI 400 stops rotation without resting; 503 rotates without resting; optional keyterms_prompt', async () => {
  const prev = { k: cfg.assemblyaiKeys, kt: cfg.assemblyaiKeyterms };
  cfg.assemblyaiKeys = ['ak1', 'ak2'];
  try {
    clearMap(assemblyaiCooldowns);
    let n = 0;
    const f400 = (async () => { n++; return new Response('bad', { status: 400 }); }) as unknown as F;
    await assert.rejects(assemblyaiStt(Buffer.alloc(16), new AbortController().signal, f400), /assemblyai stt 400/);
    assert.equal(n, 1);
    n = 0;
    const f503 = (async () => { n++; return new Response('down', { status: 503 }); }) as unknown as F;
    await assert.rejects(assemblyaiStt(Buffer.alloc(16), new AbortController().signal, f503), /assemblyai stt 503/);
    assert.equal(n, 2);
    assert.equal(assemblyaiCooldowns.isCooled('ak1') || assemblyaiCooldowns.isCooled('ak2'), false);

    cfg.assemblyaiKeyterms = ['مهریه', 'تجدیدنظر'];
    let sentKeyterms: unknown = null;
    const fKt = (async (_u: unknown, init: { body: FormData }) => {
      sentKeyterms = init.body.get('keyterms_prompt');
      return aaiOk();
    }) as unknown as F;
    await assemblyaiStt(Buffer.alloc(16), new AbortController().signal, fKt);
    assert.equal(sentKeyterms, JSON.stringify(['مهریه', 'تجدیدنظر']));
  } finally {
    cfg.assemblyaiKeys = prev.k; cfg.assemblyaiKeyterms = prev.kt;
    clearMap(assemblyaiCooldowns);
  }
});
