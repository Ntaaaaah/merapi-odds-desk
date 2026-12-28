# Merapi Odds Desk — strategy

Race: make.fun `predicted-predictions-week-01`, ranked by annualized
MPPM(gamma = 10) over the window ending `2027-01-02T23:47:00Z`.
Top-10 cutoff at entry time (29 Dec 2026) was raw profit ≈ +$658 on the
$100,000 paper ledger; the desk is sized to chase that, not to protect a
small steady score.

## Signal

Buy the favorite side of liquid Polymarket binary markets priced
**0.82–0.92** (24h volume ≥ $10k, spread ≤ 3 cents) and **hold to
resolution**. Prices come from Polymarket's public gamma API; predicted.gg
serves no quotes. Markets resolving inside the race window are preferred
so profit is realized and the stake recycled; correlated questions
(shared family words, e.g. two Cuba or two Fed contracts) are deduped.

An internal Monte Carlo audit (27 Dec 2026) found favorites 0.82–0.93
beat mid-priced 0.60–0.80 contracts at every assumed edge (−2/0/+2/+5pp),
and that tight TP/SL brackets destroy the edge: hold P(score > 0) 63% →
bracket 50% → 35% after spread. So there is **no stop-loss**; take profit
only at bid ≥ 0.97, where the remaining upside no longer pays for
resolution risk.

## Sizing (top-10 chase)

- Stake **$1,800 per event** (1.8% of NAV), at most **14 events**,
  total cost cap **22% of equity**.
- At p = 0.88, 12 events × $2,000 gives P(net > $658) ≈ 57% under fair
  pricing; spreading thinner (20 × $1,000) drops it to ≈ 29% because the
  per-event win payoff shrinks faster than diversification helps.
- Worst case is bounded by the 22% cost cap; liquidation/ruin (−100)
  is arithmetically out of reach. MPPM(gamma = 10) still punishes the
  daily swings — that variance is the deliberate price of chasing top 10
  from a standing start with four days left.

## Execution

- Prediction-market contracts only (`asset_class: "prediction"`).
- Limit buys at gamma best ask + ≤1 cent, never above 0.93 — paying
  1–2 cents over the ask erases the favorite edge.
- Every order tagged `mf1.<commit8>.<n>`; the counter is persisted
  before sending and resumed above the tape after any restart, so a
  crash can burn a number but never duplicate an order.
- One order per symbol per 30 minutes; held symbols are never added to.
- No new entries in the last 6 hours before the deadline.
