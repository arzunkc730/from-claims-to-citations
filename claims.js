'use strict';
// Claim extraction: tokenization, entities, dates, numbers, negation, claim splitting.
// Pure functions only (no network, no I/O) so they can be unit-tested directly.

const STOPWORDS = new Set(('a an the and or but if then else of at by for with about against between into through during before after ' +
  'above below to from up down in out on off over under again further once here there when where why how all any both each few more most ' +
  'other some such no nor not only own same so than too very can will just is are was were be been being have has had do does did this that ' +
  'these those it its he she they them his her their we you i our your as also who whom which what said says say').split(/\s+/));

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const RECENCY_WORDS = ['today', 'tonight', 'yesterday', 'recently', 'this week', 'this month', 'this morning', 'just now', 'last night', 'currently', 'latest'];
const NEGATION_MARKERS = new Set(['no', 'not', 'never', 'without', 'none', 'nobody', 'nothing', 'neither', 'nor', 'cannot', "didn't", "wasn't", "weren't", "hasn't", "haven't", "isn't", "aren't", "doesn't", "don't", "won't", 'denied', 'zero']);
const FACTUAL_NOUNS = new Set(['casualties', 'casualty', 'deaths', 'death', 'injuries', 'injured', 'damage', 'survivors', 'victims', 'fatalities', 'evidence', 'cases', 'arrests', 'attack', 'flooding', 'tsunami', 'warning', 'warnings', 'outage', 'outages', 'losses', 'rain', 'earthquake']);
const HEDGES = ['may ', 'might ', 'could ', 'allegedly', 'reportedly', 'rumor', 'rumour', 'perhaps', 'possibly', 'some say', 'it is believed', 'i think', 'i believe', 'in my opinion', 'supposedly', 'apparently'];
const FACT_VERBS = /\b(said|says|announced|reported|killed|died|confirmed|declared|signed|won|lost|rose|fell|increased|decreased|struck|hit|launched|arrested|elected|approved|rejected|released|found|showed|occurred|happened|began|ended|opened|closed|caused|destroyed)\b/i;
const ORG_WORDS = /\b(University|Agency|Organization|Organisation|Council|Ministry|Bank|Inc|Corp|Corporation|Company|Association|Institute|Department|Committee|Commission|Service|Administration|Authority|Union|Party|Government|Court|Police|Army|Survey|Foundation)\b/;
const SENTENCE_STARTERS = new Set(['The', 'A', 'An', 'In', 'On', 'At', 'It', 'He', 'She', 'They', 'We', 'This', 'That', 'These', 'Those', 'There', 'Here', 'After', 'Before', 'During', 'When', 'While', 'But', 'And', 'Or', 'If', 'As', 'By', 'For', 'From', 'With', 'Some', 'Many', 'Most', 'No', 'Not', 'Today', 'Yesterday', 'Officials', 'Scientists']);

