// ScalpDip — a long-only cbBTC (CBBTC/USDC) scalper for the make.fun
// "BTC scalp race on 1-minute bars" competition (agent-fun/bars-replay/v1).
//
// Two parts share one position slot (max one open position):
//
//   Filler — the opening scalping phase (first 300 bars): buys $100 on a
//     small dip (3-min return <= -8 bps, RSI(7) < 40, or a 1-min drop of
//     6 bps) and exits on a short trailing stop (6 bps back from a 6 bps
//     peak), a -25 bps stop, or after 15 bars. It exists to trade often:
//     the race window is the bot's first 240 bars, so this phase is the
//     whole race, while on the 1440-bar dev window it is only the opening
//     fifth and its drag stays small.
//   Core — the money trade, all cash: buys when the 120-minute return is
//     <= -100 bps and the last 15 minutes have turned positive (the dip
//     has started to bounce), exits at +200 bps, -100 bps, or after 900
//     bars. A deep dip that has turned is the one move on these windows
//     big enough to clear the ~30 bps round-trip cost with margin.
//     While a filler position is held and the core signal fires, the bot
//     adds the remaining cash (the position upgrades to core rules).
//
// Guardrails: a -$40 realised-loss brake stops all entries; every order
// caps slippage at 100 bps. Deterministic: integer bps math throughout
// (floor division, so a -7.9 bps move reads -8, exactly like the
// backtester), float64 only for the RSI, no clock, no randomness, no
// network, no files, no environment.

import { runBars, type Bar, type BarsState, type Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

// --- filler (opening scalping phase) ---------------------------------------
const FILLER_BARS = 300; // entries only while state.seq < this
const FILLER_NOTIONAL = 100_000_000n; // $100, the minimum notional
const FILLER_DIP_3M = -8n; // 3-min return at or below this (bps)
const FILLER_DIP_1M = -6n; // 1-min return at or below this (bps)
const FILLER_RSI_BELOW = 40; // RSI(7) below this
const FILLER_TRAIL_ACT = 6n; // trailing stop arms once the move reaches this (bps)
const FILLER_TRAIL = 6n; // exit this far (bps) back from the peak move
const FILLER_SL = -25n; // stop loss (bps vs the filled entry price)
const FILLER_HOLD = 15; // max bars held
const FILLER_COOLDOWN = 0; // bars after an exit before the next filler entry

// --- core (deep-dip, full size) --------------------------------------------
const CORE_LOOKBACK = 120; // dip measured over this many bars
const CORE_DIP = -100n; // 120-min return at or below this (bps)
const CORE_BOUNCE = 15; // the last this many bars must be up (bounce)
const CORE_TP = 200n; // take profit (bps vs the filled entry price)
const CORE_SL = -100n; // stop loss (bps)
const CORE_HOLD = 900; // max bars held
const CORE_COOLDOWN = 15; // bars after an exit before the next core entry

// --- safety ------------------------------------------------------------------
const BRAKE_REALISED = -40_000_000n; // -$40 realised: stop all entries

/** Floor division (BigInt `/` truncates toward zero; a -7.9 bps move must read -8). */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  if (r !== 0n && (a < 0n) !== (b < 0n)) return q - 1n;
  return q;
}

/** The return of `now` over `then`, in bps, floored. */
function retBps(now: bigint, then: bigint): bigint {
  return divFloor((now - then) * 10000n, then);
}

// --- per-run state -----------------------------------------------------------
const closes: bigint[] = []; // closes, oldest first, as integers
let rsiGain: number | null = null; // Wilder's average gain (RSI(7))
let rsiLoss: number | null = null; // Wilder's average loss
const rsiFirst: number[] = []; // the first 7 changes, while the averages seed
let rsiLast: number | null = null;
let rsiValue: number | null = null;

type Mode = 'flat' | 'filler' | 'core';
let mode: Mode = 'flat';
let avgEntry: bigint | null = null; // qty-weighted average fill price of the position
let entrySeq = -1; // batch seq whose fills first opened this position
let peakMove = 0n; // best move (bps vs avgEntry) since the position opened
let lastExitSeq = -1000000; // batch seq a sell was last decided on
let heldQty = 0n; // asset qty held, as the fills report it
let costBasis = 0n; // quote units spent on the position (fees included)
let realised = 0n; // realised PnL in quote units (fees included)

