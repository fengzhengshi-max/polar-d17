// Polar Night SOL Hourly Sprint: cross-sectional momentum rotation, long only, cash-aware.
//
// Final window is 3 whole UTC days (72 hourly bars) over 7 Solana symbols, ranked by paper
// Net PnL, and a prize requires beating equal-weight buy-and-hold. That shapes the design:
//   - Concentrate in the strongest names instead of holding the whole universe, so a rising
//     tape can outrun buy-and-hold; sit in cash when nothing is trending, so a falling tape
//     loses far less than buy-and-hold.
//   - Score = weighted log-return momentum over 4h/8h/16h (weights 1/2/2), using whatever
//     lookbacks exist early in the window so the bot can act from the first rebalance.
//   - Rebalance every 6 bars into the top 4 names scoring above a fee-aware threshold
//     (round-trip cost is ~30 bps: 10 fee + 5 slippage each way), with hysteresis so a held
//     name near the cutoff is not churned out and back in for a trivial ranking change.
//   - Market breadth adapts exposure: a strong median score lowers the bar and widens to
//     5 names; a weak median raises the bar and narrows to 3.
//   - Risk first: a 2.5% trailing stop from each position's peak close exits between
//     rebalances, slices are capped by the harness weight cap, and orders cap slippage at
//     100 bps past the decision close so a liquidity gap refuses rather than fills badly.
//   - Guardrail: at least 8 trades are required. Rotation normally produces far more; if
//     a flat tape leaves the count short late in the window, small probe round-trips on the
//     most liquid held-or-SOL name top the count up at trivial cost.
// Deterministic: no network, no randomness, no clock; float64 arithmetic on the closes only.

import { BPS, runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACKS = [4, 8, 16] as const;
const WEIGHTS = [1, 2, 2] as const;
const REBALANCE_EVERY = 6;
const BASE_TOP_K = 4;
const BASE_THRESHOLD = 0.004;
const HYSTERESIS = 0.004;
const TRAILING_STOP = 0.025;
const MAX_SLIPPAGE_BPS = 100;
const MIN_TRADES = 8;

const closes = new Map<string, number[]>();
const peak = new Map<string, number>();
let fills = 0;
let batches = 0;
let probeSide: 'buy' | 'sell' = 'buy';
// Target names a rebalance wanted but could not fund because rotation sells only land
// at the next open. Bought on the following batch instead of waiting 6 bars in cash.
let pendingBuys: string[] = [];

function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 2) return null;
  let sum = 0;
  let tw = 0;
  for (let i = 0; i < LOOKBACKS.length; i++) {
    const lb = LOOKBACKS[i]!;
    if (h.length > lb) {
      sum += WEIGHTS[i]! * Math.log(h[h.length - 1]! / h[h.length - 1 - lb]!);
      tw += WEIGHTS[i]!;
    }
  }
  return tw === 0 ? null : sum / tw;
}

