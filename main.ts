// Ratchet-grid BTC scalper for make.fun btc-race-4h-20261201-1000.
//
// Strategy (designed from the published dev window, 1440 one-minute bars of
// cbBTC/USDC, 2026-11-30 10:00 UTC -> 2026-12-01 10:00 UTC):
//
// The dev window is a near random walk with a slow upward drift (+2.9% over
// 24h) and 1-minute return noise of ~7.5 bps. Every trend/momentum variant
// tested on it (EMA cross, momentum breakout, dip-buying, t-stat rider) lost
// money: a full-size round trip costs ~26-38 bps in fees, slippage and pool
// impact, which eats the tiny edges at 1-minute scale. Buy-and-hold made
// +$25.73 but only 1 trade, failing the race guardrail (>= 20 trades).
//
// This bot is a RATCHET GRID: it buys a dip of 30 bps and sells a rip of
// 30 bps, in $330 levels executed as 3 x $110 orders, holding at most 3
// levels ($990). When flat it buys a 30 bps rip too (breakout re-entry), so
// it keeps trading in a monotonic rise instead of selling out and stalling.
// A 2-level ($660) anchor stake is bought once the bot has seen 10 bars, so
// it rides the drift instead of waiting for a first dip that may never come.
// All state is reconciled from the harness every batch: the position comes
// from state.positions, and the anchor price (lastPx) advances only on
// CONFIRMED fills reported in batch.fills, never on orders merely sent.
// That makes the bot immune to its own bookkeeping drifting from the real
// fills (a sell sized at exactly the $100 minimum can be rejected when the
// fill price gaps down, so every sell order is sized ~$126, well clear of
// the minimum).
//
// Measured on the dev window with the official harness (grade-local,
// process driver): net PnL +$1.34, 146 trades, max drawdown 2.55%,
// win rate 0.667, 0 rejected, deterministic (identical action-log hash on
// two runs). Per 4h window trades: 31 / 41 / 0 / 26 / 26 / 22 - one dev
// window makes 0 trades (a cash deadlock: holding 2 levels with $301 cash,
// $29 short of a $330 level, while the price never reaches the sell line).
// Two stall guards were tried and REJECTED because each turned the dev PnL
// negative: a 60-bar re-anchor (-$11.06) and partial-level buys (-$6.35 at
// 35 bp spacing, -$18.43 combined) - in that quiet window the price trends
// down, so any extra trading there loses more than the guardrail is worth.
// Spacing sweep on the harness: 25 bp +$2.58, 30 bp +$1.34, 35 bp +$4.32,
// 40 bp -$0.32; 30 bp was kept for the best guardrail coverage (5 of 6
// dev windows clear 20 trades, the most of any spacing). A Python backtest
// of the same design said +$18.00 / 168 trades, but it missed the 2 bp
// slippage and the grid is a threshold system, so a few bps of anchor
// difference reshuffles the whole trade sequence - the harness numbers
// above are the ones that count.
//
// No randomness, no clock, no environment reads: every decision is a pure
// function of the bars, the account and the fills the harness sent, so the
// two graded executions answer byte for byte alike.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// ---- strategy parameters (USDC, bps) ------------------------------------
// One grid level, in USDC, executed as SPLIT orders of PER_ORDER each.
const SLICE_USD = 330;
const SPLIT = 3;
const PER_ORDER_USD = 110;
// At most this many levels held at once (3 x $330 = $990 max position).
const CAP_LEVELS = 3;
// Anchor stake bought once, early: 2 levels.
const ANCHOR_LEVELS = 2;
const ANCHOR_BAR = 10;
// Grid step, in basis points, from the last confirmed fill price.
const SPACING_BPS = 30;
// A sell removes one level plus this margin, so each sell order stays
// comfortably above the $100 minimum notional even if the fill gaps down.
const SELL_MARGIN_NUM = 115n;
const SELL_MARGIN_DEN = 100n;
// Smallest sell order we will send, in USDC (minimum is $100).
const MIN_SELL_USD = 115;
// Cap on how far a fill may print from the latest close, in bps.
const MAX_SLIPPAGE_BPS = 300;

const BPS = 10000n;

const SYMBOL = "CBBTC";

// ---- helpers --------------------------------------------------------------

// Quote units (micro-USDC) for a whole number of USDC at the hello's scale.
function usdUnits(usd: number, quoteScale: number): bigint {
  return BigInt(usd) * 10n ** BigInt(quoteScale);
}

// Base-asset quantity (at qty_scale) worth `quoteUnits` at `price`.
function qtyForValue(
  quoteUnits: bigint,
  price: bigint,
  qtyScale: number,
  priceScale: number,
  quoteScale: number,
): bigint {
  if (price <= 0n) return 0n;
  return (
    (quoteUnits * 10n ** BigInt(qtyScale + priceScale)) /
    (price * 10n ** BigInt(quoteScale))
  );
}

