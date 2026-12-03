'use strict';
// Evidence retrieval from key-free live sources, normalization and de-duplication.
// Network access goes through an injected `fetch`, so everything is testable offline.

const { tokenize } = require('./claims');

const TRACKING_PARAMS = new Set(['fbclid', 'gclid', 'mc_cid', 'mc_eid', 'ref']);
const FACT_CHECK_PUBLISHERS = /snopes|politifact|full\s?fact|factcheck\.org|fact check|reuters fact|ap fact|afp fact|lead stories|check your fact/i;
const NATURAL_EVENT_WORDS = /\b(earthquake|quake|flood|flooding|wildfire|fire|storm|hurricane|typhoon|cyclone|volcano|eruption|tsunami|landslide|drought|tornado)\b/i;
const QUAKE_WORDS = /\b(earthquake|quake|tremor|seismic)\b/i;

/** Force HTTPS, lowercase host, strip www., drop tracking parameters and fragment. */
function canonicalUrl(raw) {
  try {
    const u = new URL(raw);
    u.protocol = 'https:';
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (k.toLowerCase().startsWith('utm_') || TRACKING_PARAMS.has(k.toLowerCase())) u.searchParams.delete(k);
    }
    let s = u.toString();
    if (u.pathname !== '/' && s.endsWith('/') && !u.search) s = s.slice(0, -1);
    return s;
  } catch { return String(raw || ''); }
}

function keywordSet(item) { return new Set(tokenize(`${item.title || ''} ${item.snippet || ''}`)); }

function jaccard(a, b) {
  if (!a.size && !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Two-stage de-duplication: identical canonical URL, then Jaccard similarity of title+snippet
 * keywords >= threshold. The later-published item is the duplicate; ties break on canonical URL.
 * Kept items get E0, E1, ... in order; duplicates are numbered after them and point at the kept item.
 */
function dedupe(items, { threshold = 0.7 } = {}) {
  const norm = items.map(it => ({ ...it, canonicalUrl: canonicalUrl(it.url), duplicate_of: null }));
  const time = it => (it.publishedAt ? Date.parse(it.publishedAt) : Infinity);
  norm.sort((a, b) => (time(a) - time(b) || 0) || (a.canonicalUrl < b.canonicalUrl ? -1 : a.canonicalUrl > b.canonicalUrl ? 1 : 0));
  const kept = [], dups = [];
  for (const it of norm) {
    const ks = keywordSet(it);
    const match = kept.find(k => k.canonicalUrl === it.canonicalUrl || jaccard(ks, k._kw) >= threshold);
    if (match) { it._dupOf = match; dups.push(it); }
    else { it._kw = ks; kept.push(it); }
  }
  let n = 0;
  for (const k of kept) k.id = `E${n++}`;
  for (const d of dups) { d.id = `E${n++}`; d.duplicate_of = d._dupOf.id; }
  const all = [...kept, ...dups];
  for (const x of all) { delete x._kw; delete x._dupOf; }
  return all;
}

/* ---------- parsing helpers ---------- */
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&'); // &amp; last so "&amp;lt;" is not double-decoded
}
// Decode first (feeds often HTML-encode their markup), strip tags, then decode leftovers like &nbsp;.
function stripTags(s) { return decodeEntities(decodeEntities(String(s || '')).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  if (!m) return '';
  return m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1');
}

function parseGoogleNewsRss(xml) {
  const items = [];
  for (const m of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    let title = stripTags(tag(b, 'title'));
    const publisher = stripTags(tag(b, 'source')) || (title.match(/ - ([^-]+)$/) || [])[1] || 'Google News';
    title = title.replace(/\s+-\s+[^-]+$/, '');
    const pub = tag(b, 'pubDate');
    const d = pub ? new Date(pub) : null;
    items.push({
      source: 'google_news', publisher: publisher.trim(), title,
      // Google News descriptions usually just repeat the headline and publisher; drop those so the snippet is real context or empty.
      snippet: stripTags(tag(b, 'description')).replace(title, '').replace(publisher.trim(), '').replace(/\s+/g, ' ').trim().slice(0, 400),
      url: stripTags(tag(b, 'link')),
      publishedAt: d && !isNaN(d) ? d.toISOString() : null,
    });
  }
  return items;
}

/** Query: entities first, then the most informative tokens, capped at 10 words. */
function buildQuery(claim) {
  const ents = [...claim.entities.people, ...claim.entities.organizations, ...claim.entities.places].join(' ').split(/\s+/);
  const nums = claim.numbers.filter(n => n.unit === 'magnitude').map(n => String(n.value));
  const words = [...new Set([...ents, ...nums, ...claim.tokens].map(w => w.trim()).filter(w => w.length > 1))];
  return words.slice(0, 10).join(' ');
}

/** GDELT rejects punctuation and keywords shorter than 3 characters ("illegal char" error), so reduce the query to plain words. */
function gdeltQuery(q) {
  const words = String(q).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^A-Za-z0-9]+/).filter(w => w.length >= 3 && !/^(and|or|not|the)$/i.test(w));
  return [...new Set(words.map(w => w.toLowerCase()))].slice(0, 8).join(' ');
}

