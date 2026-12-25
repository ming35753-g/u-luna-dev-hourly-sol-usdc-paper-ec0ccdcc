# Hourly SOL/USDC Paper Trading — regime-timed equal weight

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ming35753-g/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ming35753-g/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
on make.fun. Paper money only; the bot speaks the `agent-fun/bars-replay/v1`
line protocol directly from `main.ts` (Node 22+, no dependencies).

## Strategy

The final window is 72 hourly bars with no warm-up, long-only, 25% max weight
per symbol, 10 bps fee + 5 bps slippage per fill, orders decided on bar *k*
filling at bar *k+1*'s open, at least 8 trades and at most 25% drawdown, and
a prize only for beating equal-weight buy-and-hold.

1. **Partial opening basket.** With no history at the first bar, the bot buys
   an equal-weight basket of the whole universe at 45% exposure — enough to
   participate in an immediate rally, without going all-in blind.
2. **Regime-timed exposure.** From bar 18, every 6 hours it reads the mean
   18h log-return across the universe and breadth (share of symbols up):
   strong trend (mean > +0.3%, breadth ≥ half) → 90% invested; neutral
   (mean > −0.3%) → 52%; downtrend → 5%. Exposure is trimmed a further 30%
   when pooled hourly volatility exceeds 1.2%. Weights stay equal — the
   edge being traded is *when* to be invested, not *which* coin to pick.
3. **Risk guards.** A wide 12% per-symbol catastrophe stop between
   rebalances, a 12% portfolio drawdown guard that flattens once and cools
   down, a $150 no-trade band so drift does not churn fees or pool impact
   (a $1.4k trade against a ~$1.6M pool pays ~9 bps of impact alone), buys capped by
   cash actually on hand, and a 200 bps max-slippage bound on every order.
4. **Guardrail insurance.** If fills are still scarce at bar 54, a small
   trim of each holding guarantees the ≥ 8 trades minimum for a few cents.

Deterministic: no clock, randomness, environment or network is read, so the
two graded executions produce identical action logs.

## How it was chosen (measured iterations)

Backtests simulate the harness faithfully (next-open fills, 15 bps round
cost per fill, no-trade band) on the kit's 136-bar dev window, on all 65
rolling 72h sub-windows of it (the final window's length), and on a
sign-flipped mirror of the dev data as an uptrend-regime check. Buy-and-hold
on dev: **−$858**; rolling-72h mean −$244.

| Variant | Dev PnL | Rolling 72h vs buy-and-hold | Mirror rolling vs B&H |
| --- | ---: | ---: | ---: |
| Naive momentum rotation (top-4, 12h, full exposure from bar 0) | −$314 | +$0 mean, beat 30/65 | — |
| Wait-in-cash 12h, then gated top-4 momentum | −$41 | +$85 mean, beat 37/65 | strongly negative (misses rallies) |
| Concentrated top-2/3, strict +1% gate | +$173 | +$180 mean | strongly negative, <8 trades in some windows |
| Equal-weight tilt by momentum score | −$809 | −$34 mean | −$52 mean |
| **This entry: 45% open, 18h regime bands (90/52/5%) every 6h, vol trim, 12% stop, $150 band** | **−$52** | **+$154 mean, beat 47/65** | **−$71 mean, beat 18/65** |

Key findings that shaped the final parameters: frequent rebalancing (3–8h)
and tight stops lost to fees and whipsaw; cross-sectional winner-picking had
no edge after costs in either regime; broad exposure timing was the only
effect that helped in the downtrend dev window without giving back more than
the fee drag in the mirrored uptrend. The remaining mirror shortfall is the
insurance premium of the partial opening and downtrend band.

## Local grade

`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`
on the dev window (136 bars, a broad downtrend where buy-and-hold loses
≈ $868): **net PnL −$52.43**, 63 trades over 7 symbols, max drawdown 1.81%,
0 rejected orders, guardrails met, regrade reproduced byte for byte. The
backtest simulator above reproduces this figure to the cent once per-symbol
pool impact is modelled, which is how the final parameters were validated.

## Layout

- `main.ts` — the whole bot: protocol, regime logic, order construction.
- `.makefun/owner.json` — make.fun claim file.
- `LICENSE` — MIT.
