# btc-scalp-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/besan11/btc-scalp-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/besan11/btc-scalp-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Ratchet-grid BTC scalper for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty, $100 in USDC.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see `vendor/makefun-bars.ts`, a byte-identical copy of the kit SDK). It trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute bars, starting with 1,000 USDC of paper money.

## Strategy: one measurable edge

**Ratchet grid, 30 bp levels, $330 slices in 3 x $110 tranches, 3-level cap, 2-level anchor, fills-reconciled state.**

The dev window (1,440 one-minute bars, 2026-11-30 10:00 UTC to 2026-12-01 10:00 UTC) is a near random walk with a slow upward drift (+2.9% over 24h) and ~7.5 bp of noise per 1-minute bar. Every trend/momentum variant tested on it (EMA cross, momentum breakout, dip-buying, t-stat rider) lost money: a full-size round trip costs ~26-38 bp in fees, slippage and pool impact, which eats the tiny edges at 1-minute scale. Buy-and-hold made +$25.73 but only 1 trade, failing the race guardrail (>= 20 trades).

This bot instead buys a 30 bp dip and sells a 30 bp rip, in $330 levels split into 3 x $110 orders, holding at most 3 levels. When flat it also buys a 30 bp rip (breakout re-entry), so it keeps trading in a monotonic rise instead of selling out and stalling. A 2-level ($660) anchor stake is bought once the bot has seen 10 bars, so it rides the drift instead of waiting for a first dip that may never come. All state is reconciled from the harness every batch: the position comes from the account, and the grid anchor price advances only on CONFIRMED fills, never on orders merely sent.

## Measured results (official harness, grade-local, process driver)

| Window | Net PnL | Trades | Max DD |
| --- | --- | --- | --- |
| Dev, full 24h | **+$1.34** | 146 | 2.55% |
| 4h slices of dev | — | 31 / 41 / 0 / 26 / 26 / 22 | — |

An earlier Python backtest of the same design said +$18.00 / 168 trades, but it missed the 2 bp slippage and the grid is a threshold system, so a few bps of anchor difference reshuffles the whole trade sequence. The harness numbers above are the ones that count: the entry passes the dev gate (net PnL > 0), makes 0 rejected orders, and is deterministic (identical action-log hash on two grade runs).

Spacing sweep on the harness: 25 bp +$2.58, 30 bp +$1.34, 35 bp +$4.32, 40 bp −$0.32. 30 bp was kept because it clears the 20-trade guardrail in 5 of the 6 dev 4h windows, the most of any spacing. The bot holds at most $990 of BTC, never shorts, never uses leverage, and carries no position sizing that depends on the wall clock, the environment, or randomness — every decision is a pure function of the bars, the account, and the fills, so the two graded executions answer byte for byte alike.

## Honest limits

- In a sustained downtrend the grid averages down into falling prices (capped at 3 levels) and loses roughly what buy-and-hold loses on the same day. Downtrend brakes and tighter stops were tested and rejected: they cost more on the dev window than they saved on the falling day.
- The edge is the 30 bp grid step against ~15 bp round-trip cost at $110 order size; in a window where price barely moves 30 bp, trade count and profit both fall.
- One dev 4h window makes 0 trades (a cash deadlock: holding 2 levels with $301 cash, $29 short of a $330 level, while the price never reaches the sell line). A 60-bar re-anchor and partial-level buys were both tried to fix it and both rejected: each turned the dev PnL negative (−$11.06 and −$6.35), because in that window the price trends down and any extra trading there loses more than the guardrail is worth.
- Grade-local numbers are from the published dev window, not a guarantee for the unseen race window.

---

<sub>Entered on [make.fun](https://make.fun/?ref=jpgk45b3&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
