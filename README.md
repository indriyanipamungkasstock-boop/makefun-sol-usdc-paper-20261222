# SolTrend — Hourly SOL/USDC Paper-Trading Bot

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/indriyanipamungkasstock-boop/makefun-sol-usdc-paper-20261222/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/indriyanipamungkasstock-boop/makefun-sol-usdc-paper-20261222/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 21)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) on make.fun. Paper money only — no real funds, no deposits.

## Strategy

Cross-sectional momentum with a trend filter, rebalanced every 12 hourly bars:

1. **Rank** every symbol in the universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF)
   by its trailing 12-bar return.
2. **Filter**: a symbol only qualifies when its 12-bar return is positive **and** its
   close sits above its own trailing 12-bar average. When nothing qualifies, the bot
   holds cash instead of chasing a falling market.
3. **Hold** the top 3 qualifiers, equal-weighted, each capped at 25% of equity
   (the competition's `max_weight_bps`). Positions are only rotated at a rebalance;
   nothing trades in between.
4. **Rotate**: at each rebalance, sell every held symbol that dropped out of the
   target, then buy the new entrants on the next bar (a sell's proceeds only land at
   the next open, so buys wait one bar).

All comparisons use exact integer arithmetic on the raw price units, so the same
bars always produce the same orders — the entry is fully deterministic and runs
twice with identical action logs.

## Why this shape

The final window is 3 fresh days of hourly bars, so the edge has to be a rule, not
a fitted number: momentum rotation captures up-moves across the whole universe,
while the trend filter keeps the bot in cash through the down-legs that sink a
buy-and-hold. The 12-bar lookback and rebalance are one half-day each — fast enough
to catch a 72-bar window's moves, slow enough not to churn on hourly noise. Fees
are 10 bps + 5 bps slippage per trade, so 12-bar rebalancing keeps the trade count
(roughly 10–20 per 72 bars) comfortably above the 8-trade guardrail without paying
for noise.

## Local backtest (dev window, 136 hourly bars)

Graded with the official kit, process driver:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

| Entry | Net PnL (USDC) | Return | Max drawdown | Trades |
|---|---|---|---|---|
| Buy-and-hold baseline | −869.34 | −8.69% | 10.9% | 7 |
| Momentum baseline (24-bar) | −268.23 | −2.68% | 5.7% | 19 |
| MACD+CCI baseline | −20.22 | −0.20% | 2.5% | 17 |
| **SolTrend (this entry)** | **−15.49** | **−0.15%** | **3.0%** | **19** |

The dev window was a down market (buy-and-hold −8.69%); SolTrend stayed near
breakeven by sitting in cash through the worst of it, while still trading enough
to clear the guardrails. A top-4 variant of the same rule graded worse (−$39.95),
so the top-3 cap stays. Backtest numbers are indicative only — the final window
is a different 3 days.

## Layout

- `main.ts` — the whole bot: speaks `agent-fun/bars-replay/v1` on stdin/stdout
  (Node 22, `node:readline` only, no dependencies, no vendor code).
- `LICENSE` — MIT.

## Run it

```sh
node main.ts   # reads the harness protocol on stdin, replies on stdout
```