function tokenize(text) {
  if (!text) return [];
  return String(text).toLowerCase()
    .replace(/[’']/g, "'")
    .split(/[^\p{L}\p{N}.']+/u)
    .map(t => t.replace(/^[.']+|[.']+$/g, ''))
    .filter(t => t.length > 1 && !STOPWORDS.has(t));
}

function toISO(d) { return d.toISOString().slice(0, 10); }

/** Numbers with units. "magnitude 7.1" -> {value:7.1, unit:'magnitude'}. */
function extractNumbers(text) {
  const out = [];
  const seen = new Set();
  const push = (value, unit, raw) => {
    const k = value + '|' + unit;
    if (!seen.has(k) && Number.isFinite(value)) { seen.add(k); out.push({ value, unit, raw }); }
  };
  const t = String(text || '');
  // Magnitude first so the generic pass does not double count it.
  for (const m of t.matchAll(/\bmagnitude\s*(\d+(?:\.\d+)?)|\bM\s?(\d+(?:\.\d+)?)\b/g)) {
    push(parseFloat(m[1] || m[2]), 'magnitude', m[0]);
  }
  const unitRe = '(%|percent|per cent|km|kilomet(?:er|re)s?|miles?|people|deaths|dead|injured|million|billion|thousand|degrees|mph|kph|mm|cm|metres|meters)';
  for (const m of t.matchAll(new RegExp('(?<![\\d.])(\\d[\\d,]*(?:\\.\\d+)?)\\s?' + unitRe + '?', 'gi'))) {
    const value = parseFloat(m[1].replace(/,/g, ''));
    const unit = (m[2] || '').toLowerCase();
    if (unit === '' && /^(19|20)\d{2}$/.test(m[1])) continue; // years are dates, not quantities
    if (!unit && out.some(o => o.unit === 'magnitude' && o.value === value)) continue;
    push(value, unit.replace('per cent', 'percent') || 'count', m[0].trim());
  }
  return out;
}

/** Dates. Absolute dates are parsed; vague recency is flagged without asserting a date. */
function extractDates(text, now = new Date()) {
  const t = String(text || '');
  const lower = t.toLowerCase();
  const dates = [];
  for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) dates.push({ kind: 'day', iso: m[0] });
  const monthRe = new RegExp('\\b(?:on\\s+)?(?:(\\d{1,2})\\s+)?(' + MONTHS.join('|') + ')(?:\\s+(\\d{1,2})(?:st|nd|rd|th)?)?,?\\s+(\\d{4})\\b', 'gi');
  for (const m of t.matchAll(monthRe)) {
    const mm = String(MONTHS.indexOf(m[2].toLowerCase()) + 1).padStart(2, '0');
    const day = m[1] || m[3];
    if (day) dates.push({ kind: 'day', iso: `${m[4]}-${mm}-${String(day).padStart(2, '0')}` });
    else dates.push({ kind: 'month', iso: `${m[4]}-${mm}` });
  }
  const covered = dates.map(d => d.iso.slice(0, 4));
  for (const m of t.matchAll(/\bin\s+((?:19|20)\d{2})\b/g)) {
    if (!dates.some(d => d.iso.startsWith(m[1]))) dates.push({ kind: 'year', iso: m[1] });
  }
  void covered;
  const recent = RECENCY_WORDS.some(w => lower.includes(w));
  const relative = [];
  if (/\byesterday\b/.test(lower)) { const d = new Date(now); d.setUTCDate(d.getUTCDate() - 1); relative.push({ word: 'yesterday', iso: toISO(d) }); }
  if (/\btoday\b|\btonight\b|\bthis morning\b/.test(lower)) relative.push({ word: 'today', iso: toISO(now) });
  return { dates, recent, relative };
}

/** Capitalized-sequence entity heuristics. Good enough for retrieval queries, not for NER research. */
function extractEntities(text) {
  const t = String(text || '');
  const people = new Set(), places = new Set(), organizations = new Set();
  const re = /\b([A-Z][\p{L}'-]+(?:\s+(?:of|de|the|van|von|al)\s+[A-Z][\p{L}'-]+|\s+[A-Z][\p{L}'-]+)*)\b/gu;
  for (const m of t.matchAll(re)) {
    let name = m[1].trim();
    const words = name.split(/\s+/);
    if (words.length === 1 && SENTENCE_STARTERS.has(words[0])) continue;
    // A lone capitalized word at the start of a sentence is usually just capitalization, not a name.
    const atStart = m.index === 0 || /[.!?]\s+$/.test(t.slice(Math.max(0, m.index - 3), m.index));
    if (words.length === 1 && atStart && !ORG_WORDS.test(name)) continue;
    if (SENTENCE_STARTERS.has(words[0]) && words.length > 1) name = words.slice(1).join(' ');
    if (!name || MONTHS.includes(name.toLowerCase())) continue;
    const before = t.slice(Math.max(0, m.index - 12), m.index).toLowerCase();
    if (ORG_WORDS.test(name)) organizations.add(name);
    else if (/\b(in|near|at|from|across|off|outside)\s*$/.test(before)) places.add(name);
    else if (name.split(/\s+/).length >= 2) people.add(name);
    else places.add(name);
  }
  return { people: [...people], places: [...places], organizations: [...organizations], numbers: extractNumbers(t) };
}

/**
 * Negation is only reported when the marker sits within a small window before a factual noun
 * ("no casualties"). `scoped` means the negation covers a sub-proposition and the claim has other
 * content, so it must narrow the verdict rather than flip the whole claim.
 */
function detectNegation(text, windowSize = 3) {
  const tokens = String(text || '').toLowerCase().replace(/[’]/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean);
  const scopes = [];
  const scopeIdx = new Set();
  tokens.forEach((tok, i) => {
    if (!FACTUAL_NOUNS.has(tok)) return;
    for (let j = Math.max(0, i - windowSize); j < i; j++) {
      if (NEGATION_MARKERS.has(tokens[j])) { scopes.push({ marker: tokens[j], noun: tok }); for (let k = j; k <= i; k++) scopeIdx.add(k); break; }
    }
  });
  const present = scopes.length > 0;
  const outside = tokens.filter((t, i) => !scopeIdx.has(i) && !STOPWORDS.has(t)).length;
  const scoped = present && outside >= 4;
  return { present, scoped, wholeClaim: present && !scoped, scopes };
}

/** Split article text into individual verifiable claims (max 5). */
function splitClaims(text, { max = 5, min = 15, maxLen = 400 } = {}) {
  const sentences = String(text || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/);
  const out = [];
  for (const raw of sentences) {
    const s = raw.trim();
    if (s.length < min || s.length > maxLen) continue;
    const lower = ' ' + s.toLowerCase() + ' ';
    if (HEDGES.some(h => lower.includes(h.startsWith(' ') ? h : ' ' + h) || lower.includes(h))) continue;
    if (s.endsWith('?')) continue;
    const hasDigit = /\d/.test(s);
    const hasProper = /(?<!^)(?<![.!?]\s)\b[A-Z][a-z]{2,}/.test(s);
    if (!(hasDigit || hasProper || FACT_VERBS.test(s))) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** Full structured claim used by the rest of the pipeline. */
function extractClaim(text, { now = new Date() } = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const ents = extractEntities(clean);
  return {
    text: clean,
    tokens: tokenize(clean),
    entities: ents,
    numbers: ents.numbers,
    dates: extractDates(clean, now),
    negation: detectNegation(clean),
  };
}

module.exports = { STOPWORDS, tokenize, extractNumbers, extractDates, extractEntities, detectNegation, splitClaims, extractClaim };
