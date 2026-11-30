// run_eval.js: send each claim to the running server, save the verdicts, and score them.
//
// Usage (Node 18+, server already running with an LLM key configured):
//   node run_eval.js                     -> runs the "eval" split
//   SPLIT=dev node run_eval.js           -> runs the "dev" split
//   SPLIT=all node run_eval.js           -> runs all 100 claims
//   SCORE_ONLY=1 node run_eval.js        -> just re-scores predictions.csv
//
// Settings (environment variables):
//   API_URL   endpoint that verifies a text claim   (default http://localhost:3000/api/verify)
//   FIELD     JSON field the claim text goes in     (default "claim")
//   DELAY_MS  pause between claims, in ms           (default 3000)

const fs = require("fs");

const API_URL = process.env.API_URL || "http://localhost:3000/api/verify/text";
const FIELD = process.env.FIELD || "text";
const SPLIT = process.env.SPLIT || "eval";
const DELAY_MS = Number(process.env.DELAY_MS || 3000);
const DATA = process.env.DATA || "claims_100.csv";
const OUT = process.env.OUT || "predictions.csv";

const LABELS = ["Supported", "Partially Supported", "Contradicted", "Insufficient Evidence"];

// ---------- CSV helpers ----------
function parseCSV(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter(r => r.length > 1);
  return body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}
const esc = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);

// ---------- verdict normalisation ----------
function normalise(v) {
  const s = String(v || "").toLowerCase().replace(/[_-]/g, " ").trim();
  if (s.startsWith("partial")) return "Partially Supported";
  if (s.startsWith("support")) return "Supported";
  if (s.startsWith("contradict") || s === "refuted" || s === "false") return "Contradicted";
  if (s.startsWith("insufficient") || s.includes("not enough")) return "Insufficient Evidence";
  return "";
}
function findVerdict(obj) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of ["verdict", "label", "result", "status"]) {
    if (typeof obj[k] === "string" && normalise(obj[k])) return normalise(obj[k]);
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") { const f = findVerdict(v); if (f) return f; }
  }
  return "";
}

// ---------- run ----------
async function run(claims) {
  const done = fs.existsSync(OUT) ? parseCSV(fs.readFileSync(OUT, "utf8")) : [];
  const have = new Set(done.filter(r => r.predicted).map(r => r.id));
  if (!fs.existsSync(OUT)) fs.writeFileSync(OUT, "id,label,truth,category,predicted,error\n");
  const todo = claims.filter(c => !have.has(c.id));
  console.log(`${claims.length} claims in split "${SPLIT}", ${todo.length} still to run (resumes if interrupted).`);
  for (const [n, c] of todo.entries()) {
    let predicted = "", error = "";
    try {
      const res = await fetch(API_URL, { method: "POST", headers: { "Content-Type": "application/json", "x-visitor-id": "6f1c2a9e-4b7d-4e2a-9c3f-0a1b2c3d4e5f" }, body: JSON.stringify({ [FIELD]: c.claim }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) error = `HTTP ${res.status}`;
      predicted = findVerdict(body);
      if (!predicted && !error) error = "no verdict field found in response";
    } catch (e) { error = e.message; }
    fs.appendFileSync(OUT, [c.id, c.label, c.truth, c.category, predicted, error].map(esc).join(",") + "\n");
    console.log(`[${n + 1}/${todo.length}] ${c.id} expected=${c.label} got=${predicted || "-"} ${error}`);
    await new Promise(r => setTimeout(r, DELAY_MS));
  }
}

// ---------- score ----------
function score(claims) {
  const ids = new Set(claims.map(c => c.id));
  const preds = parseCSV(fs.readFileSync(OUT, "utf8")).filter(r => ids.has(r.id) && r.predicted);
  const n = preds.length;
  if (!n) { console.log("No predictions to score yet."); return; }

  const cm = Object.fromEntries(LABELS.map(a => [a, Object.fromEntries(LABELS.map(b => [b, 0]))]));
  for (const r of preds) cm[r.label][r.predicted]++;
  const correct = preds.filter(r => r.label === r.predicted).length;

  const per = LABELS.map(L => {
    const tp = cm[L][L];
    const fp = LABELS.reduce((s, a) => s + (a !== L ? cm[a][L] : 0), 0);
    const fn = LABELS.reduce((s, b) => s + (b !== L ? cm[L][b] : 0), 0);
    const p = tp + fp ? tp / (tp + fp) : 0, r = tp + fn ? tp / (tp + fn) : 0;
    return { L, support: tp + fn, p, r, f1: p + r ? 2 * p * r / (p + r) : 0 };
  });
  const macroF1 = per.reduce((s, x) => s + x.f1, 0) / LABELS.length;

  // Wilson 95% interval for accuracy
  const z = 1.96, ph = correct / n, den = 1 + z * z / n;
  const mid = (ph + z * z / (2 * n)) / den, half = z * Math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n)) / den;

  const falseClaims = preds.filter(r => r.truth === "false");
  const falseSupport = falseClaims.filter(r => r.predicted === "Supported").length;
  const abst = preds.filter(r => r.predicted === "Insufficient Evidence").length;
  const pct = x => (100 * x).toFixed(1) + "%";

  const lines = [];
  lines.push(`Split: ${SPLIT}   Scored: ${n} of ${claims.length} claims`);
  lines.push(`Accuracy: ${correct}/${n} = ${pct(correct / n)}  (95% CI ${pct(mid - half)} to ${pct(mid + half)})`);
  lines.push(`Macro-F1: ${macroF1.toFixed(3)}`);
  lines.push(`False-support rate: ${falseSupport}/${falseClaims.length} false claims called Supported = ${falseClaims.length ? pct(falseSupport / falseClaims.length) : "n/a"}`);
  lines.push(`Abstention rate: ${abst}/${n} answered Insufficient Evidence = ${pct(abst / n)}`);
  lines.push("");
  lines.push("Per verdict:");
  lines.push("Verdict                 Count  Precision  Recall  F1");
  for (const x of per) lines.push(`${x.L.padEnd(22)} ${String(x.support).padStart(6)}  ${x.p.toFixed(2).padStart(9)}  ${x.r.toFixed(2).padStart(6)}  ${x.f1.toFixed(2)}`);
  lines.push("");
  lines.push("Confusion matrix (rows = expected, columns = predicted):");
  const short = { "Supported": "Sup", "Partially Supported": "Part", "Contradicted": "Con", "Insufficient Evidence": "Insuf" };
  lines.push("".padEnd(22) + LABELS.map(l => short[l].padStart(7)).join(""));
  for (const a of LABELS) lines.push(a.padEnd(22) + LABELS.map(b => String(cm[a][b]).padStart(7)).join(""));
  lines.push("");
  lines.push("Accuracy by category:");
  const cats = [...new Set(preds.map(r => r.category))];
  for (const c of cats) {
    const g = preds.filter(r => r.category === c), k = g.filter(r => r.label === r.predicted).length;
    lines.push(`  ${c.padEnd(22)} ${k}/${g.length} = ${pct(k / g.length)}`);
  }
  const report = lines.join("\n");
  console.log("\n" + report);
  fs.writeFileSync(`results_${SPLIT}.txt`, report + "\n");
  console.log(`\nSaved to results_${SPLIT}.txt`);
}

(async () => {
  const all = parseCSV(fs.readFileSync(DATA, "utf8"));
  const claims = SPLIT === "all" ? all : all.filter(r => r.split === SPLIT);
  if (!process.env.SCORE_ONLY) await run(claims);
  score(claims);
})();
