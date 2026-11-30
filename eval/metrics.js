'use strict';
// Pure evaluation maths: CSV parsing, confusion matrix, precision/recall/F1, Wilson interval.

const LABELS = ['Supported', 'Partially Supported', 'Contradicted', 'Insufficient Evidence'];

/** Minimal RFC-4180 style CSV parser (quotes, escaped quotes, CRLF, BOM). Returns array of objects keyed by header. */
function parseCsv(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(field); field = ''; rows.push(row); row = []; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const clean = rows.filter(r => r.some(f => f.trim() !== ''));
  if (!clean.length) return [];
  const head = clean[0].map(h => h.trim().toLowerCase());
  return clean.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}

function csvEscape(v) { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
function toCsv(rows, columns) { return [columns.join(','), ...rows.map(r => columns.map(c => csvEscape(r[c])).join(','))].join('\n') + '\n'; }

/** Map free-text labels like "supported", "partial", "insufficient" to the canonical four; null if unknown. */
function normalizeLabel(s) {
  const t = String(s || '').trim().toLowerCase();
  if (!t) return null;
  if (t.startsWith('partial')) return 'Partially Supported';
  if (t.startsWith('support')) return 'Supported';
  if (t.startsWith('contra') || t === 'false' || t === 'refuted') return 'Contradicted';
  if (t.startsWith('insuff') || t.startsWith('unverif') || t === 'unknown' || t === 'nei') return 'Insufficient Evidence';
  return null;
}

/** pairs: [{truth, pred}] -> {matrix[truth][pred], n} */
function confusionMatrix(pairs) {
  const m = Object.fromEntries(LABELS.map(a => [a, Object.fromEntries(LABELS.map(b => [b, 0]))]));
  let n = 0;
  for (const { truth, pred } of pairs) { if (m[truth] && m[truth][pred] !== undefined) { m[truth][pred]++; n++; } }
  return { matrix: m, n };
}

function wilson(k, n, z = 1.96) {
  if (!n) return { low: 0, high: 0 };
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), a = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return { low: Math.max(0, (c - a) / d), high: Math.min(1, (c + a) / d) };
}

function perClass(matrix) {
  const out = {};
  for (const l of LABELS) {
    const tp = matrix[l][l];
    const fp = LABELS.reduce((s, o) => s + (o === l ? 0 : matrix[o][l]), 0);
    const fn = LABELS.reduce((s, o) => s + (o === l ? 0 : matrix[l][o]), 0);
    const precision = tp + fp ? tp / (tp + fp) : 0, recall = tp + fn ? tp / (tp + fn) : 0;
    out[l] = { precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0, support: tp + fn };
  }
  return out;
}

/** Headline numbers for one system. falseSupport = truth Contradicted but predicted Supported (the dangerous error). */
function summarize(pairs) {
  const { matrix, n } = confusionMatrix(pairs);
  const pc = perClass(matrix);
  const correct = LABELS.reduce((s, l) => s + matrix[l][l], 0);
  const present = LABELS.filter(l => pc[l].support > 0);
  const macroF1 = present.length ? present.reduce((s, l) => s + pc[l].f1, 0) / present.length : 0;
  const truthContra = LABELS.reduce((s, l) => s + matrix.Contradicted[l], 0);
  const predInsuff = LABELS.reduce((s, l) => s + matrix[l]['Insufficient Evidence'], 0);
  const decisive = pairs.filter(p => p.pred !== 'Insufficient Evidence');
  const decisiveCorrect = decisive.filter(p => p.pred === p.truth).length;
  return {
    n, accuracy: n ? correct / n : 0, accuracyCI: wilson(correct, n), macroF1,
    falseSupport: matrix.Contradicted.Supported, falseSupportRate: truthContra ? matrix.Contradicted.Supported / truthContra : 0,
    abstentionRate: n ? predInsuff / n : 0,
    precisionWhenDecisive: decisive.length ? decisiveCorrect / decisive.length : 0,
    perClass: pc, matrix,
  };
}

module.exports = { LABELS, parseCsv, toCsv, normalizeLabel, confusionMatrix, wilson, perClass, summarize };
