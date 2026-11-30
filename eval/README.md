# Evaluation toolkit

Measures how well the system classifies claims, against a baseline and two ablations, so the thesis can report real numbers.

## 1. Build the labelled set (this part must be done by you)

Copy `claims.template.csv` to `claims.csv` and fill in **50–100 claims** with columns `claim,label` (optional `id`, `notes`).

- Take real claims from fact-check sites (Snopes, PolitiFact, AFP, Reuters Fact Check) and from ordinary news.
- Aim for a mix: roughly 30% Supported, 20% Partially Supported, 30% Contradicted, 20% Insufficient Evidence.
- `label` is what public evidence shows, **not** what you hope the system says. Write the source link in `notes`.
- Have a second person label 20 of them independently and report the agreement (Cohen's kappa) in the thesis.
- Prefer claims from the last few weeks to months: the system searches live news.

## 2. Run

```
npm run eval            # same as: node eval/evaluate.js eval/claims.csv
node eval/evaluate.js eval/claims.csv --limit 5      # quick trial first
```

Needs a working LLM key in `.env` and internet access. About 6 seconds per new claim (GDELT rate limit), so 100 claims take roughly 10 minutes. Re-runs use `eval/.cache` and cost nothing; add `--refresh` to re-query. `--no-baseline` skips the LLM-only baseline.

## 3. Output (`eval/results/`)

- `report.md`: comparison table (accuracy with 95% CI, macro-F1, false-support rate, abstention rate), per-class precision/recall/F1, confusion matrix, list of errors.
- `results.csv`, `results.json`: per-claim predictions for every system.

## Systems compared

| Name | What changes |
|---|---|
| full | The complete pipeline |
| snippets_only | No full-article reading |
| no_dedupe | Syndicated copies counted as independent publishers |
| single_source | One publisher is enough (removes the 2-publisher rule) |
| baseline | LLM answers from memory, no retrieved evidence |

All systems see the same cached evidence, so the comparison is fair. If the LLM call fails, the run abstains (Insufficient Evidence) rather than guessing.
