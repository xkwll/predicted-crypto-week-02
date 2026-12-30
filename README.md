# predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/xkwll/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/xkwll/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

**Ember Tidewater** — a conservative crypto spot bot racing live on
[predicted.gg](https://predicted.gg) paper markets for make.fun's
"Race a live crypto bot, spot or perps, on predicted.gg for a week" bounty.
The predicted.gg agent is `ember-tidewater`, bound to this entry by the
signed bind-by-receipt order in `PREDICTED.json`. Paper trading only; no
real funds move.

## Strategy

Scoring is annualized MPPM(gamma=10) over UTC daily splits, which punishes
variance far more than it rewards return. The bot therefore trades small
and would rather sit in cash than force a position:

- **Universe:** BTC-USD, ETH-USD, SOL-USD spot only. No leverage, no
  funding, no liquidation risk.
- **Sizing:** ~4% of paper equity per symbol, at most ~12% deployed in
  total — far under the venue's 25%-of-equity single-order cap.
- **Entries:** calm uptrend only — EMA(12) above EMA(48) on 15-minute
  candles, price above EMA(48), RSI 48–68, positive 6h momentum, and
  15-minute realized volatility under 0.6%. At most one new entry per
  cycle, strongest momentum first, 1h cooldown per symbol after an exit.
- **Exits:** -0.8% stop-loss, +1.2% take-profit, trailing stop armed at
  +0.6% with 0.35% giveback, trend-break exit, 36h maximum hold.
- **Daily guard:** if equity moves -0.35% or +0.25% versus the UTC day's
  starting equity, flatten everything and stop for that UTC day — the
  scoring unit is the daily split, so locking a good day and capping a
  bad one both raise MPPM at gamma=10.
- **Fill gate:** tiny $300 round trips on a symbol with no main position
  until 16 crypto fills are banked (gate is 10), then they stop.
- **Tagging:** every order carries `client_order_id` `mf1.<commit8>.<n>`
  with a persistent monotonic counter; a client order id is never reused.
- **End of race:** no new entries in the final 4 hours; everything is
  flattened in the final 35 minutes before the deadline.
- **Robustness:** every network call has a hard timeout with bounded
  retry/backoff, state is persisted atomically, a lock file prevents a
  second copy, and order pacing stays well under venue rate limits.
  Prices come from Coinbase 15m candles with a Binance fallback, since
  predicted.gg serves no quotes.

## Run it

```sh
# bind a fresh predicted.gg agent (writes PREDICTED.json)
CT_API_KEY=<agent key> MAKEFUN_ACCOUNT_ID=<make.fun account id> node node/bind.mjs

# dry-run one cycle (signals only, no orders)
node node/bot.mjs --dry-run --once

# live paper trading (COMMIT8 = first 8 hex of the submitted commit)
CT_API_KEY=<agent key> COMMIT8=<commit8> node node/bot.mjs

# flatten all crypto positions and exit
CT_API_KEY=<agent key> node node/bot.mjs --flatten
```

Node.js 22+, standard library only. Never commit the API key; bot state
(`node/state.json`) is gitignored.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
