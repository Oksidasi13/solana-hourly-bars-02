// Equal-weight seed, momentum-tilted rotation for hourly Solana bars.
//
// The scored window is only 72 hourly bars with (as far as hello says) no
// warm-up to learn from, and a paid place needs beating equal-weight
// buy-and-hold. So this bot starts as buy-and-hold and earns its deviation:
//
//   - First tradable batch: buy an equal slice of every priced symbol
//     (capped by max_weight_bps), exactly the baseline's exposure. Waiting
//     for a signal before investing at all forfeits the first day of a
//     3-day window, which no hourly signal reliably buys back.
//   - Every 12 tradable bars after that (first at bar 12, once a 12-bar
//     lookback exists; warm-up bars, if hello ever sends any, count toward
//     the lookback and the first tilt happens immediately), rebalance to a
//     target that blends the equal-weight base (40%) with a momentum tilt
//     (60%): each symbol's score is its blended 6h/12h log return divided
//     by its trailing hourly volatility, floored at zero and raised to 1.5,
//     so recent winners with calm paths get up to the 25% weight cap and
//     losers shrink toward a small base weight instead of being dumped.
//   - Regime brake: when the median score is clearly negative the whole
//     book scales down (55% gross, then 30% when it is deeply negative),
//     because in a broad hourly downtrend cash is what beats buy-and-hold;
//     in neutral or rising tapes gross stays at 100% so an up window is
//     not surrendered to caution.
//   - A 4%-of-equity deadband per symbol keeps the 12-hourly rebalance
//     from churning on noise (round-trip cost is ~30 bps with fees), and
//     orders toward the standing target are re-issued on later bars, so a
//     buy that had to wait for a sell's proceeds (they never fund the same
//     reply) lands on the next bar instead of being forgotten.
//
// Everything is deterministic: fixed lookbacks, ties broken by symbol name,
// no clock, no randomness, no environment. Orders cap slippage at 200 bps
// past the deciding close, wide enough for a normal next open, tight
// enough to refuse a liquidity gap.

import { BPS, runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // tradable bars between target recomputations
const FIRST_TILT_BAR = 12; // first tradable bar with a full 12-bar lookback
const TILT_SHARE = 0.6; // momentum tilt vs equal-weight base
const DEADBAND = 0.04; // fraction of equity; smaller gaps are not traded
const MAX_SLIPPAGE_BPS = 200;

const closes = new Map<string, number[]>(); // per symbol, oldest first
let target = new Map<string, number>(); // symbol -> target weight of equity
let lastTiltBar = -Infinity;
let seeded = false;

function score(history: number[]): number {
  const n = history.length;
  const last = history[n - 1]!;
  const back6 = history[n - 1 - Math.min(6, n - 1)]!;
  const back12 = history[n - 1 - Math.min(12, n - 1)]!;
  const momentum = 0.4 * Math.log(last / back6) + 0.6 * Math.log(last / back12);
  // Trailing hourly volatility over at most the last 24 returns.
  const from = Math.max(1, n - 24);
  let mean = 0;
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    const r = Math.log(history[i]! / history[i - 1]!);
    rets.push(r);
    mean += r;
  }
  mean /= Math.max(1, rets.length);
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  const vol = Math.sqrt(variance / Math.max(1, rets.length));
  return momentum / Math.max(vol, 0.003);
}

function computeTarget(symbols: string[], weightCap: number): Map<string, number> {
  const scores = new Map<string, number>();
  for (const s of symbols) scores.set(s, score(closes.get(s)!));
  const sorted = [...scores.values()].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const gross = median < -1.5 ? 0.3 : median < -0.5 ? 0.55 : 1.0;
  const raw = new Map<string, number>();
  let rawTotal = 0;
  for (const s of symbols) {
    const w = Math.pow(Math.max(scores.get(s)!, 0), 1.5);
    raw.set(s, w);
    rawTotal += w;
  }
  const next = new Map<string, number>();
  for (const s of symbols) {
    const tilt = rawTotal > 0 ? raw.get(s)! / rawTotal : 1 / symbols.length;
    const weight = gross * ((1 - TILT_SHARE) / symbols.length + TILT_SHARE * tilt);
    next.set(s, Math.min(weightCap, weight));
  }
  return next;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const history = closes.get(bar.symbol) ?? [];
      history.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, history);
    }
    if (state.warmingUp) return [];

    const tradableBar = state.seq - state.warmupBars;
    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((s) => (closes.get(s)?.length ?? 0) > 0)
      .sort();
    if (symbols.length === 0) return [];
    const weightCap = state.hello.caps.max_weight_bps / Number(BPS);

    const haveHistory = symbols.every((s) => (closes.get(s)?.length ?? 0) > FIRST_TILT_BAR);
    if (!seeded) {
      seeded = true;
      if (!haveHistory) {
        // No lookback yet: hold the baseline's equal-weight book.
        const slice = Math.min(weightCap, 1 / symbols.length);
        target = new Map(symbols.map((s) => [s, slice]));
      }
    }
    if (haveHistory && tradableBar >= FIRST_TILT_BAR && tradableBar - lastTiltBar >= REBALANCE_EVERY) {
      target = computeTarget(symbols, weightCap);
      lastTiltBar = tradableBar;
    }
    if (target.size === 0) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const orders: OrderInput[] = [];

    // Sells first: trim anything above its target by more than the deadband.
    for (const s of symbols) {
      const held = state.positions.get(s);
      if (!held || held.qty === 0n) continue;
      const value = Number(state.value(s, held.qty));
      const wanted = (target.get(s) ?? 0) * equity;
      if (value - wanted <= DEADBAND * equity) continue;
      const sellValue = wanted <= 0 ? value : value - wanted;
      const qty = wanted <= 0 ? held.qty : (held.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty > 0n && sellValue >= minNotional) {
        orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Buys with cash on hand only; unfilled intent retries next bar.
    let cashLeft = Number(state.cash);
    for (const s of symbols) {
      const held = state.positions.get(s);
      const value = held ? Number(state.value(s, held.qty)) : 0;
      const wanted = Math.min(weightCap * equity, (target.get(s) ?? 0) * equity);
      const gap = wanted - value;
      if (gap <= DEADBAND * equity) continue;
      // weightRoom is the harness's own cap arithmetic; never ask past it.
      const spend = Math.min(gap, cashLeft, Number(state.weightRoom(s)));
      if (spend < Math.max(minNotional, 10_000_000)) continue; // at least $10
      orders.push({
        side: 'buy',
        symbol: s,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
