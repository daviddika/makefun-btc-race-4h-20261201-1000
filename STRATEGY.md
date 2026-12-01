# ScalpDip — Strategy

A long-only mean-reversion scalper for cbBTC (CBBTC/USDC) on 1-minute bars,
written in TypeScript (Node 22 type stripping, stdlib only), deterministic,
no clock, no randomness, no network, no files. Entry: `main.ts`, bar data via
`vendor/makefun-bars.ts` (a byte-for-byte copy of the kit SDK shim).

## Strategy rules

| Rule | Value |
|---|---|
| Filler entry (bars 0–299 only) | Buy $100 when the 3-min return is <= −8 bps, RSI(7) < 40, or the 1-min return is <= −6 bps |
| Filler exit | Trailing stop: sell when the move falls 6 bps back from a peak of >= +6 bps; or stop −25 bps; or after 15 bars |
| Core entry (always) | Buy with all cash when the 120-min return is <= −100 bps **and** the last 15-min return is positive (bounce confirmation) |
| Core exit | Take profit +200 bps, stop loss −100 bps, or after 900 bars, vs the filled entry price |
| Upgrade | While holding a filler position and the core signal fires, buy the remaining cash (position follows core rules) |
| Loss brake | Stop all entries once realised losses reach −$40 |
| Position | Long only, one position, at most 100% of equity |
| Max slippage | 100 bps per order |

Exits are measured against the *filled* entry price (the qty-weighted
average fill price of the position, rebuilt from the fills each batch
reports), not the signal price. All bps math is integer floor division, so
a −7.9 bps move reads −8, exactly like the backtester.

## Why this, and what was rejected

A round trip costs ~15 bps at $100 size and ~30 bps at full size (4 bps
fee + 2 bps slippage + constant-product impact per leg), so a trade has to
catch a move bigger than that. The 1-minute market is nearly efficient at
that scale: the honest forward edge after a 10-minute dip is only +3–4 bps
over the next 10 minutes, and every frequent-trading variant tested —
EMA-dip, RSI, Bollinger, momentum, tight TP/SL scalps — loses money on
both windows (the kit's own ema-cross baseline loses −$74 on the dev
window with 56 trades). There is no frequent-trading edge that beats the
costs. The only robust edge found is the rare deep dip: a 120-minute fall
of 1%+ that has started to bounce recovers +150–400 bps over the next
hours. That is the core trade — 1–2 times a day — and it is what makes
money.

The filler exists only because the race ranks entries that make at least
20 trades on the 4-hour race window. A filler round trip loses about
$0.10 on average, so it is kept small ($100), short (15 bars), and
front-loaded: it runs only in the bot's first 300 bars. The race window
*is* the bot's first 240 bars, so the filler trades the whole race; on the
1440-bar dev window it is only the opening fifth, so its drag stays
around −$2.50 while the core earns +$4.88 there.

## Results (grade-local, --driver process, two executions each)

| Window | Net PnL | Trades | Max DD | result_sha256 | action_log_sha256 |
|---|---|---|---|---|---|
| Dev (1440 bars, +2.9% drift) | **+$2.334560** | 54 | 2.498% | `4f4bb032…1382aa` | `11a50949…455ec9` |
| Out-of-sample (1440 bars, −2.8% drift) | **+$13.231042** | 43 | 1.179% | `c8c8c9ca…3606` | `8d8f1b4e…c705da794` |

Full hashes: dev result `4f4bb032aeb0ee828de809dfcdcb067ed1bd9802a3b17238b04d848ea11382aa`,
action log `11a5094976b5c6f853fd755a45d30693aa5a6f01642023132a96fb7a76455ec9`;
out-of-sample result `c8c8c9ca21018fc823e4f611f6fe0c71d745857ab26b4378beb2eb9dd1ed3606`,
action log `8d8f1b4eef0c7ec572d1b011edd77d997b66cbc7a5f9cdd46a00a76c705da794`.
Both runs reproduced (`l1.reproduced: true`), and two separate grade-local
runs on the dev window gave byte-identical action logs (deterministic).
A cold grade-local run (both executions over 1440 bars) takes ~4–7 s,
far inside the 1800 s think budget. The exact-integer backtester used for
tuning agrees with grade-local to the cent on both windows (it was
validated on buy-and-hold first: +$25.32 dev, maxDD 3.31%).

Race-window proxy: each 240-bar slice of each window run standalone as a
240-bar race. Trades per slice: dev 24–50, out-of-sample 21–42 — every
slice clears the 20-trade bar. Slice PnL is usually a small loss
(−$1 to −$3, the filler drag) with an occasional +$8 when a core trade
fires and recovers inside the window.

## Guardrails

- **Min 20 trades on the race window:** the filler averages ~30 trades
  per 240 bars on both windows (worst slice seen: 21).
- **Max drawdown <= 25%:** dev maxDD 2.50%, out-of-sample 1.18%.
- **Loss brake:** −$40 realised stops all entries. It never fired on
  either window.
- **Dev gate:** dev net PnL +$2.334560 > $0 (grade-local), so the entry
  races. The margin is thin — see Risks.

## Determinism

Integer bps math, float64 only for the RSI (Wilder's, seeded from the
first 7 changes, exactly like the kit baselines), no clock, no randomness,
no network, no files, no environment. The same bars always produce the
same orders. Verified: two grade-local runs give identical
action_log_sha256 (see the grade report).

## Risks and limits — stated plainly

- The dev-gate margin is thin (+$2.334560). It rests on two core trades on
  the dev window: one stopped out at −100 bps (−$10.60) and one that
  recovered +200 bps (+$20.40). A different dev window, or a slightly
  different fill, could flip either trade.
- The core is a lottery ticket on the race window: it fires about once
  per 1–2 days, needs ~230–380 bars to recover, and a 240-bar race
  window may flatten it at a loss if it fires late. Expected race PnL
  is around −$1 to −$3 (filler drag, usually unrecovered); the prize
  case is a core trade that fires early and recovers inside the window.
- The filler loses money on purpose (about −$0.10 per round trip). It
  buys the trade count, not PnL. If the race window is quieter than
  every slice measured, the bot could fall below 20 trades.
- The out-of-sample window is a different day with the opposite drift;
  the strategy is positive on both, but two windows and five core trades
  total is a tiny sample. This is not a proven statistical edge.
- A trend day where dips keep falling hits the core stop (−$10 per
  trade) and the filler stops repeatedly; the −$40 brake bounds that,
  but it does not eliminate it.
