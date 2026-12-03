'use strict';
// Express server and pipeline orchestration: input validation, upload limits, SQLite persistence,
// visitor-scoped history and CORS. `createApp` takes injectable dependencies so it can be tested
// end to end without network access or paid services.

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const { extractClaim, splitClaims } = require('./claims');
const { retrieveEvidence } = require('./evidence');
const { compareClaimToEvidence, loadEnv } = require('./llm');
const { applyStances, computeVerdict, VERDICTS } = require('./verdict');
const { fetchArticle, validateUrl } = require('./urlfetch');
const { enrichEvidence } = require('./enrich');
const media = require('./media');

const IMAGE_LIMIT = 25 * 1024 * 1024;
const VIDEO_LIMIT = 100 * 1024 * 1024;
const MAX_TEXT = 5000;
const VISITOR_RE = /^[A-Za-z0-9_-]{8,64}$/;

function openDb(file) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim TEXT NOT NULL, content_type TEXT NOT NULL, verdict TEXT NOT NULL, summary TEXT NOT NULL,
    evidence_json TEXT NOT NULL, analysis_json TEXT NOT NULL, sources_json TEXT NOT NULL,
    retrieved_at TEXT NOT NULL, visitor_id TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_visitor ON verifications(visitor_id, id DESC);`);
  return db;
}

/** Run the full pipeline for one claim and return the (unsaved) record. */
async function verifyClaim(claimText, ctx, { contentType = 'text', extraAnalysis = {} } = {}) {
  const claim = extractClaim(claimText, { now: ctx.now ? ctx.now() : new Date() });
  const retrieval = await retrieveEvidence(claim, { fetch: ctx.fetch });
  let enrichment = { read: 0, attempted: 0 };
  if (ctx.env.ENRICH_ARTICLES !== '0') { // read the top sources in full (set ENRICH_ARTICLES=0 to disable)
    const r = await enrichEvidence(retrieval.items, claim, { fetch: ctx.fetch });
    retrieval.items = r.items; enrichment = { read: r.read, attempted: r.attempted };
  }
  const cmp = await compareClaimToEvidence(claim, retrieval.items, { fetch: ctx.fetch, env: ctx.env, sleep: ctx.sleep });
  const items = cmp.method === 'llm' ? applyStances(retrieval.items, cmp.labels, claim) : retrieval.items.map(i => ({ ...i, relation: 'unassessed', reason: '', stanceMethod: cmp.method }));
  const v = computeVerdict(items, { stanceMethod: cmp.method, note: cmp.note });
  // Source failures are for the operator only: logged in the server console, never shown in the interface.
  if (retrieval.errors.length && process.env.NODE_ENV !== 'test') console.warn(`[retrieval] sources not reached: ${retrieval.errors.map(e => `${e.source} (${String(e.error).slice(0, 90)})`).join(', ')}`);
  return {
    claim: claim.text, contentType, verdict: v.verdict, summary: v.summary,
    note: v.note || '',
    evidence: items.map(i => ({ id: i.id, publisher: i.publisher, title: i.title, snippet: i.snippet, excerpt: i.excerpt || null, url: i.url, canonicalUrl: i.canonicalUrl, publishedAt: i.publishedAt, source: i.source, relation: i.relation, reason: i.reason, isFactCheck: !!i.isFactCheck, duplicate_of: i.duplicate_of })),
    analysis: { counts: v.counts, publishers: v.publishers, stanceMethod: cmp.method, provider: cmp.provider || null, query: retrieval.query, enrichment, claimInfo: { entities: claim.entities, dates: claim.dates, negation: claim.negation }, ...extraAnalysis },
    retrievedAt: retrieval.retrievedAt,
  };
}

function createApp({ dbPath = process.env.DB_PATH || path.join(__dirname, 'data.sqlite'), fetch: fetchFn = globalThis.fetch, env = process.env, now, sleep, mediaImpl = media, uploadDir = os.tmpdir() } = {}) {
  const db = openDb(dbPath);
  const ctx = { fetch: fetchFn, env, now, sleep };
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set({ 'Access-Control-Allow-Origin': env.CORS_ORIGIN || '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Visitor-Id', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  const visitor = (req, res, next) => {
    const v = req.get('x-visitor-id');
    if (!v || !VISITOR_RE.test(v)) return res.status(400).json({ error: 'A valid X-Visitor-Id header is required.' });
    req.visitorId = v; next();
  };

  const insert = db.prepare(`INSERT INTO verifications (claim, content_type, verdict, summary, evidence_json, analysis_json, sources_json, retrieved_at, visitor_id) VALUES (?,?,?,?,?,?,?,?,?)`);
  function save(rec, visitorId) {
    const sources = [...new Set(rec.evidence.filter(e => !e.duplicate_of).map(e => e.canonicalUrl || e.url))];
    const analysis = { ...rec.analysis, note: rec.note };
    const info = insert.run(rec.claim, rec.contentType, rec.verdict, rec.summary, JSON.stringify(rec.evidence), JSON.stringify(analysis), JSON.stringify(sources), rec.retrievedAt, visitorId);
    return { id: Number(info.lastInsertRowid), ...rec };
  }
  const hydrate = r => ({ id: r.id, claim: r.claim, contentType: r.content_type, verdict: r.verdict, summary: r.summary, evidence: JSON.parse(r.evidence_json), analysis: JSON.parse(r.analysis_json), sources: JSON.parse(r.sources_json), retrievedAt: r.retrieved_at });

  app.get('/api/health', (req, res) => {
    const { selectProvider } = require('./llm');
    const sel = selectProvider(env);
    res.json({ ok: true, llm: sel.status === 'ok' ? { status: 'ok', provider: sel.provider } : { status: sel.status, reason: sel.reason } });
  });

  // ---- text ----
  app.post('/api/verify/text', visitor, async (req, res, next) => {
    try {
      const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
      if (!text) return res.status(400).json({ error: 'Please enter a claim to verify.' });
      if (text.length > MAX_TEXT) return res.status(400).json({ error: `Claims are limited to ${MAX_TEXT} characters.` });
      if (!/\p{L}/u.test(text)) return res.status(422).json({ error: 'That does not look like a claim. Write it as a sentence.' });
      res.json(save(await verifyClaim(text, ctx), req.visitorId));
    } catch (e) { next(e); }
  });

  // ---- article URL ----
  app.post('/api/verify/url', visitor, async (req, res, next) => {
    try {
      const url = typeof req.body.url === 'string' ? req.body.url.trim() : '';
      if (!url) return res.status(400).json({ error: 'Please enter an article URL.' });
      const v = validateUrl(url);
      if (!v.ok) return res.status(422).json({ error: v.reason });
      let article;
      try { article = await fetchArticle(url, { fetch: fetchFn }); }
      catch (e) { return res.status(e.code === 'blocked' ? 422 : 502).json({ error: e.message }); }
      const claims = splitClaims(article.text);
      if (!claims.length) return res.status(422).json({ error: 'No verifiable factual claims were found in that article.' });
      const rec = await verifyClaim(claims[0], ctx, { contentType: 'url', extraAnalysis: { article: { url: article.url, title: article.title }, otherClaims: claims.slice(1) } });
      res.json(save(rec, req.visitorId));
    } catch (e) { next(e); }
  });

  // ---- media ----
  const upload = limit => multer({ dest: uploadDir, limits: { fileSize: limit, files: 1 } }).single('file');
  function mediaRoute(kind, limit, mimeRe) {
    app.post(`/api/verify/${kind}`, visitor, (req, res, next) => upload(limit)(req, res, err => err ? next(err) : next()), async (req, res, next) => {
      const file = req.file;
      try {
        if (!file) return res.status(400).json({ error: `Please choose a${kind === 'image' ? 'n image' : ' video'} file.` });
        if (!mimeRe.test(file.mimetype)) return res.status(422).json({ error: `That file type is not supported for ${kind} checks.` });
        const caption = typeof req.body.claim === 'string' ? req.body.claim.trim() : '';
        const claimForFlags = caption ? extractClaim(caption, { now: ctx.now ? ctx.now() : new Date() }) : null;
        let analysis;
        try { analysis = kind === 'image' ? await mediaImpl.analyzeImage(file.path, { claim: claimForFlags }) : await mediaImpl.analyzeVideo(file.path, { claim: claimForFlags }); }
        catch (e) { return res.status(422).json({ error: e.code === 'bad_media' ? e.message : 'That file could not be analysed. It may be corrupted.' }); }
        fs.rmSync(file.path, { force: true }); // delete the upload as soon as analysis is done, before any network work
        const ocrText = analysis.ocr && analysis.ocr.text ? analysis.ocr.text.replace(/\s+/g, ' ').trim() : '';
        const claimText = caption || (ocrText.length >= 20 ? ocrText.slice(0, 300) : '');
        let rec;
        if (claimText) rec = await verifyClaim(claimText, ctx, { contentType: kind, extraAnalysis: { media: analysis, claimSource: caption ? 'caption' : 'ocr' } });
        else rec = { claim: `(${kind} without a text claim)`, contentType: kind, verdict: VERDICTS.INSUFFICIENT, summary: 'Insufficient Evidence: no text claim was supplied and no readable text was found in the media. Add a caption describing the claim to check.', note: '', evidence: [], analysis: { counts: {}, publishers: {}, stanceMethod: 'none', media: analysis }, retrievedAt: new Date().toISOString() };
        // Media signals are context; they are attached to the record but never change the verdict.
        res.json(save(rec, req.visitorId));
      } catch (e) { next(e); }
      finally { if (file) fs.rmSync(file.path, { force: true }); } // backup: also deleted on every error path
    });
  }
  mediaRoute('image', IMAGE_LIMIT, /^image\/(jpeg|png|webp|gif|bmp|tiff)$/);
  mediaRoute('video', VIDEO_LIMIT, /^video\//);

  // ---- history ----
  app.get('/api/history', visitor, (req, res) => {
    const rows = db.prepare('SELECT id, claim, content_type, verdict, retrieved_at FROM verifications WHERE visitor_id = ? ORDER BY id DESC LIMIT 100').all(req.visitorId);
    res.json(rows.map(r => ({ id: r.id, claim: r.claim, contentType: r.content_type, verdict: r.verdict, retrievedAt: r.retrieved_at })));
  });
  app.get('/api/verifications/:id', visitor, (req, res) => {
    const r = db.prepare('SELECT * FROM verifications WHERE id = ? AND visitor_id = ?').get(Number(req.params.id), req.visitorId);
    if (!r) return res.status(404).json({ error: 'Not found.' });
    res.json(hydrate(r));
  });
  app.delete('/api/verifications/:id', visitor, (req, res) => {
    const info = db.prepare('DELETE FROM verifications WHERE id = ? AND visitor_id = ?').run(Number(req.params.id), req.visitorId);
    res.status(info.changes ? 200 : 404).json({ deleted: info.changes });
  });

  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint.' }));

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof multer.MulterError) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large (images 25 MB, videos 100 MB).' : err.message });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong while verifying. Please try again.' });
  });

  app.close = () => db.close();
  app.db = db;
  return app;
}

if (require.main === module) {
  loadEnv(path.join(__dirname, '.env'));
  const port = Number(process.env.PORT) || 3000;
  createApp().listen(port, () => console.log(`From Claims to Citations running at http://localhost:${port}`));
}

module.exports = { createApp, verifyClaim, openDb };
