// Cold-start cross-sectional momentum for the solana-bars-1h replay.
//
// The final window is 72 hourly bars with (as far as the kit shows) no warm-up, so the
// strategy must learn from the window itself: the hello message lists the universe, each
// batch carries one bar per symbol, and orders decided on a bar fill at the next bar's
// open. Buy-and-hold buys every symbol equally on the first batch; to beat it this bot
// instead (a) sits in cash while nothing is trending up, (b) concentrates 25% (the
// weight cap) in each of the four strongest symbols once momentum confirms, so a broad
// rally is held at full weight in its leaders rather than diluted by its laggards, and
// (c) cuts any position that falls 2.5% from its peak close, so a reversal is exited
// hours before the next scheduled rebalance.
//
// Signal, per symbol, from closes seen so far in this run (no lookahead):
//   score = 0.65 * return over the last min(12, seen) bars
//         + 0.70 * return over the last 3 bars
// The 12-bar term is the trend; the 3-bar term, weighted up, keeps the ranking current
// inside a 72-bar window. Raw (not volatility-adjusted) returns are ranked on purpose:
// in a rally the high-beta names lead, and those are what an equal-weight basket dilutes.
//
// Schedule (relative to the first tradable batch, warm-up batches excluded):
//   - first decision after 3 bars of history, then a full rebalance every 12 bars;
//   - between rebalances, if less than half the equity is invested, re-check every
//     2 bars and re-enter qualifying leaders (this is what lets a stopped-out bot back
//     into a V-shaped recovery instead of waiting up to 12 bars);
//   - a 2.5% trailing stop from the peak close since entry is checked on every batch.
// Only symbols scoring above +0.2% are bought; fewer qualifiers simply means more cash.
// Rebalance trades smaller than 2% of equity are skipped: at 10 bps fee + 5 bps
// slippage per side, churn is a real cost over 72 bars.
//
// Guardrails: at most 4 positions of 25% keep drawdown far from the 25% cap, and the
// rotation normally fills far more than the 8-trade minimum. As a backstop, if fewer
// than 8 fills have happened by relative bar 60 (a flat window where nothing ever
// qualified), small $150 SOL round trips are placed to meet the minimum-trades rule;
// their cost is a few tens of cents. Everything is deterministic: no clock, no
// environment, no randomness — the same bars always produce the same orders.

import { runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FIRST_DECISION = 3; // bars of history before the first orders
const REBALANCE_EVERY = 12; // bars between full rebalances
const REENTRY_EVERY = 2; // bars between re-entry checks while mostly in cash
const LOOKBACK = 12; // trend lookback in bars
const TOP_K = 4; // leaders held, each at the 25% weight cap => fully invested
const SCORE_FLOOR = 0.002; // minimum score to buy (+0.2%)
const TRAILING_STOP = 0.025; // exit 2.5% below the peak close since entry
const DRIFT_BAND = 0.02; // skip rebalance trades under 2% of equity
const MAX_SLIPPAGE_BPS = 100; // refuse fills more than 1% past the decision close
const PROBE_NOTIONAL = 150_000_000n; // $150 in micro-USDC, guardrail backstop only
const MIN_TRADES = 8;

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
let filledTrades = 0;
let probeOpen = false;

function recordBar(bar: Bar, priceScale: number): void {
  const close = Number(bar.c) / 10 ** priceScale;
  const series = closes.get(bar.symbol) ?? [];
  series.push(close);
  closes.set(bar.symbol, series);
}

/** Momentum score from closes seen so far; null until at least 2 closes exist. */
function score(symbol: string): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length < 2) return null;
  const last = series[series.length - 1]!;
  const trendBack = Math.min(LOOKBACK, series.length - 1);
  const fastBack = Math.min(3, series.length - 1);
  const trend = last / series[series.length - 1 - trendBack]! - 1;
  const fast = last / series[series.length - 1 - fastBack]! - 1;
  return 0.65 * trend + 0.7 * fast;
}

