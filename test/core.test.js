'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const claims = require('../claims');
const ev = require('../evidence');
const uf = require('../urlfetch');
const { parseEnv } = require('../llm');

test('tokenize drops stopwords and punctuation', () => assert.deepEqual(claims.tokenize('The Senate has passed the new bill, officially.'), ['senate', 'passed', 'new', 'bill', 'officially']));
test('extractNumbers keeps magnitude separate and ignores years', () => {
  const n = claims.extractNumbers('A magnitude 7.1 earthquake in 2024 killed 1,200 people');
  assert.ok(n.some(x => x.unit === 'magnitude' && x.value === 7.1)); assert.ok(n.some(x => x.value === 1200 && x.unit === 'people')); assert.ok(!n.some(x => x.value === 2024));
});
test('extractDates parses ISO, month-year and year; flags vague recency without asserting a date', () => {
  const d = claims.extractDates('On 2026-03-04 and in October 2026 and in 2019');
  assert.ok(d.dates.some(x => x.iso === '2026-03-04')); assert.ok(d.dates.some(x => x.iso === '2026-10' && x.kind === 'month')); assert.ok(d.dates.some(x => x.iso === '2019'));
  const r = claims.extractDates('This happened recently'); assert.equal(r.recent, true); assert.equal(r.dates.length, 0);
});
test('relative dates resolve against an injected clock', () => assert.equal(claims.extractDates('It happened yesterday', new Date('2026-11-29T10:00:00Z')).relative[0].iso, '2026-11-28'));
test('detectNegation: scoped vs whole-claim', () => {
  assert.equal(claims.detectNegation('The bridge collapsed, with no casualties reported by local officials').scoped, true);
  assert.equal(claims.detectNegation('The city is open').present, false);
});
test('splitClaims drops hedged claims and caps the count', () => {
  const t = 'The council approved the budget on Monday. The mayor might resign soon. Officials said 12 people were arrested in Madrid. Reportedly the minister is ill. ' + Array.from({ length: 8 }, (_, i) => `Police arrested ${i + 20} suspects in Paris.`).join(' ');
  const out = claims.splitClaims(t);
  assert.ok(out.length <= 5); assert.ok(!out.some(s => /might|Reportedly/.test(s))); assert.ok(out[0].startsWith('The council'));
});
test('canonicalUrl strips tracking, www and fragments; forces https', () => assert.equal(ev.canonicalUrl('http://www.Example.com/a/b/?utm_source=x&id=3&fbclid=z#top'), 'https://example.com/a/b/?id=3'));
test('dedupe merges identical canonical URLs and near-identical text (Jaccard >= 0.7), earliest kept', () => {
  const base = { publisher: 'X', snippet: 'Heavy flooding hit the Valencia region on Tuesday leaving roads closed' };
  const out = ev.dedupe([
    { ...base, title: 'Valencia flooding closes roads', url: 'https://a.com/1', publishedAt: '2026-01-02T00:00:00Z' },
    { ...base, title: 'Valencia flooding closes roads', url: 'https://b.com/copy', publishedAt: '2026-01-03T00:00:00Z' },
    { publisher: 'Y', title: 'Different story entirely', snippet: 'Parliament debates a tax change', url: 'https://c.com/x', publishedAt: '2026-01-04T00:00:00Z' },
    { ...base, title: 'Other', url: 'https://www.a.com/1?utm_source=t', publishedAt: '2026-01-05T00:00:00Z' },
  ]);
  assert.deepEqual(out.filter(o => !o.duplicate_of).map(o => o.id), ['E0', 'E1']);
  assert.equal(out.filter(o => o.duplicate_of).length, 2); assert.ok(out.filter(o => o.duplicate_of).every(o => o.duplicate_of === 'E0'));
});
test('jaccard of disjoint and identical sets', () => { assert.equal(ev.jaccard(new Set(['a']), new Set(['b'])), 0); assert.equal(ev.jaccard(new Set(['a', 'b']), new Set(['a', 'b'])), 1); });
test('Google News RSS parsing handles CDATA and entities', () => {
  const xml = '<rss><channel><item><title><![CDATA[Quake hits coast - BBC News]]></title><link>https://news.google.com/x</link><pubDate>Mon, 02 Mar 2026 10:00:00 GMT</pubDate><description>&lt;a&gt;Quake hits coast&lt;/a&gt; &amp;amp; more</description><source url="https://bbc.com">BBC News</source></item></channel></rss>';
  const [i] = ev.parseGoogleNewsRss(xml); assert.equal(i.publisher, 'BBC News'); assert.equal(i.title, 'Quake hits coast'); assert.equal(i.publishedAt, '2026-03-02T10:00:00.000Z');
});
test('RSS snippets never contain raw HTML even when the feed double-encodes its markup', () => {
  const xml = '<rss><channel><item><title>Buildings swept away as flash floods hit central Nepal - BBC</title><link>https://news.google.com/rss/articles/x?oc=5</link><description>&lt;a href="https://news.google.com/rss/articles/x?oc=5" target="_blank"&gt;Buildings swept away as flash floods hit central Nepal&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;BBC&lt;/font&gt;</description><source url="https://bbc.com">BBC</source></item></channel></rss>';
  const [i] = ev.parseGoogleNewsRss(xml); assert.ok(!/[<>]|href|&nbsp;|&lt;/.test(i.snippet), JSON.stringify(i.snippet)); assert.equal(i.snippet, '');
  assert.equal(ev.stripTags('&lt;p&gt;Rain &amp;amp; wind&lt;/p&gt;&amp;nbsp;ok'), 'Rain & wind ok');
});
test('isPrivateHost blocks loopback, RFC1918, link-local, IPv6 and numeric tricks', () => {
  for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.5', '169.254.169.254', '[::1]', '::ffff:127.0.0.1', 'fd00::1', '2130706433', 'db.internal']) assert.equal(uf.isPrivateHost(h), true, h);
  for (const h of ['example.com', '8.8.8.8', '172.32.0.1']) assert.equal(uf.isPrivateHost(h), false, h);
});
test('validateUrl rejects non-http schemes and embedded credentials', () => {
  assert.equal(uf.validateUrl('file:///etc/passwd').ok, false); assert.equal(uf.validateUrl('https://user:pw@example.com').ok, false); assert.equal(uf.validateUrl('https://example.com/a').ok, true);
});
test('fetchArticle re-validates every redirect hop (public -> private is blocked)', async () => {
  const fetchFn = async url => url.includes('example.com') ? { status: 302, ok: false, headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data' }) } : { status: 200, ok: true, headers: new Headers({ 'content-type': 'text/html' }), text: async () => '<p>x</p>' };
  await assert.rejects(() => uf.fetchArticle('https://example.com/a', { fetch: fetchFn }), e => e.code === 'blocked');
});
test('fetchArticle rejects non-HTML content and too-short pages', async () => {
  const mk = (ct, body) => async () => ({ status: 200, ok: true, headers: new Headers({ 'content-type': ct }), text: async () => body });
  await assert.rejects(() => uf.fetchArticle('https://example.com/a.pdf', { fetch: mk('application/pdf', '%PDF') }), e => e.code === 'bad_content');
  await assert.rejects(() => uf.fetchArticle('https://example.com/a', { fetch: mk('text/html', '<html><body><p>Tiny</p></body></html>') }), e => e.code === 'too_short');
});
test('htmlToText removes boilerplate and Wikipedia citation markers', () => {
  const html = '<html><head><title>T &amp; U</title><style>.a{}</style></head><body><nav>MENU</nav><article><p>Paris is the capital of France.[1] It has 2 million people.[citation needed]</p></article><footer>FOOT</footer><script>x()</script></body></html>';
  const t = uf.htmlToText(html); assert.ok(!/MENU|FOOT|x\(\)/.test(t)); assert.ok(!/\[1\]|citation needed/.test(t)); assert.match(t, /capital of France\./); assert.equal(uf.titleOf(html), 'T & U');
});
test('parseEnv handles BOM, CRLF, comments, export and quotes', () => {
  const env = parseEnv('﻿# comment\r\nPORT=4000\r\nexport OPENAI_API_KEY="sk-abc"\r\nEMPTY=\r\nNAME=val # trailing\r\n');
  assert.deepEqual(env, { PORT: '4000', OPENAI_API_KEY: 'sk-abc', EMPTY: '', NAME: 'val' });
});
