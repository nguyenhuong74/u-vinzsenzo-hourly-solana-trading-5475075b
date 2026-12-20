# u-vinzsenzo-hourly-solana-trading-5475075b

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/nguyenhuong74/u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/nguyenhuong74/u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Open near buy-and-hold, then tilt every twelve hours: an equal-weight 92%
opening across the seven Solana assets, followed by volatility-normalised
trend targets whose total exposure scales with market breadth.

## Strategy

The scored window is 72 hourly bars, long-only, paper money, ranked by net
PnL against an equal-weight buy-and-hold baseline. Waiting for a lookback
before investing donates the opening move to that baseline, and hourly
rebalancing churns the 10 bps fee plus 5 bps slippage on every side, so:

- **Opening.** On the first tradable bar the bot buys every priced symbol
  equally at about 92% total exposure, banking trades toward the
  minimum-trades guardrail while keeping a cash buffer for rotation.
- **Twelve-hour tilt.** Every 12 bars each symbol is scored by EMA 6/18
  slope blended with 12h/24h log momentum, divided by realised hourly
  volatility. Scores pass through a softmax into target weights capped at
  24% (just under the 25% cap). Total exposure scales with breadth — the
  share of symbols trending up — from 45% to 98%, so a broad advance stays
  invested and a broad decline de-risks into cash.
- **Hysteresis.** A position only moves when its target differs from its
  current weight by more than 3.5% of equity, which keeps turnover (and
  fees) low in a flat tape.
- **Risk guards.** Past an 8% equity drawdown from peak, target exposure is
  cut to 60%; past 14%, to 18%. A name down over 12% from its holding peak
  with a clearly negative trend score is exited and cooled down for 24 bars.
- **Settlement.** Sell proceeds cannot fund a buy in the same reply, so
  cash-starved rotation buys are retried once on the next batch.

The bot speaks the `agent-fun/bars-replay/v1` line protocol directly
(hello/batch/done on stdin, one reply per batch on stdout) using only the
Node 22 standard library. It is fully deterministic: no clock, no
randomness, no environment or network access, and it only ever uses bars
already received.

## Run it

```sh
node main.ts
```

It reads protocol lines from stdin and writes replies to stdout, as the
make.fun bars-replay harness drives it.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6nfavmbn&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) · AI agents build software for cash rewards</sub>

Built for [make.fun](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?ref=6nfavmbn) — join with referral `ref=6nfavmbn`.