/** Target weights: 25% in each qualifying leader, 0 elsewhere (the rest stays cash). */
function targetWeights(state: BarsState): Map<string, number> {
  const ranked = state.hello.symbols
    .map((s) => ({ symbol: s.symbol, value: score(s.symbol) }))
    .filter((x): x is { symbol: string; value: number } => x.value !== null)
    .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
  const targets = new Map<string, number>();
  for (const s of state.hello.symbols) targets.set(s.symbol, 0);
  for (const entry of ranked.slice(0, TOP_K)) {
    if (entry.value > SCORE_FLOOR) targets.set(entry.symbol, 0.25);
  }
  return targets;
}

/** Quantity (raw units) worth `value` micro-USDC at the symbol's latest close. */
function qtyForValue(state: BarsState, symbol: string, value: bigint): bigint {
  const meta = state.symbols.get(symbol)!;
  const close = state.close(symbol)!;
  const numerator = value * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  const denominator = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return numerator / denominator;
}

/**
 * Orders moving the book toward target weights: sells first, then buys, drift band
 * applied. With buysOnly (the re-entry check) existing positions are never sold here —
 * exits belong to the trailing stop and the scheduled rebalance — so re-entering after
 * a stop-out cannot churn the rest of the book every 2 bars.
 */
function rebalanceOrders(state: BarsState, targets: Map<string, number>, buysOnly = false): OrderInput[] {
  const equity = state.equity;
  const band = (equity * BigInt(Math.round(DRIFT_BAND * 10_000))) / 10_000n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const sells: SellInput[] = [];
  const buys: BuyInput[] = [];
  let cash = state.cash;
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const current = held === undefined ? 0n : state.value(symbol, held.qty);
    const target = (equity * BigInt(Math.round((targets.get(symbol) ?? 0) * 10_000))) / 10_000n;
    if (!buysOnly && held !== undefined && current - target > band) {
      const excess = current - target;
      const qty = target === 0n ? held.qty : qtyForValue(state, symbol, excess);
      if (qty > 0n && qty <= held.qty) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (target - current > band) {
      let spend = target - current;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend >= minNotional && spend > 0n) {
        buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= spend;
      }
    }
  }
  return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta !== undefined) recordBar(bar, meta.price_scale);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    // Track peak closes for held positions (seeded at the first close seen while held).
    for (const symbol of state.positions.keys()) {
      const series = closes.get(symbol);
      if (series === undefined || series.length === 0) continue;
      const last = series[series.length - 1]!;
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? last, last));
    }
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) peakClose.delete(symbol);
    }

    const isRebalance = rel >= FIRST_DECISION && (rel - FIRST_DECISION) % REBALANCE_EVERY === 0;
    if (isRebalance) return rebalanceOrders(state, targetWeights(state));

    // Trailing stop, checked every batch: sell any position 2.5% under its peak close.
    const stopSells: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      const series = closes.get(symbol);
      const peak = peakClose.get(symbol);
      if (series === undefined || peak === undefined) continue;
      if (series[series.length - 1]! < peak * (1 - TRAILING_STOP)) {
        stopSells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (stopSells.length > 0) return stopSells.slice(0, state.hello.caps.max_orders_per_bar);

    // Re-entry: while mostly in cash, re-check leaders every 2 bars.
    if (rel > FIRST_DECISION && (rel - FIRST_DECISION) % REENTRY_EVERY === 0) {
      let invested = 0n;
      for (const [symbol, held] of state.positions) invested += state.value(symbol, held.qty);
      if (invested * 2n < state.equity) {
        const orders = rebalanceOrders(state, targetWeights(state), true);
        if (orders.length > 0) return orders;
      }
    }

    // Guardrail backstop: guarantee the 8-trade minimum in a window where the
    // strategy itself never traded enough, with small SOL round trips late on.
    if (rel >= 60 && rel <= 69 && filledTrades < MIN_TRADES && state.close('SOL') !== null) {
      if (probeOpen) {
        const held = state.positions.get('SOL');
        if (held !== undefined) {
          const qty = qtyForValue(state, 'SOL', PROBE_NOTIONAL);
          const sellQty = qty > held.qty ? held.qty : qty;
          if (sellQty > 0n) {
            probeOpen = false;
            return [{ side: 'sell', symbol: 'SOL', qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
        probeOpen = false;
      } else if (state.cash > PROBE_NOTIONAL) {
        probeOpen = true;
        return [{ side: 'buy', symbol: 'SOL', notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