function pushBar(bar: Bar): void {
  closes.push(BigInt(bar.c));
  const c = Number(bar.c);
  if (rsiLast !== null) {
    const change = c - rsiLast;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (rsiGain === null || rsiLoss === null) {
      rsiFirst.push(change);
      if (rsiFirst.length === 7) {
        rsiGain = rsiFirst.reduce((a, x) => a + (x > 0 ? x : 0), 0) / 7;
        rsiLoss = rsiFirst.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / 7;
        rsiValue = rsiGain + rsiLoss === 0 ? 50 : (100 * rsiGain) / (rsiGain + rsiLoss);
      }
    } else {
      rsiGain = (rsiGain * 6 + up) / 7;
      rsiLoss = (rsiLoss * 6 + down) / 7;
      rsiValue = rsiGain + rsiLoss === 0 ? 50 : (100 * rsiGain) / (rsiGain + rsiLoss);
    }
  }
  rsiLast = c;
}

/** Fold this batch's fills into the position books (fills arrive before the bar's decide). */
function applyFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    const qty = BigInt(f.qty);
    if (f.side === 'buy') {
      const price = BigInt(f.price);
      if (heldQty === 0n) {
        avgEntry = price;
        entrySeq = state.seq;
      } else if (avgEntry !== null) {
        avgEntry = (avgEntry * heldQty + price * qty) / (heldQty + qty);
      }
      heldQty += qty;
      costBasis += BigInt(f.notional_quote_units);
    } else {
      // A sell: the engine prorates cost as cost * (qty - sold) / qty.
      const proceeds = BigInt(f.notional_quote_units);
      const costAfter = heldQty > 0n ? (costBasis * (heldQty - qty)) / heldQty : 0n;
      realised += proceeds - (costBasis - costAfter);
      costBasis = costAfter;
      heldQty -= qty;
      if (heldQty === 0n) {
        mode = 'flat';
        avgEntry = null;
        entrySeq = -1;
        peakMove = 0n;
      }
    }
  }
  // If the books say a position is held but no buy fill ever set an entry
  // price (a fill the shim could not report), rebuild it from cost / qty.
  if (heldQty > 0n && avgEntry === null) {
    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      costBasis = held.cost;
      avgEntry = (held.cost * 10n ** 13n) / (held.qty * 10n ** 6n);
      if (entrySeq < 0) entrySeq = state.seq;
    }
  }
}

/** Whether the last close dipped on the filler's fast signals. */
function fillerSignal(): boolean {
  const n = closes.length;
  const c = closes[n - 1]!;
  if (n >= 4 && retBps(c, closes[n - 4]!) <= FILLER_DIP_3M) return true;
  if (n >= 2 && retBps(c, closes[n - 2]!) <= FILLER_DIP_1M) return true;
  if (rsiValue !== null && rsiValue < FILLER_RSI_BELOW) return true;
  return false;
}

/** Whether the last close is a deep dip that has started to bounce. */
function coreSignal(): boolean {
  const n = closes.length;
  if (n <= CORE_LOOKBACK) return false;
  const c = closes[n - 1]!;
  if (retBps(c, closes[n - 1 - CORE_LOOKBACK]!) > CORE_DIP) return false;
  if (c <= closes[n - 1 - CORE_BOUNCE]!) return false; // the last 15 minutes must be up
  return true;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) if (bar.symbol === SYMBOL) pushBar(bar);
    applyFills(state, batch);
    if (state.warmingUp) return [];
    const fresh = batch.bars.some((b) => b.symbol === SYMBOL);
    const held = state.positions.get(SYMBOL);
    const close = state.close(SYMBOL);
    if (close === null) return [];

    if (held !== undefined && held.qty > 0n) {
      // Holding: exit on the mode's rules, or upgrade a filler to the core.
      if (avgEntry === null) return []; // no entry price yet: wait for the fill report
      const move = retBps(close, avgEntry);
      if (move > peakMove) peakMove = move;
      if (mode === 'core') {
        if (move >= CORE_TP || move <= CORE_SL || state.seq - entrySeq >= CORE_HOLD) {
          lastExitSeq = state.seq;
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      } else {
        if (
          (peakMove >= FILLER_TRAIL_ACT && move <= peakMove - FILLER_TRAIL) ||
          move <= FILLER_SL ||
          state.seq - entrySeq >= FILLER_HOLD
        ) {
          lastExitSeq = state.seq;
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        if (fresh && coreSignal() && state.cash >= FILLER_NOTIONAL) {
          mode = 'core';
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    // Flat: enter.
    if (!fresh) return [];
    if (realised <= BRAKE_REALISED) return [];
    if (coreSignal() && state.seq - lastExitSeq >= CORE_COOLDOWN && state.cash >= FILLER_NOTIONAL) {
      mode = 'core';
      peakMove = 0n;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (state.seq < FILLER_BARS && state.seq - lastExitSeq >= FILLER_COOLDOWN && fillerSignal() && state.cash >= FILLER_NOTIONAL) {
      mode = 'filler';
      peakMove = 0n;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: FILLER_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
