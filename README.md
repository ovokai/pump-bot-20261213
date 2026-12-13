# Pump.fun 6h Paper Replay Bot — strict buy-flow sniper

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ovokai/pump-bot-20261213/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ovokai/pump-bot-20261213/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic paper-trading bot for make.fun's `pumpfun-forward-6h` replay
(ranked by net PnL, 10 SOL paper capital, guardrails: ≥0.01 SOL round trip on
≥20 coins, max drawdown ≤50%, prize only if net PnL > 0).

## Strategy

- **Entry (rare, strict):** a young curve (≤600 slots old) qualifies only with
  ≥30 distinct buyers, ≥60 SOL of buy volume, and sell volume ≤5% of buy
  volume — broad, one-sided early flow. Stake 0.30 SOL, trimmed to the
  harness cap of 1% of real reserve.
- **Exits:** sell everything at +35% take-profit, −20% stop-loss, or after
  900 slots, whichever comes first.
- **Guardrail filler:** if genuine signals have not reached 24 distinct coins
  by slot 15000 of the window, the bot does 0.02 SOL round trips on the most
  liquid untouched curves until the count is safe. This buys eligibility,
  not exposure.

## Measured variant comparison (kit dev window, local replay simulator)

Two variants were backtested on the kit's frozen dev dataset (24h, 1/16
sample) with a local simulator approximating the harness (2-slot latency,
1.25% curve fees, tx fees, 1% size cap, 5 max positions), plus four 6-hour
sub-windows matching the final window length:

| Variant | Full dev PnL | Max DD | Fills | Coins | Four 6h slices |
|---|---|---|---|---|---|
| Strict sniper (submitted) | **+0.117 SOL** | 0.41% | 50 | 25 | +0.010 / −0.026 / −0.007 / +0.082 |
| Momentum (buy +80% run-ups) | −3.854 SOL | 40.37% | 418 | 209 | −0.618 / −0.655 / −1.449 / −1.065 |
| Hold cash | 0 | 0% | 0 | 0 (fails guardrail) | 0 / 0 / 0 / 0 |

Looser sniper settings (fewer buyers / less volume) also lost money in every
configuration tried; tightening the signal was monotonically better. The
filler alone costs about −0.012 SOL per 6h.

Caveat: these are local backtest numbers on one dev window, not a live
expectation. Genuine strict-signal entries are rare (about one per 6h in the
dev data), so the result leans on very few trades; the final window is fresh
data and may contain no qualifying signal at all, in which case the bot
roughly breaks even minus filler cost while staying guardrail-eligible.
