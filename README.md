# From Claims to Citations

An evidence-first verification tool. It extracts a claim (from text, an article URL, an image or a video),
retrieves live evidence from key-free sources, labels each item against the claim with a language model,
and then applies **fixed rules** to produce one of four verdicts: Supported, Partially Supported,
Contradicted, or Insufficient Evidence. Every verdict lists the sources it rests on.

## Run it

Requires Node.js 18+ (tested on 22), FFmpeg/ffprobe and Tesseract on the PATH.

```bash
npm install
cp .env.example .env     # add ONE provider key (Anthropic, Gemini or OpenAI-compatible)
npm start                # http://localhost:3000
npm test                 # 69 automated tests, no network or paid service needed
```

Without a key the app still runs, but every verdict is "Insufficient Evidence" with a note that no
comparison service is configured. It never guesses with keyword matching.

## Evidence sources and full-article reading

Sources searched: Google News RSS, GDELT (direct article links, free, about 1 request per 5 s), Wikipedia, plus NASA EONET and USGS for natural-event claims. The top three non-duplicate articles with direct links are fetched (SSRF-protected) and the paragraphs that best match the claim are passed to the model, so it reads article text instead of only a headline. Google News links are redirects and are not read. Set `ENRICH_ARTICLES=0` in `.env` to turn this off.

## Evaluation

`npm run eval` scores the system against your own labelled claims, an LLM-only baseline and two ablations. See `eval/README.md`.

## Modules (thesis Table 4.1)

| File | Responsibility |
|---|---|
| `claims.js` | Tokenization, entities, dates, numbers, scoped negation, article claim splitting |
| `evidence.js` | Google News RSS, Wikipedia, NASA EONET, USGS retrieval; URL canonicalization; Jaccard de-duplication |
| `verdict.js` | Label validation, numeric/negation guards and the four-verdict rules |
| `llm.js` | `.env` loading, provider selection/validation (Anthropic, Gemini, OpenAI-compatible), retries, structured comparison |
| `urlfetch.js` | Safe article fetching: private-network blocking, redirect re-validation, boilerplate removal |
| `media.js` | Metadata, dHash via FFmpeg, keyframe de-duplication, provenance flags |
| `ocr.js` | Tesseract wrapper (text + mean confidence) |
| `server.js` | Express API, uploads (25 MB image / 100 MB video), SQLite history, visitor-scoped records |
| `public/` | Single-page UI (`index.html`, `App.js`, `style.css`) |

## API

All endpoints except `/api/health` need an `X-Visitor-Id` header (8-64 chars, `[A-Za-z0-9_-]`).

- `POST /api/verify/text` `{ "text": "..." }`
- `POST /api/verify/url` `{ "url": "https://..." }`
- `POST /api/verify/image` / `/api/verify/video` multipart: `file`, optional `claim`
- `GET /api/history`, `GET|DELETE /api/verifications/:id`

Status codes: 400 empty/missing input, 413 file too large, 422 unsupported or unsafe input (private-network URL, wrong file type, corrupted media), 502 article could not be fetched, 200 otherwise.

## Known limits (also stated in the thesis)

- Accuracy has not been measured against a labelled dataset.
- URL safety checks hostnames textually; DNS is not resolved, so a public name pointing at a private address is not caught.
- De-duplication compares titles and snippets only; heavily reworded copies can count as independent.
- Media analysis gives context (metadata, hashes, OCR, flags). It does **not** detect deepfakes or prove authenticity.
- Live retrieval needs internet access to news.google.com, en.wikipedia.org, eonet.gsfc.nasa.gov and earthquake.usgs.gov.
