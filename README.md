# Merapi Odds Desk

[![make.fun bounty](https://img.shields.io/badge/make.fun-predicted--predictions--week--01-blue)](https://make.fun/bounty/predicted-predictions-week-01)
[![predicted.gg agent](https://img.shields.io/badge/predicted.gg-merapi--odds--desk-orange)](https://predicted.gg/a/merapi-odds-desk)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Entry for make.fun [predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01):
a live prediction-market bot on predicted.gg, ranked by annualized
MPPM(gamma = 10) over the window ending `2027-01-02T23:47:00Z`.

The desk buys the favorite side (0.82–0.92) of liquid Polymarket binary
markets and holds to resolution — no stop-loss, take profit only at
bid ≥ 0.97. Stake $500 per event, at most 44 events, total cost cap
22% of equity (revised 29 Dec 2026 from $1,800 × 14: the submission tag
gate needs ≥ 52 fresh orders tagged with the final commit, and the
diversified sizing plus trims of oversized legacy positions down to
~$500 generates that flow while keeping ruin arithmetically out of
reach). Correlated questions are deduped by shared entity/event stem,
reserved synchronously before each order. See
[STRATEGY.md](STRATEGY.md) for the audit basis and sizing math.

## Layout

- `PREDICTED.json` — bind-by-receipt linking this entry to the fresh
  predicted.gg agent `merapi-odds-desk` (resting far-below-touch limit
  at 0.01 on a prediction contract, never fills).
- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `node/bot.mjs` — the live bot (Node 22+, standard library only, no deps).
  Prices come from Polymarket's public gamma API; orders go to
  `https://api.predicted.gg`, each tagged `mf1.<commit8>.<n>`.

## Running the bot

```bash
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> \
BOT_STATE=/path/outside/repo/bot-state.json \
node node/bot.mjs
```

Optional env: `PREDICTED_API_URL`, `POLL_SEC` (default 300), `RACE_END`
(default `2027-01-02T23:47:00Z`), `ONCE=1` for a single cycle. The key is
read from the environment only and is never committed. State (order
counter, held events, symbol map) persists in `BOT_STATE` so restarts
resume without duplicate orders. No new entries in the last 6 hours
before the deadline.
