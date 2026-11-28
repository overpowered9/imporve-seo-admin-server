import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectorConfigured, readScore, scanArticleText } from './detector.js';

test('13.8: without ORIGINALITY_API_KEY nothing is sent; with one, the score is read and logged only', async () => {
  let calls = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls++;
    assert.equal(url, 'https://api.originality.ai/api/v1/scan/ai');
    assert.equal((init.headers as Record<string, string>)['X-OAI-API-KEY'], 'k');
    assert.deepEqual(JSON.parse(String(init.body)), { content: 'text', title: 'T' });
    return new Response(JSON.stringify({ score: { ai: 0.12, original: 0.88 } }), { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal(detectorConfigured({}), false);
  assert.deepEqual(await scanArticleText('text', { env: {}, fetchImpl }), { provider: 'originality', status: 'skipped_no_key', score: null, ms: 0 });
  assert.equal(calls, 0);
  const r = await scanArticleText('text', { env: { ORIGINALITY_API_KEY: 'k' }, fetchImpl, title: 'T' });
  assert.equal(r.status, 'ok');
  assert.equal(r.score, 0.12);
  const bad = await scanArticleText('text', { env: { ORIGINALITY_API_KEY: 'k' }, fetchImpl: (async () => new Response('no', { status: 500 })) as unknown as typeof fetch });
  assert.equal(bad.status, 'error');
  assert.equal(readScore({ data: { ai: { score: 0.4 } } }), 0.4);
  assert.equal(readScore({ nothing: true }), null);
});
