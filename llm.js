'use strict';
// LLM provider abstraction: .env loading, provider selection, key validation, retries, and the
// structured claim-evidence labelling step. The model is restricted to the retrieved title/snippet.

const { cleanJson, validateLabels, salvageLabels } = require('./verdict');

/** Parse .env text. Handles a UTF-8 BOM, CRLF line endings, comments and quoted values. */
function parseEnv(text) {
  const env = {};
  const src = String(text || '').replace(/^﻿/, '');
  for (const line of src.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    env[m[1]] = v;
  }
  return env;
}

/** Load .env into an env object without overriding variables already set. */
function loadEnv(path = '.env', target = process.env, fs = require('fs')) {
  try { const parsed = parseEnv(fs.readFileSync(path, 'utf8')); for (const [k, v] of Object.entries(parsed)) if (target[k] === undefined) target[k] = v; return parsed; }
  catch { return {}; }
}

const PROVIDERS = {
  anthropic: { keyVar: 'ANTHROPIC_API_KEY', modelVar: 'ANTHROPIC_MODEL', textModel: 'claude-haiku-5-5', visionModel: 'claude-haiku-5-5', pattern: /^sk-ant-[A-Za-z0-9_-]{20,}$/ },
  gemini: { keyVar: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL', textModel: 'gemini-2.0-flash', visionModel: 'gemini-2.0-flash', pattern: /^AIza[A-Za-z0-9_-]{30,}$/ },
  openai: { keyVar: 'OPENAI_API_KEY', modelVar: 'OPENAI_MODEL', textModel: 'gpt-4o-mini', visionModel: 'gpt-4o-mini', pattern: /^sk-[A-Za-z0-9_-]{20,}$/ },
};
const ORDER = ['anthropic', 'gemini', 'openai'];
const PLACEHOLDER = /^(|your[_-]?(api[_-]?)?key(_here)?|changeme|xxx+|replace[_-]?me|<.*>|todo|none|null)$/i;

function validateKey(provider, key, env = process.env) {
  const p = PROVIDERS[provider];
  if (!p) return { ok: false, reason: `Unknown provider "${provider}".` };
  const k = String(key || '').trim();
  if (PLACEHOLDER.test(k)) return { ok: false, reason: `${p.keyVar} is empty or a placeholder.` };
  if (provider === 'openai' && env.OPENAI_BASE_URL === undefined && !p.pattern.test(k)) return { ok: false, reason: `${p.keyVar} does not look like a valid key.` };
  if (provider !== 'openai' && !p.pattern.test(k)) return { ok: false, reason: `${p.keyVar} does not look like a valid key.` };
  return { ok: true };
}

/**
 * Decide which provider to use.
 *   status 'ok'            -> use result.provider
 *   status 'unavailable'   -> no key configured at all (operational limitation)
 *   status 'misconfigured' -> a key is present but invalid, or LLM_PROVIDER names a provider without a key
 */
function selectProvider(env = process.env) {
  const wanted = String(env.LLM_PROVIDER || '').trim().toLowerCase();
  if (wanted) {
    if (!PROVIDERS[wanted]) return { status: 'misconfigured', reason: `LLM_PROVIDER "${wanted}" is not supported (use anthropic, gemini or openai).` };
    const key = env[PROVIDERS[wanted].keyVar];
    if (!key || PLACEHOLDER.test(String(key).trim())) return { status: 'misconfigured', reason: `LLM_PROVIDER is "${wanted}" but ${PROVIDERS[wanted].keyVar} is not set.` };
    const v = validateKey(wanted, key, env);
    return v.ok ? { status: 'ok', provider: wanted, key: key.trim() } : { status: 'misconfigured', reason: v.reason };
  }
  const present = ORDER.filter(n => env[PROVIDERS[n].keyVar] && !PLACEHOLDER.test(String(env[PROVIDERS[n].keyVar]).trim()));
  if (!present.length) return { status: 'unavailable', reason: 'No LLM API key is configured.' };
  for (const n of present) { const v = validateKey(n, env[PROVIDERS[n].keyVar], env); if (v.ok) return { status: 'ok', provider: n, key: env[PROVIDERS[n].keyVar].trim() }; }
  return { status: 'misconfigured', reason: validateKey(present[0], env[PROVIDERS[present[0]].keyVar], env).reason };
}

const defaultSleep = ms => new Promise(r => setTimeout(r, ms));

/** POST with exponential backoff on 429, 5xx and network errors. Auth errors fail immediately. */
async function postWithRetry(fetchFn, url, init, { retries = 3, baseMs = 500, sleep = defaultSleep } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchFn(url, init);
      if (res.ok) return res;
      const body = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}${body ? ': ' + body.slice(0, 160) : ''}`);
      err.status = res.status;
      if (res.status === 401 || res.status === 403) { err.code = 'auth'; throw err; }
      if (res.status !== 429 && res.status < 500) { err.code = 'client'; throw err; }
      lastErr = err;
    } catch (e) {
      if (e.code === 'auth' || e.code === 'client') throw e;
      lastErr = e;
    }
    if (attempt < retries) await sleep(baseMs * 2 ** attempt);
  }
  throw lastErr;
}

function buildRequest(provider, key, env, { system, user, kind = 'text', image }) {
  const cfg = PROVIDERS[provider];
  const model = env[cfg.modelVar] || (kind === 'vision' ? cfg.visionModel : cfg.textModel);
  if (provider === 'anthropic') {
    const content = image ? [{ type: 'image', source: { type: 'base64', media_type: image.mime, data: image.base64 } }, { type: 'text', text: user }] : user;
    return { url: 'https://api.anthropic.com/v1/messages', init: { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model, max_tokens: 4096, system, messages: [{ role: 'user', content }] }) }, read: j => (j.content || []).map(c => c.text || '').join('') };
  }
  if (provider === 'gemini') {
    const parts = [{ text: `${system}\n\n${user}` }];
    if (image) parts.push({ inline_data: { mime_type: image.mime, data: image.base64 } });
    return { url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0 } }) }, read: j => (((j.candidates || [])[0] || {}).content || { parts: [] }).parts.map(p => p.text || '').join('') };
  }
  const base = (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const userContent = image ? [{ type: 'text', text: user }, { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } }] : user;
  return { url: `${base}/chat/completions`, init: { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ model, temperature: 0, messages: [{ role: 'system', content: system }, { role: 'user', content: userContent }] }) }, read: j => ((j.choices || [])[0] || { message: {} }).message.content || '' };
}

async function callLLM(opts, ctx = {}) {
  const env = ctx.env || process.env;
  const sel = selectProvider(env);
  if (sel.status !== 'ok') { const e = new Error(sel.reason); e.code = sel.status; throw e; }
  const { url, init, read } = buildRequest(sel.provider, sel.key, env, opts);
  const res = await postWithRetry(ctx.fetch || globalThis.fetch, url, init, { sleep: ctx.sleep, baseMs: ctx.baseMs });
  return { text: read(await res.json()), provider: sel.provider };
}

const SYSTEM_PROMPT = [
  'You compare ONE claim against a numbered list of evidence items.',
  'Use ONLY the title and the snippet or article text of each item. Do not use outside knowledge.',
  'For every item return a relation: supports, partial, contradicts, neutral or irrelevant.',
  '"supports" = the item reports the same facts as the claim. Different wording, rounding, a nearby place name, or extra details the claim does not mention still count as supports.',
  '"partial" = the item confirms the main fact of the claim but gives a different value for a secondary detail that the claim states.',
  '"contradicts" = the item reports a different value for the main fact of the claim, even if it never explicitly denies the claim (for example a different person, outcome, place or a clearly different key number).',
  '"neutral" = the item is about the same topic but neither confirms nor conflicts with the specific facts of the claim.',
  '"contradicts" = the text states the opposite. If the contradiction only concerns a negated sub-part of the claim, add "basis":"scoped_negation".',
  'Respond with JSON only: {"labels":[{"index":0,"relation":"supports","reason":"<one short sentence, max 120 chars>"}]}',
].join('\n');

function buildComparisonPrompt(claim, items) {
  const list = items.map((it, i) => `[${i}] (${it.publisher}) ${it.title}\n    ${it.excerpt ? 'ARTICLE TEXT: ' + it.excerpt : (it.snippet || '(no snippet)')}`).join('\n');
  return `CLAIM: ${claim.text}\n\nEVIDENCE:\n${list}`;
}

/**
 * Structured comparison. Returns {method, labels, note, provider}.
 *   'unavailable' / 'misconfigured' -> mapped to the operational-limitation path (no keyword guessing)
 *   'comparison_failed'             -> call or parsing failed after one re-ask
 */
async function compareClaimToEvidence(claim, items, ctx = {}) {
  const env = ctx.env || process.env;
  const sel = selectProvider(env);
  if (sel.status === 'unavailable') return { method: 'unavailable', labels: [], note: 'No LLM API key is configured, so the retrieved evidence was not assessed.' };
  if (sel.status === 'misconfigured') return { method: 'unavailable', labels: [], note: `The LLM configuration is invalid (${sel.reason}), so the retrieved evidence was not assessed.` };
  const usable = items.filter(i => !i.duplicate_of);
  if (!usable.length) return { method: 'llm', labels: [], note: '', provider: sel.provider, indexMap: [] };
  const indexMap = items.map((it, i) => (it.duplicate_of ? -1 : i)).filter(i => i >= 0);
  const prompt = buildComparisonPrompt(claim, usable);
  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { text } = await callLLM({ system: SYSTEM_PROMPT, user: prompt, kind: 'text' }, ctx);
      const v = validateLabels(cleanJson(text) || salvageLabels(text), usable.length);
      if (v.ok) return { method: 'llm', labels: v.labels.map(l => ({ ...l, index: indexMap[l.index] })), rejected: v.rejected, note: '', provider: sel.provider };
      lastErr = 'The model response could not be parsed.';
    } catch (e) {
      lastErr = e.message;
      if (e.code === 'auth') return { method: 'comparison_failed', labels: [], note: `The LLM provider rejected the API key (${e.message}). Check the key in .env.`, provider: sel.provider };
    }
  }
  return { method: 'comparison_failed', labels: [], note: `The comparison step failed: ${lastErr}`, provider: sel.provider };
}

/** Optional: one-sentence description of an image, used only as extra context. */
async function describeImage(image, ctx = {}) {
  const sel = selectProvider(ctx.env || process.env);
  if (sel.status !== 'ok') return null;
  try {
    const { text } = await callLLM({ system: 'Describe the image in one factual sentence. Do not guess identities.', user: 'Describe this image.', kind: 'vision', image }, ctx);
    return String(text || '').trim().slice(0, 300) || null;
  } catch { return null; }
}

module.exports = { parseEnv, loadEnv, PROVIDERS, validateKey, selectProvider, postWithRetry, buildRequest, callLLM, buildComparisonPrompt, compareClaimToEvidence, describeImage };
