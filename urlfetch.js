'use strict';
// Safe article fetching: SSRF protection (private ranges, redirect re-check), content-type check,
// boilerplate stripping and a minimum-text floor. Note: hostnames are checked textually; DNS is not
// resolved, so a public name that resolves to a private address is a documented limitation.

const { decodeEntities } = require('./evidence');

const MIN_TEXT = 100;
const MAX_REDIRECTS = 5;

function ipv4ToInt(h) { const p = h.split('.').map(Number); return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]; }

function isPrivateHost(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) h = mapped[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const parts = h.split('.').map(Number);
    if (parts.some(n => n > 255)) return true;
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(':')) return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  if (/^0x[0-9a-f]+$/.test(h) || /^\d+$/.test(h)) return true; // numeric host tricks
  return false;
}

function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'That is not a valid URL.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'Only http and https URLs are allowed.' };
  if (u.username || u.password) return { ok: false, reason: 'URLs with embedded credentials are not allowed.' };
  if (isPrivateHost(u.hostname)) return { ok: false, reason: 'Private-network addresses are blocked.' };
  return { ok: true, url: u };
}

/** Reduce HTML to readable article text. */
function htmlToText(html) {
  let h = String(html || '');
  h = h.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const t of ['script', 'style', 'noscript', 'nav', 'header', 'footer', 'aside', 'form', 'svg']) h = h.replace(new RegExp(`<${t}[\\s\\S]*?</${t}>`, 'gi'), ' ');
  const main = h.match(/<article[\s\S]*?<\/article>/i) || h.match(/<main[\s\S]*?<\/main>/i);
  if (main) h = main[0];
  h = h.replace(/<\/(p|div|h[1-6]|li|br|tr)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<sup[^>]*class="[^"]*reference[^"]*"[\s\S]*?<\/sup>/gi, ' ');
  h = h.replace(/<[^>]+>/g, ' ');
  h = decodeEntities(h);
  h = h.replace(/\[\s*(?:\d+|citation needed|note \d+)\s*\]/gi, ''); // Wikipedia citation markers
  return h.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

function titleOf(html) { const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i); return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : ''; }

async function fetchArticle(rawUrl, { fetch: fetchFn = globalThis.fetch, timeoutMs = 10000 } = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const v = validateUrl(current);
    if (!v.ok) { const e = new Error(v.reason); e.code = 'blocked'; throw e; }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try { res = await fetchFn(v.url.toString(), { redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': 'ClaimsToCitations/1.0 (student research project)', Accept: 'text/html,application/xhtml+xml' } }); }
    catch (err) { const e = new Error(`Could not fetch the page: ${err.message}`); e.code = 'fetch_failed'; throw e; }
    finally { clearTimeout(timer); }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), v.url).toString(); // re-validated at the top of the loop
      continue;
    }
    if (!res.ok) { const e = new Error(`The page returned HTTP ${res.status}.`); e.code = 'fetch_failed'; throw e; }
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (!/text\/html|application\/xhtml\+xml/.test(ct)) { const e = new Error('Only HTML pages can be checked (got ' + (ct || 'unknown content type') + ').'); e.code = 'bad_content'; throw e; }
    const html = await res.text();
    const text = htmlToText(html);
    if (text.length < MIN_TEXT) { const e = new Error('Not enough readable text was found on the page (it may be paywalled or script-only).'); e.code = 'too_short'; throw e; }
    return { url: v.url.toString(), finalUrl: current, title: titleOf(html), text };
  }
  const e = new Error('Too many redirects.'); e.code = 'fetch_failed'; throw e;
}

module.exports = { isPrivateHost, validateUrl, htmlToText, titleOf, fetchArticle, MIN_TEXT, ipv4ToInt };
