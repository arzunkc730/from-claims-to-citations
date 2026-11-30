'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const { createApp } = require('../server');

const OAI = 'sk-' + 'c'.repeat(30);
const rss = `<rss><channel>
<item><title>Quake of magnitude 6.8 strikes Japan coast - Reuters</title><link>https://reuters.com/a</link><pubDate>Mon, 23 Nov 2026 10:00:00 GMT</pubDate><description>A strong earthquake struck off Japan on Monday.</description><source url="https://reuters.com">Reuters</source></item>
<item><title>Japan earthquake: tsunami advisory issued - BBC News</title><link>https://bbc.com/b</link><pubDate>Mon, 23 Nov 2026 11:00:00 GMT</pubDate><description>Authorities issued advisories after the quake.</description><source url="https://bbc.com">BBC News</source></item>
<item><title>Markets react to energy prices - Bloomberg</title><link>https://bloomberg.com/c</link><pubDate>Mon, 23 Nov 2026 12:00:00 GMT</pubDate><description>Oil futures moved sharply.</description><source url="https://bloomberg.com">Bloomberg</source></item>
</channel></rss>`;
function fakeFetch(labels) {
  const calls = [];
  const f = async (url, init) => {
    calls.push(String(url));
    const u = String(url);
    if (u.includes('news.google.com')) return { ok: true, status: 200, text: async () => rss };
    if (u.includes('en.wikipedia.org')) return { ok: true, status: 200, text: async () => JSON.stringify({ pages: [] }) };
    if (u.includes('eonet') || u.includes('usgs')) return { ok: true, status: 200, text: async () => JSON.stringify({ events: [], features: [] }) };
    if (u.includes('/chat/completions')) return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ labels }) } }] }), text: async () => '' };
    if (u.startsWith('https://news.example.org/')) return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), text: async () => '<html><title>Quake report</title><body><article><p>Officials said a magnitude 6.8 earthquake struck Japan on Monday. Police reported 12 people injured in Tokyo.</p><p>The agency confirmed that no tsunami warning remained in force.</p></article></body></html>' };
    throw new Error('unexpected fetch ' + u);
  };
  f.calls = calls; return f;
}
async function boot(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-srv-'));
  const app = createApp({ dbPath: path.join(dir, 't.sqlite'), uploadDir: dir, env: opts.env || {}, fetch: opts.fetch || fakeFetch([]), now: () => new Date('2026-11-24T00:00:00Z') });
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, dir, close: () => { server.close(); app.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const post = (base, p, body, vid = 'visitor-aaaa1111') => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-visitor-id': vid }, body: JSON.stringify(body) });

test('text claim end to end: retrieval -> LLM labels -> rules -> stored -> history', async () => {
  const s = await boot({ env: { OPENAI_API_KEY: OAI }, fetch: fakeFetch([{ index: 0, relation: 'supports', reason: 'same quake' }, { index: 1, relation: 'supports', reason: 'same quake' }, { index: 2, relation: 'irrelevant', reason: 'unrelated' }]) });
  try {
    const r = await post(s.base, '/api/verify/text', { text: 'A magnitude 6.8 earthquake struck Japan on Monday.' });
    const j = await r.json(); assert.equal(r.status, 200); assert.equal(j.verdict, 'Supported'); assert.equal(j.evidence.length, 3); assert.ok(j.evidence.every(e => /^E\d+$/.test(e.id)));
    const h = await (await fetch(s.base + '/api/history', { headers: { 'x-visitor-id': 'visitor-aaaa1111' } })).json(); assert.equal(h.length, 1);
    const other = await (await fetch(s.base + '/api/history', { headers: { 'x-visitor-id': 'visitor-bbbb2222' } })).json(); assert.equal(other.length, 0);
    assert.equal((await fetch(s.base + `/api/verifications/${j.id}`, { headers: { 'x-visitor-id': 'visitor-bbbb2222' } })).status, 404);
    assert.equal((await fetch(s.base + `/api/verifications/${j.id}`, { method: 'DELETE', headers: { 'x-visitor-id': 'visitor-aaaa1111' } })).status, 200);
  } finally { s.close(); }
});
test('no LLM key -> 200, Insufficient Evidence, operational note, no LLM call attempted', async () => {
  const f = fakeFetch([]); const s = await boot({ env: {}, fetch: f });
  try { const j = await (await post(s.base, '/api/verify/text', { text: 'A magnitude 6.8 earthquake struck Japan on Monday.' })).json(); assert.equal(j.verdict, 'Insufficient Evidence'); assert.match(j.note, /not assessed/); assert.ok(!f.calls.some(u => u.includes('chat/completions'))); }
  finally { s.close(); }
});
test('input validation: empty -> 400, private URL -> 422, gibberish -> 200, missing visitor -> 400', async () => {
  const s = await boot();
  try {
    assert.equal((await post(s.base, '/api/verify/text', { text: '   ' })).status, 400);
    assert.equal((await post(s.base, '/api/verify/url', { url: 'http://169.254.169.254/latest' })).status, 422);
    assert.equal((await post(s.base, '/api/verify/url', { url: 'file:///etc/passwd' })).status, 422);
    assert.equal((await post(s.base, '/api/verify/text', { text: 'asdf qwer zxcv lkjh' })).status, 200);
    assert.equal((await fetch(s.base + '/api/history')).status, 400);
    assert.equal((await post(s.base, '/api/verify/text', { text: 'x'.repeat(5001) })).status, 400);
  } finally { s.close(); }
});
test('article URL: first factual claim is verified and the rest are listed', async () => {
  const s = await boot({ env: { OPENAI_API_KEY: OAI }, fetch: fakeFetch([{ index: 0, relation: 'supports', reason: 'x' }]) });
  try { const j = await (await post(s.base, '/api/verify/url', { url: 'https://news.example.org/quake' })).json(); assert.equal(j.contentType, 'url'); assert.equal(j.analysis.article.title, 'Quake report'); assert.ok(j.analysis.otherClaims.length >= 1); }
  finally { s.close(); }
});
const HAVE_FFMPEG = require('child_process').spawnSync('ffmpeg', ['-version']).status === 0;
test('image upload: analysed, record created, temp upload deleted, media never changes the verdict', { skip: HAVE_FFMPEG ? false : 'FFmpeg is not installed (brew install ffmpeg)' }, async () => {
  const s = await boot({ env: {} });
  try {
    const png = path.join(s.dir, 'x.png'); execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=200x200:rate=1', '-frames:v', '1', png]);
    const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(png)], { type: 'image/png' }), 'x.png'); fd.append('claim', 'A magnitude 6.8 earthquake struck Japan on Monday.');
    const r = await fetch(s.base + '/api/verify/image', { method: 'POST', headers: { 'x-visitor-id': 'visitor-aaaa1111' }, body: fd }); const j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.analysis.media.kind, 'image'); assert.equal(j.verdict, 'Insufficient Evidence');
    const leftovers = fs.readdirSync(s.dir).filter(f => !f.endsWith('.sqlite') && !f.endsWith('-wal') && !f.endsWith('-shm') && f !== 'x.png'); assert.deepEqual(leftovers, []);
  } finally { s.close(); }
});
test('upload errors: wrong type -> 422, no file -> 400, corrupted video -> 422', async () => {
  const s = await boot();
  try {
    const send = (kind, blob, name) => { const fd = new FormData(); if (blob) fd.append('file', blob, name); return fetch(s.base + `/api/verify/${kind}`, { method: 'POST', headers: { 'x-visitor-id': 'visitor-aaaa1111' }, body: fd }); };
    assert.equal((await send('image', new Blob(['hi'], { type: 'text/plain' }), 'a.txt')).status, 422);
    assert.equal((await send('image', null)).status, 400);
    assert.equal((await send('video', new Blob(['not a video'], { type: 'video/mp4' }), 'v.mp4')).status, 422);
  } finally { s.close(); }
});
