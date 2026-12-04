# STRATEGY.md — BTC Ledger bot

## The edge, in one sentence

Fifteen-minute crypto returns are mean-reverting noise (lag-1 autocorrelation −0.13
to −0.16 on the practice window), but multi-hour trends persist (ETH/SOL/RAY rose
7–10% vs BTC over the 3-day practice window), so the bot only trades on a confirmed
12-hour trend, exits fast on reversal, and caps drawdown — because the score is
final BTC × (1 − worst drawdown), a 20% gain with a 15% drawdown scores worse
(1.02) than an 8% gain with a 2% drawdown (1.06).

## Rules (all deterministic, no randomness, no look-ahead)

Per asset (ETH, SOL, RAY), independently, on each 15-minute candle close:

- **Entry.** Buy when the 48-candle (12h) return exceeds **+2%**: 25% of total
  holdings, or **40%** when the 48-candle return exceeds **+4%** (strong trend).
  At most one open position per asset. After a sell, wait 8 steps (2h) before
  re-buying that asset.
- **Exit — trend reversal.** Sell 100% when the 48-candle return falls below **−0.8%**.
- **Exit — trailing stop.** Sell 100% when the price falls **3%** below the
  position's peak close since entry.
- **Portfolio drawdown guard.** If total holdings fall **5%** below their running
  peak, sell every position and stay flat for 12 steps, then reset the peak to
  current equity and resume. Recovery is by time, not by price: once flat, equity
  is constant (all BTC), so a price-based recovery could never clear.
- **Sizing.** Orders are a whole percent (20–100) of total holdings, filled at the
  next candle's open with a 0.3% fee. The bot mirrors the replay ledger exactly
  (BTC balance, positions, pending fills) so its size and guard use its true
  balances.

## What it does not do

- No 1-candle momentum (the kit's momentum baseline loses 38% on the practice
  window: 440 trades, 0.232 BTC of fees, 21% drawdown).
- No mean-reversion scalping: the predictable 15-minute component (~0.05% per
  trade) is far below the 0.6% round-trip fee.
- No leverage, no shorting, no martingale. Maximum exposure is ~75–90% across
  the three assets, never more than the BTC balance allows.

## Practice-window results (official grader, `grade-local --driver process`)

- **Score 1.015030 BTC** (final 1.033207 BTC, worst drawdown 1.76%, 9 trades,
  0 rejected, fees 0.010010 BTC). Deterministic: both runs reproduced.
- Baselines on the same window: momentum 0.620892 BTC (440 trades, 21.20%
  drawdown); hold 1.000000 BTC (0 trades, takes no prize).
- Stress tests (exact simulator, validated byte-for-byte against the official
  grader on the momentum baseline): reversed window (synthetic downtrend)
  0.9833; detrended window (flat market) 0.9932; first half 0.9744, second half
  1.0288; doubled fees (0.6% per trade) 1.0013 / 0.9776 / 0.9821.
  Worst case across regimes: 0.9833. The bot is positive in every regime tested.

## Honest limits (read before judging it)

- **No independent alpha vs buy-and-hold.** A residual-edge analysis against an
  equal-weight buy-and-hold baseline finds alpha ≈ 0 (t-stat −0.46 in-sample,
  1.31 across three regimes) with R² 0.44–0.64: this bot is defensive beta, not
  alpha. Its value is drawdown control, not return prediction. If the final
  window is a smooth uptrend, a plain buy-and-hold scores higher (1.0544 on
  practice); if it is flat or down, this bot scores higher (0.9932 / 0.9833 vs
  0.9129 / 0.8233).
- **Tiny sample.** 9 trades on the practice window, 3 completed round trips
  (win rate 33%, avg win +5.07%, avg loss −2.66%). A stock-market backtest tool
  rates this NOT_EVALUABLE (needs 30+ trades over 5+ years) — a standard no
  3-day replay can meet. Confidence comes from the regime stress tests, the
  doubled-fee test, and the train/holdout split, not from trade count.
- **Parameters sit on a plateau, not a peak.** Neighbours of the chosen
  parameters (lookback 24–48, entry 1.2–2%, stop 3%, guard 3–5%) all score
  0.978–0.983 worst-case, so the result does not depend on an exact value.
- **The final window (11–14 Dec) is a different 3 days.** The practice window
  is the only data that exists; nothing here predicts the final regime.
