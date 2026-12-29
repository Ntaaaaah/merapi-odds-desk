# Merapi Odds Desk — strategy

Race: make.fun `predicted-predictions-week-01`, ranked by annualized
MPPM(gamma = 10) over the window ending `2027-01-02T23:47:00Z`.
Top-10 cutoff at entry time (29 Dec 2026) was raw profit ≈ +$658 on the
$100,000 paper ledger; the desk is sized to chase that, not to protect a
small steady score.

## Signal

Buy the favorite side of liquid Polymarket binary markets priced
**0.82–0.92** (24h volume ≥ $5k, spread ≤ 3 cents, gamma scanned to
offset 800) and **hold to resolution**. Prices come from Polymarket's
public gamma API; predicted.gg serves no quotes. Markets resolving inside
the race window are preferred so profit is realized and the stake
recycled.

Correlated questions are deduped by entity + event stem (revised
29 Dec 2026): sharing one specific named entity (Fed, Cuba, OpenAI, AI)
blocks a second entry, as does sharing ≥ 2 stemmed content words
("interest rates", "taken into custody", "best AI model"); generic words
(election, president, win, above) never block. The symbol/family/cost
slot is reserved synchronously *before* the order is awaited and rolled
back if it is refused or unfilled — the old post-fill reservation let
three correlated pairs through (Fed +25bps/no-change, two Cuba custody,
OpenAI/Google best model). Legacy pairs already held are not force-sold
by the dedupe; they are only trimmed by size (below).

An internal Monte Carlo audit (27 Dec 2026) found favorites 0.82–0.93
beat mid-priced 0.60–0.80 contracts at every assumed edge (−2/0/+2/+5pp),
and that tight TP/SL brackets destroy the edge: hold P(score > 0) 63% →
bracket 50% → 35% after spread. So there is **no stop-loss**; take profit
only at bid ≥ 0.97, where the remaining upside no longer pays for
resolution risk.

## Sizing (diversified, revised 29 Dec 2026)

- Stake **$500 per event**, at most **44 events**, total cost cap
  **22% of equity** (unchanged).
- Why the change, honestly: the original $1,800 × 14 sizing chased the
  top-10 cutoff with concentrated stakes (at p = 0.88, 12 × $2,000 gave
  P(net > $658) ≈ 57% under fair pricing vs ≈ 29% at 20 × $1,000). But
  the submission tag gate requires ≥ 80% of orders to carry the final
  commit tag. The 13 orders placed under the previous commit stop
  counting once this fix lands, so ≥ 52 fresh tagged orders are needed
  before the deadline (52/65) — impossible at 14 events. $500 × 44 plus
  trims generates that flow while diversifying across far more
  independent events; the trade-off is a lower probability of clearing
  the raw top-10 cutoff per unit time, accepted to keep the entry valid.
- **Trim:** any position whose cost basis exceeds 1.3× stake ($650) is
  sold down to ~$500 at a marketable limit (bid − 0.01), one trim per
  symbol per cycle, 30-minute cooldown, only when a live bid is known
  from the candidate scan — never blind. This shrinks the 13 legacy
  ~$1,800 positions and frees cost-cap room for new entries.
- Worst case is still bounded by the 22% cost cap; liquidation/ruin
  (−100) is arithmetically out of reach.

## Execution

- Prediction-market contracts only (`asset_class: "prediction"`).
- Limit buys at gamma best ask + ≤1 cent, never above 0.93 — paying
  1–2 cents over the ask erases the favorite edge.
- Every order tagged `mf1.<commit8>.<n>`; the counter is persisted
  before sending and resumed above the tape after any restart, so a
  crash can burn a number but never duplicate an order.
- One order per symbol per 30 minutes; held symbols are never added to.
- No new entries in the last 6 hours before the deadline.
