'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const llm = require('../llm');

const ANT = 'sk-ant-' + 'a'.repeat(30), GEM = 'AIza' + 'b'.repeat(35), OAI = 'sk-' + 'c'.repeat(30);
const json = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const oai = text => json({ choices: [{ message: { content: text } }] });
const claim = { text: 'Claim text' };
const items = [{ publisher: 'A', title: 'a', snippet: 's' }, { publisher: 'B', title: 'b', snippet: 's', duplicate_of: 'E0' }, { publisher: 'C', title: 'c', snippet: 's' }];

test('selectProvider: no key -> unavailable', () => assert.equal(llm.selectProvider({}).status, 'unavailable'));
test('selectProvider: placeholder keys count as not configured', () => assert.equal(llm.selectProvider({ OPENAI_API_KEY: 'your_key_here' }).status, 'unavailable'));
test('selectProvider: picks anthropic > gemini > openai by default', () => {
  assert.equal(llm.selectProvider({ OPENAI_API_KEY: OAI, GEMINI_API_KEY: GEM }).provider, 'gemini');
  assert.equal(llm.selectProvider({ OPENAI_API_KEY: OAI, GEMINI_API_KEY: GEM, ANTHROPIC_API_KEY: ANT }).provider, 'anthropic');
});
test('selectProvider: explicit LLM_PROVIDER without its key, or unknown, is misconfigured', () => {
  assert.equal(llm.selectProvider({ LLM_PROVIDER: 'gemini', OPENAI_API_KEY: OAI }).status, 'misconfigured');
  assert.equal(llm.selectProvider({ LLM_PROVIDER: 'foo' }).status, 'misconfigured');
});
test('selectProvider: malformed key is misconfigured, not silently used', () => assert.equal(llm.selectProvider({ ANTHROPIC_API_KEY: 'sk-ant-short' }).status, 'misconfigured'));
test('validateKey accepts well-formed keys for every provider', () => {
  assert.ok(llm.validateKey('anthropic', ANT).ok); assert.ok(llm.validateKey('gemini', GEM).ok); assert.ok(llm.validateKey('openai', OAI).ok); assert.equal(llm.validateKey('nope', 'x').ok, false);
});
test('OpenAI-compatible base URL relaxes the key-format check', () => assert.ok(llm.selectProvider({ OPENAI_API_KEY: 'local-key-1', OPENAI_BASE_URL: 'http://localhost:11434/v1' }).status === 'ok'));
test('buildRequest shapes the request for each provider', () => {
  const a = llm.buildRequest('anthropic', ANT, {}, { system: 's', user: 'u' }); assert.match(a.url, /anthropic\.com/); assert.equal(a.init.headers['x-api-key'], ANT);
  const g = llm.buildRequest('gemini', GEM, {}, { system: 's', user: 'u' }); assert.match(g.url, /generativelanguage/);
  const o = llm.buildRequest('openai', OAI, { OPENAI_BASE_URL: 'http://x/v1/' }, { system: 's', user: 'u' }); assert.equal(o.url, 'http://x/v1/chat/completions');
  assert.ok(!('temperature' in JSON.parse(a.init.body)), 'newer Claude models reject temperature'); assert.equal(a.read({ content: [{ text: 'hi' }] }), 'hi'); assert.equal(o.read({ choices: [{ message: { content: 'yo' } }] }), 'yo');
});
test('postWithRetry retries 429 and 5xx with exponential backoff, then succeeds', async () => {
  const seq = [{ ok: false, status: 429, text: async () => '' }, { ok: false, status: 503, text: async () => '' }, { ok: true, status: 200 }]; const waits = [];
  const res = await llm.postWithRetry(async () => seq.shift(), 'u', {}, { sleep: async ms => waits.push(ms), baseMs: 100 });
  assert.equal(res.status, 200); assert.deepEqual(waits, [100, 200]);
});
test('postWithRetry does not retry auth errors and gives up after the retry limit', async () => {
  let n = 0; await assert.rejects(() => llm.postWithRetry(async () => { n++; return { ok: false, status: 401, text: async () => '' }; }, 'u', {}, { sleep: async () => {} }), e => e.code === 'auth'); assert.equal(n, 1);
  n = 0; await assert.rejects(() => llm.postWithRetry(async () => { n++; return { ok: false, status: 500, text: async () => '' }; }, 'u', {}, { sleep: async () => {}, retries: 2 })); assert.equal(n, 3);
});
test('compareClaimToEvidence: no key -> unavailable (no keyword guessing)', async () => {
  const r = await llm.compareClaimToEvidence(claim, items, { env: {}, fetch: async () => { throw new Error('must not be called'); } });
  assert.equal(r.method, 'unavailable'); assert.match(r.note, /not assessed/);
});
test('compareClaimToEvidence: maps labels back to original indexes, skipping duplicates', async () => {
  const r = await llm.compareClaimToEvidence(claim, items, { env: { OPENAI_API_KEY: OAI }, fetch: async () => oai('{"labels":[{"index":0,"relation":"supports","reason":"r0"},{"index":1,"relation":"contradicts","reason":"r1"}]}') });
  assert.equal(r.method, 'llm'); assert.deepEqual(r.labels.map(l => [l.index, l.relation]), [[0, 'supports'], [2, 'contradicts']]);
});
test('compareClaimToEvidence: one re-ask after malformed output, then failure is reported', async () => {
  let calls = 0; const ok = await llm.compareClaimToEvidence(claim, items, { env: { OPENAI_API_KEY: OAI }, sleep: async () => {}, fetch: async () => oai(++calls === 1 ? 'sorry, no JSON' : '{"labels":[{"index":0,"relation":"supports","reason":"x"}]}') });
  assert.equal(ok.method, 'llm'); assert.equal(calls, 2);
  const bad = await llm.compareClaimToEvidence(claim, items, { env: { OPENAI_API_KEY: OAI }, sleep: async () => {}, fetch: async () => oai('nope') });
  assert.equal(bad.method, 'comparison_failed');
});
test('compareClaimToEvidence: rejected key gives an actionable note', async () => {
  const r = await llm.compareClaimToEvidence(claim, items, { env: { OPENAI_API_KEY: OAI }, sleep: async () => {}, fetch: async () => ({ ok: false, status: 401, text: async () => 'bad key' }) });
  assert.equal(r.method, 'comparison_failed'); assert.match(r.note, /rejected the API key/);
});