// ---- bot ------------------------------------------------------------------

const bot = {
  // Price of the last confirmed fill (the grid anchor). null until the
  // first fill lands.
  lastPx: null as bigint | null,
  // Batches answered so far (0-based count).
  seen: 0,

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // No trading during a warm-up (orders there are rejected anyway).
    if (state.warmingUp) return [];
    this.seen += 1;

    const symbol = state.hello.symbols[0]?.symbol ?? SYMBOL;
    const close = state.close(symbol);
    if (close === null) return [];

    // Reconcile the anchor from CONFIRMED fills only. A fill is for an
    // order decided on the previous batch, filled at this bar's open; its
    // price is the true execution price.
    for (const fill of batch.fills) {
      if (fill.status === "filled" && fill.symbol === symbol) {
        this.lastPx = BigInt(fill.price);
      }
    }

    const quoteScale = state.hello.capital.quote_scale;
    const sym = state.symbols.get(symbol);
    if (sym === undefined) return [];
    const sliceUnits = usdUnits(SLICE_USD, quoteScale);
    const perOrderUnits = usdUnits(PER_ORDER_USD, quoteScale);

    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const posValue = state.value(symbol, heldQty, close);
    // Levels held, rounded to nearest, from the authoritative position.
    const units =
      posValue <= 0n
        ? 0
        : Number((posValue * 2n + sliceUnits) / (sliceUnits * 2n));

    // Anchor stake: buy once, early, if we have never filled anything.
    if (this.lastPx === null) {
      if (this.seen >= ANCHOR_BAR && state.cash >= sliceUnits * BigInt(ANCHOR_LEVELS)) {
        const orders: OrderInput[] = [];
        for (let k = 0; k < ANCHOR_LEVELS * SPLIT; k += 1) {
          orders.push({
            side: "buy",
            symbol,
            notional_quote_units: perOrderUnits,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
        return orders;
      }
      return [];
    }

    const lastPx = this.lastPx;
    const upLine = (lastPx * (BPS + BigInt(SPACING_BPS))) / BPS;
    const downLine = (lastPx * (BPS - BigInt(SPACING_BPS))) / BPS;

    // One level up: a 30 bp rip from the anchor.
    if (close >= upLine) {
      if (units > 0) {
        return this.sellLevel(state, symbol, close, heldQty);
      }
      // Flat: buy the breakout so a monotonic rise keeps us trading.
      if (state.cash >= sliceUnits) {
        return this.buyLevel(symbol, perOrderUnits);
      }
      return [];
    }

    // One level down: a 30 bp dip from the anchor.
    if (close <= downLine) {
      if (units < CAP_LEVELS) {
        if (state.cash >= sliceUnits) {
          return this.buyLevel(symbol, perOrderUnits);
        }
        return [];
      }
      // At the cap: shed one level into weakness instead of averaging
      // down without limit.
      return this.sellLevel(state, symbol, close, heldQty);
    }

    return [];
  },

  buyLevel(symbol: string, perOrderUnits: bigint): OrderInput[] {
    const orders: OrderInput[] = [];
    for (let k = 0; k < SPLIT; k += 1) {
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: perOrderUnits,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  },

  sellLevel(
    state: BarsState,
    symbol: string,
    close: bigint,
    heldQty: bigint,
  ): OrderInput[] {
    const sym = state.symbols.get(symbol);
    if (sym === undefined || heldQty <= 0n) return [];
    const quoteScale = state.hello.capital.quote_scale;
    const sliceUnits = usdUnits(SLICE_USD, quoteScale);
    // One level plus margin, in quote units.
    const sellValue = (sliceUnits * SELL_MARGIN_NUM) / SELL_MARGIN_DEN;
    let sellQty = qtyForValue(
      sellValue,
      close,
      sym.qty_scale,
      sym.price_scale,
      quoteScale,
    );
    if (sellQty > heldQty) sellQty = heldQty;
    if (sellQty <= 0n) return [];
    const sellWorth = state.value(symbol, sellQty, close);
    const minSell = usdUnits(MIN_SELL_USD, quoteScale);
    if (sellWorth < minSell) return [];
    // Split into at most SPLIT orders, each worth at least MIN_SELL_USD.
    let n = SPLIT;
    while (n > 1 && sellWorth / BigInt(n) < minSell) n -= 1;
    const perQty = sellQty / BigInt(n);
    if (perQty <= 0n) return [];
    const orders: OrderInput[] = [];
    for (let k = 0; k < n; k += 1) {
      orders.push({
        side: "sell",
        symbol,
        qty: perQty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  },
};

await runBars(bot);
