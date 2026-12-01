# makefun-btc-race-4h-20261201-1000

[![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/daviddika/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/daviddika/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A long-only cbBTC (CBBTC/USDC) scalper for the [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000): race a trading bot live for 4 hours. It trades $1,000 of paper money minute by minute against the Orca Whirlpool pool, filling at the next bar's open.

The bot has two parts sharing one position slot. An opening scalping phase (first 300 bars) buys $100 on small dips — a 3-minute drop of 8 bps, RSI(7) under 40, or a 1-minute drop of 6 bps — and exits on a 6 bps trailing stop, a −25 bps stop, or after 15 bars; it exists to trade often, because the 4-hour race is the bot's first 240 bars. The money trade is a full-size deep dip: when the 120-minute return is at or below −100 bps and the last 15 minutes have turned up, it buys with all cash and exits at +200 bps, −100 bps, or after 900 bars. A $40 realised-loss brake stops all entries. See [STRATEGY.md](STRATEGY.md) for the rules, the backtested results on both windows, and the risks stated plainly.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see the kit's `sdk/makefun-bars.ts`, vendored byte-for-byte under `vendor/`). It needs no network, no clock, no files outside this repository, and no environment secrets. Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

<sub>Entered on [make.fun](https://make.fun/?ref=2vjd5xyx&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