async function getText(fetchFn, url, { timeoutMs = 8000, headers = {} } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let res;
    try { res = await fetchFn(url, { signal: ctl.signal, headers: { 'User-Agent': 'ClaimsToCitations/1.0 (student research project)', ...headers } }); }
    catch (e) { const c = e && e.cause; throw new Error(`${e.message}${c ? ` [${c.code || c.name}${c.message && c.message !== c.code ? ': ' + String(c.message).slice(0, 60) : ''}]` : ''}`); } // undici hides the real reason in e.cause
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

/** Bing News RSS: a second keyless news feed. Its links carry the real article address in the url= parameter. */
function parseBingNewsRss(xml) {
  const items = [];
  for (const m of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    const title = stripTags(tag(b, 'title'));
    let link = stripTags(tag(b, 'link'));
    try { const u = new URL(link).searchParams.get('url'); if (u) link = u; } catch { /* keep the raw link */ }
    const publisher = stripTags(tag(b, 'News:Source')) || (() => { try { return new URL(link).hostname.replace(/^www\./, ''); } catch { return 'Bing News'; } })();
    const pub = tag(b, 'pubDate'); const d = pub ? new Date(pub) : null;
    if (title && link) items.push({ source: 'bing_news', publisher: publisher.trim(), title, snippet: stripTags(tag(b, 'description')).replace(/\s+/g, ' ').trim().slice(0, 400), url: link, publishedAt: d && !isNaN(d) ? d.toISOString() : null });
  }
  return items;
}
async function fromBingNews(q, fetchFn) {
  return parseBingNewsRss(await getText(fetchFn, `https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&setlang=en-US`)).slice(0, 10);
}

async function fromGoogleNews(q, fetchFn) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
  return parseGoogleNewsRss(await getText(fetchFn, url)).slice(0, 10);
}

