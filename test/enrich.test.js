'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bestExcerpt, enrichEvidence } = require('../enrich');
const { parseGdelt } = require('../evidence');
const { computeVerdict } = require('../verdict');
const { extractClaim } = require('../claims');

const PARA_A = 'The city council met on Tuesday to discuss the annual budget for parks, libraries and road maintenance in the coming year.';
const PARA_B = 'Heavy flooding in western Nepal displaced more than two thousand families after the river burst its banks overnight, officials said.';
const PARA_C = 'Local football club announced a new striker this weekend after months of negotiation with several rival teams across the region.';
const page = paras => `<html><head><title>T</title></head><body>${paras.map(p => `<p>${p}</p>`).join('')}</body></html>`;
const res = html => ({ status: 200, ok: true, headers: { get: k => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) }, text: async () => html });

test('bestExcerpt keeps the paragraphs that match the claim', () => {
  const claim = extractClaim('Flooding in Nepal displaced thousands of families');
  const ex = bestExcerpt([PARA_A, PARA_B, PARA_C].join('\n'), claim, { maxParas: 1 });
  assert.match(ex, /Nepal/);
  assert.doesNotMatch(ex, /football|council/);
});

test('bestExcerpt respects maxChars and handles empty text', () => {
  const claim = extractClaim('Flooding in Nepal');
  assert.ok(bestExcerpt(PARA_B.repeat(10), claim, { maxChars: 100 }).length <= 100);
  assert.equal(bestExcerpt('', claim), '');
});

test('enrichEvidence reads direct URLs, skips Google News, duplicates and private hosts, and survives failures', async () => {
  const claim = extractClaim('Flooding in Nepal displaced thousands of families');
  const items = [
    { id: 'E0', publisher: 'A', url: 'https://a.example.com/story', duplicate_of: null },
    { id: 'E1', publisher: 'B', url: 'https://news.google.com/rss/articles/abc', duplicate_of: null },
    { id: 'E2', publisher: 'C', url: 'https://c.example.com/copy', duplicate_of: 'E0' },
    { id: 'E3', publisher: 'D', url: 'http://127.0.0.1/secret', duplicate_of: null },
    { id: 'E4', publisher: 'E', url: 'https://e.example.com/down', duplicate_of: null },
  ];
  const calls = [];
  const fetch = async url => { calls.push(url); if (/e\.example/.test(url)) throw new Error('boom'); return res(page([PARA_A, PARA_B, PARA_C])); };
  const out = await enrichEvidence(items, claim, { fetch, max: 5 });
  assert.equal(out.read, 1);
  assert.equal(out.attempted, 3); // E0, E3, E4 (not Google News, not the duplicate)
  assert.equal(out.failed.length, 2);
  assert.ok(!calls.some(u => /news\.google|127\.0\.0\.1|c\.example/.test(u)));
  const e0 = out.items.find(i => i.id === 'E0');
  assert.equal(e0.fullText, true);
  assert.match(e0.excerpt, /Nepal/);
  assert.equal(out.items.find(i => i.id === 'E1').excerpt, undefined);
});

test('enrichEvidence honours the max limit', async () => {
  const claim = extractClaim('Flooding in Nepal');
  const items = [1, 2, 3, 4].map(n => ({ id: 'E' + n, publisher: 'P' + n, url: `https://p${n}.example.com/x`, duplicate_of: null }));
  const out = await enrichEvidence(items, claim, { fetch: async () => res(page([PARA_B])), max: 2 });
  assert.equal(out.attempted, 2);
});

test('parseGdelt maps articles and converts the date format', () => {
  const r = parseGdelt({ articles: [{ url: 'https://x.com/a', title: 'Floods &amp; rain', domain: 'x.com', seendate: '20261128T093000Z' }, { url: '', title: 'no url' }] });
  assert.equal(r.length, 1);
  assert.equal(r[0].publisher, 'x.com');
  assert.equal(r[0].publishedAt, '2026-11-28T09:30:00.000Z');
  assert.equal(r[0].source, 'gdelt');
  assert.deepEqual(parseGdelt(null), []);
});

test('minPublishers=1 lets one outlet decide (ablation) while the default needs two', () => {
  const items = [{ id: 'E0', publisher: 'A', relation: 'supports', url: 'https://a.com/1', title: 't', snippet: '', duplicate_of: null }];
  assert.equal(computeVerdict(items, { stanceMethod: 'llm' }).verdict, 'Insufficient Evidence');
  assert.equal(computeVerdict(items, { stanceMethod: 'llm', minPublishers: 1 }).verdict, 'Supported');
});