await runBars({
  onBatch(state, batch) {
    batches++;
    fills += batch.fills.length;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      const c = Number(bar.c);
      const h = closes.get(bar.symbol) ?? [];
      h.push(c);
      closes.set(bar.symbol, h);
      if (state.positions.has(bar.symbol)) {
        peak.set(bar.symbol, Math.max(peak.get(bar.symbol) ?? c, c));
      }
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const sell = (symbol: string) => {
      const held = state.positions.get(symbol);
      if (held !== undefined && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        peak.delete(symbol);
      }
    };

    // Trailing stop, checked every bar.
    const stopped = new Set<string>();
    for (const symbol of state.positions.keys()) {
      if (!fresh.has(symbol)) continue;
      const h = closes.get(symbol)!;
      const c = h[h.length - 1]!;
      const pk = peak.get(symbol) ?? c;
      if (c < pk * (1 - TRAILING_STOP)) stopped.add(symbol);
    }
    for (const symbol of stopped) sell(symbol);

    const isRebalance = (batches - 1) % REBALANCE_EVERY === 0;
    if (isRebalance) {
      const scores = new Map<string, number>();
      for (const { symbol } of state.hello.symbols) {
        const s = score(symbol);
        if (s !== null && fresh.has(symbol)) scores.set(symbol, s);
      }
      if (scores.size > 0) {
        const ranked = [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)! || (a < b ? -1 : 1));
        const sortedScores = [...scores.values()].sort((a, b) => a - b);
        const median = sortedScores[Math.floor(sortedScores.length / 2)]!;
        let topK = BASE_TOP_K;
        let threshold = BASE_THRESHOLD;
        if (median > 0.004) { threshold = 0; topK = BASE_TOP_K + 1; }
        else if (median > 0.001) { threshold = Math.min(threshold, 0.001); }
        else if (median < -0.004) { threshold = Math.max(threshold, 0.006); topK = BASE_TOP_K - 1; }

        const target = ranked.slice(0, topK).filter((s) => scores.get(s)! > threshold);
        // Hysteresis: keep a held name that is only just below the cutoff.
        for (const symbol of state.positions.keys()) {
          if (target.includes(symbol) || stopped.has(symbol) || target.length >= topK + 1) continue;
          const s = scores.get(symbol);
          if (s === undefined) continue;
          const cutoff = target.length > 0 ? scores.get(target[target.length - 1]!)! : threshold;
          if (s > cutoff - HYSTERESIS && s > threshold - 0.002) target.push(symbol);
        }
        for (const symbol of [...state.positions.keys()]) {
          if (!target.includes(symbol) && !stopped.has(symbol)) sell(symbol);
        }
        // Buys: equal slices, capped by the weight cap and by cash on hand (sell proceeds
        // land at the next open, so they cannot fund this reply).
        const slice = state.equity / BigInt(Math.max(topK, 1));
        const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
        let cash = state.cash;
        let room = Math.min(caps.max_open_positions, state.hello.symbols.length) - state.positions.size;
        pendingBuys = [];
        for (const symbol of target) {
          if (orders.length >= caps.max_orders_per_bar) break;
          const held = state.positions.get(symbol);
          // Top up a target position that has drifted well under its slice; skip
          // names already near target so rebalances do not churn small amounts.
          let want = slice < byWeight ? slice : byWeight;
          if (held !== undefined) {
            const value = state.value(symbol, held.qty);
            if (value * 5n >= want * 3n) continue;
            want -= value;
          } else if (room <= 0) {
            pendingBuys.push(symbol);
            continue;
          }
          let amount = want;
          const weightRoom = state.weightRoom(symbol);
          if (weightRoom < amount) amount = weightRoom;
          if (cash < amount) amount = cash;
          if (amount < minNotional) {
            if (held === undefined) pendingBuys.push(symbol);
            continue;
          }
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
          cash -= amount;
          if (held === undefined) room--;
          // A partly funded new name (cash ran out mid-rotation) is finished next bar.
          if (held === undefined && amount < want / 2n) pendingBuys.push(symbol);
        }
      }
    }

    // Finish a rotation the rebalance could not fund: sell proceeds have now landed.
    // Only names still scoring positive are bought, so a one-bar reversal is not chased.
    if (!isRebalance && pendingBuys.length > 0 && stopped.size === 0) {
      const slice = state.equity / BigInt(BASE_TOP_K);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let cash = state.cash;
      for (const symbol of pendingBuys) {
        if (orders.length >= caps.max_orders_per_bar) break;
        if (state.positions.has(symbol) || !fresh.has(symbol)) continue;
        const s = score(symbol);
        if (s === null || s <= 0) continue;
        let amount = slice < byWeight ? slice : byWeight;
        const weightRoom = state.weightRoom(symbol);
        if (weightRoom < amount) amount = weightRoom;
        if (cash < amount) amount = cash;
        if (amount < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
        cash -= amount;
      }
      pendingBuys = [];
    }

    // Guardrail top-up: late in a 72-bar window, if fills are short of the minimum,
    // alternate small probe trades. Sized at ~2% of equity, cost is a few cents.
    if (orders.length === 0 && batches >= 42 && fills < MIN_TRADES && (batches - 42) % 3 === 0) {
      const probe = state.hello.symbols.map((s) => s.symbol).find((s) => fresh.has(s) && s === 'SOL')
        ?? state.hello.symbols.map((s) => s.symbol).find((s) => fresh.has(s));
      if (probe !== undefined) {
        if (probeSide === 'buy' && !state.positions.has(probe)) {
          const amount = state.equity / 50n;
          if (amount >= minNotional && amount <= state.cash) {
            orders.push({ side: 'buy', symbol: probe, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
            probeSide = 'sell';
          }
        } else if (probeSide === 'sell' && state.positions.has(probe)) {
          sell(probe);
          probeSide = 'buy';
        }
      }
    }
    return orders;
  },
});