function parseGdelt(json) {
  const seen = s => { const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/); return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z` : null; };
  return ((json && json.articles) || []).filter(a => a.url && a.title).map(a => ({ source: 'gdelt', publisher: a.domain || 'GDELT', title: stripTags(a.title), snippet: '', url: a.url, publishedAt: seen(a.seendate) }));
}
// GDELT returns direct article URLs (so full text can be read). Free, key-free, rate limited to about 1 request per 5 s.
// GDELT allows about one request per 5 s per IP and answers HTTP 429 beyond that. In the live app (real fetch) requests are
// spaced 6 s apart, repeated queries are cached, and after a 429 GDELT is paused for 60 s so it stops adding warnings.
const gdelt = { next: 0, pausedUntil: 0, cache: new Map() };
async function fromGdelt(q, fetchFn, { sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now() } = {}) {
  if (!gdeltQuery(q)) return [];
  const live = fetchFn === globalThis.fetch; // tests inject a fake fetch and are not throttled
  if (live) {
    const hit = gdelt.cache.get(q); if (hit && now() - hit.t < 10 * 60 * 1000) return hit.items;
    if (now() < gdelt.pausedUntil) return [];
    const wait = gdelt.next - now();
    if (wait > 7000) return [];            // another request is queued; do not stall this check
    if (wait > 0) await sleep(wait);
    gdelt.next = now() + 6000;
  }
  const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(gdeltQuery(q) + ' sourcelang:english')}&mode=artlist&format=json&maxrecords=10&sort=datedesc`;
  try {
    const text = await getText(fetchFn, url, { timeoutMs: 20000 });
    if (!/^\s*[{\[]/.test(text)) { throw new Error('GDELT answered: ' + text.replace(/\s+/g, ' ').slice(0, 90)); }
    const items = parseGdelt(JSON.parse(text)).slice(0, 10);
    if (live) gdelt.cache.set(q, { t: now(), items });
    return items;
  } catch (e) {
    // GDELT is an optional extra source. In the live app any failure (rate limit, timeout, abort) is silent:
    // pause it for a few minutes and carry on with the other sources instead of showing a warning.
    if (live) { gdelt.pausedUntil = now() + (/429/.test(e.message) ? 60000 : 5 * 60000); return []; }
    throw e;
  }
}

async function fromWikipedia(q, fetchFn) {
  const url = `https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(q)}&limit=5`;
  const data = JSON.parse(await getText(fetchFn, url));
  return (data.pages || []).map(p => ({
    source: 'wikipedia', publisher: 'Wikipedia', title: p.title,
    snippet: stripTags(p.excerpt || p.description || ''),
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.key)}`, publishedAt: null,
  }));
}

async function fromEonet(q, fetchFn, claim) {
  const data = JSON.parse(await getText(fetchFn, 'https://eonet.gsfc.nasa.gov/api/v3/events?status=all&limit=20&days=30'));
  const words = claim.tokens.filter(t => t.length > 3);
  return (data.events || [])
    .filter(e => words.some(w => `${e.title} ${(e.categories || []).map(c => c.title).join(' ')}`.toLowerCase().includes(w)))
    .slice(0, 5)
    .map(e => ({
      source: 'nasa_eonet', publisher: 'NASA EONET', title: e.title,
      snippet: `${(e.categories || []).map(c => c.title).join(', ')} event tracked by NASA EONET.`,
      url: (e.sources && e.sources[0] && e.sources[0].url) || e.link,
      publishedAt: e.geometry && e.geometry.length ? new Date(e.geometry[e.geometry.length - 1].date).toISOString() : null,
    }));
}

async function fromUsgs(q, fetchFn, claim) {
  const mag = claim.numbers.find(n => n.unit === 'magnitude');
  const start = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const minmag = mag ? Math.max(0, mag.value - 1) : 4;
  const url = `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&orderby=time&limit=10&starttime=${start}&minmagnitude=${minmag}`;
  const data = JSON.parse(await getText(fetchFn, url));
  return (data.features || []).map(f => ({
    source: 'usgs', publisher: 'USGS', title: f.properties.title,
    snippet: `Magnitude ${f.properties.mag} earthquake, ${f.properties.place}.`,
    url: f.properties.url, publishedAt: new Date(f.properties.time).toISOString(),
  }));
}

/** Retrieve from every applicable source in parallel; one failing source never blocks the others. */
// Live-fetch guard: remember results for 10 minutes and, after an HTTP 429, leave that source alone for 90 s
// (hammering a rate-limited source only extends the block). Tests inject a fake fetch and bypass this.
const guard = { cache: new Map(), pausedUntil: {} };
async function guarded(name, q, fn, fetchFn) {
  if (fetchFn !== globalThis.fetch || name === 'gdelt') return fn(); // gdelt has its own throttle
  const key = name + '|' + q, hit = guard.cache.get(key);
  if (hit && Date.now() - hit.t < 600000) return hit.items;
  if (Date.now() < (guard.pausedUntil[name] || 0)) throw new Error('rate limited earlier, paused briefly; try again in a minute');
  try { const items = await fn(); guard.cache.set(key, { t: Date.now(), items }); return items; }
  catch (e) { if (/429/.test(e.message)) guard.pausedUntil[name] = Date.now() + 90000; throw e; }
}

async function retrieveEvidence(claim, { fetch: fetchFn = globalThis.fetch } = {}) {
  const q = buildQuery(claim);
  const text = claim.text;
  const jobs = [['google_news', () => fromGoogleNews(q, fetchFn)], ['bing_news', () => fromBingNews(q, fetchFn)], ['wikipedia', () => fromWikipedia(q, fetchFn)]];
  if (process.env.GDELT !== '0') jobs.splice(1, 0, ['gdelt', () => fromGdelt(q, fetchFn)]); // set GDELT=0 in .env to skip it
  if (NATURAL_EVENT_WORDS.test(text)) jobs.push(['nasa_eonet', () => fromEonet(q, fetchFn, claim)]);
  if (QUAKE_WORDS.test(text)) jobs.push(['usgs', () => fromUsgs(q, fetchFn, claim)]);
  const results = await Promise.allSettled(jobs.map(([name, fn]) => guarded(name, q, fn, fetchFn)));
  const raw = [], errors = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') raw.push(...r.value.filter(x => x.url && x.title));
    else errors.push({ source: jobs[i][0], error: String(r.reason && r.reason.message || r.reason) });
  });
  const items = dedupe(raw.map(it => ({ ...it, isFactCheck: FACT_CHECK_PUBLISHERS.test(it.publisher || '') })));
  return { query: q, items, errors, retrievedAt: new Date().toISOString() };
}

module.exports = { parseBingNewsRss, gdeltQuery, parseGdelt, canonicalUrl, jaccard, keywordSet, dedupe, parseGoogleNewsRss, buildQuery, retrieveEvidence, decodeEntities, stripTags, FACT_CHECK_PUBLISHERS };
