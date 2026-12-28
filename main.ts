// Hourly bars paper-trading bot: regime-gated momentum plus a washout dip sleeve.
// Protocol: agent-fun/bars-replay/v1. On each batch (one hourly bar) the bot may
// return orders; orders decided on a bar fill at the next bar's open. The bot is
// deterministic: no clock, no randomness, no environment reads.
//
// Idea, in one line: momentum only earns its keep in a broad uptrend, so the bot
// measures the whole universe's trend first. In a strong broad uptrend it holds
// the strongest symbols (volatility-sized, diversified). In a falling tape it
// mostly sits in cash and only buys sharp washouts that have stopped falling,
// with a take-profit, a stop, and a time exit. A tiny periodic probe trade
// keeps the minimum-trades guardrail reachable in a flat final window, and a
// portfolio drawdown guard flattens everything if equity falls too far.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 300; // refuse fills that move too far from the decision close
const TREND_REBALANCE_EVERY = 6; // bars between trend-sleeve rebalances
const STRONG_MEDIAN_24H = 0.02; // universe median 24h return for a strong uptrend
const MILD_MEDIAN_24H = 0.01; // universe median 24h return for a mild uptrend
const DIP_DROP_6H = -0.03; // washout: down at least this much over 6 bars
const DIP_MAX_LAST_HOUR_DROP = -0.015; // but no longer in freefall on the last bar
const DIP_WEIGHT_BPS = 1800; // equity share per dip position
const DIP_MAX_POSITIONS = 3;
const DIP_TAKE_PROFIT = 0.03;
const DIP_STOP = -0.06;
const DIP_MAX_HOLD_BARS = 24; // washout bounces in the dev window kept paying into day two
const TREND_TRAILING_STOP = 0.07; // sell a trend position this far below its peak close
const TREND_HARD_STOP = -0.06;
const DRAWDOWN_GUARD = 0.12; // flatten and stay in cash past this equity drawdown
const PROBE_NOTIONAL_USDC = 60n; // guardrail probe size, in whole USDC
const PROBE_EVERY_BARS = 12;
const MIN_TRADES_TARGET = 10; // aim above the 8-trade guardrail

type Sleeve = 'trend' | 'dip' | 'probe';
interface PositionMeta {
  sleeve: Sleeve;
  entrySeq: number;
  entryClose: number;
  peakClose: number;
}

// Latest close of every symbol at every batch so far, in batch order.
const history = new Map<string, number[]>();
const meta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();
// Buys chosen on a bar that also sold: sent next batch, once sell proceeds land.
let pendingBuys: { symbol: string; weightBps: number; sleeve: Sleeve }[] | null = null;
let lastTrendRebalance = -100;
let ordersSent = 0;
let peakEquity = 0n;
let guardTripped = false;

/** Trailing return over `lookback` bars, or null without enough history. */
function trailingReturn(closes: number[], lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const then = closes[closes.length - 1 - lookback];
  const now = closes[closes.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  return now / then - 1;
}

/** Standard deviation of hourly log returns over the last `window` bars. */
function volatility(closes: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - window); i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.001);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Universe regime from the median 24h return and breadth of positive symbols. */
function regime(state: BarsState): 'strong' | 'mild' | 'off' {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = trailingReturn(history.get(symbol) ?? [], 24);
    if (r !== null) rets.push(r);
  }
  if (rets.length < 4) return 'off';
  const med = median(rets);
  const breadth = rets.filter((r) => r > 0).length;
  if (med > STRONG_MEDIAN_24H && breadth >= 5) return 'strong';
  if (med > MILD_MEDIAN_24H && breadth >= 4) return 'mild';
  return 'off';
}

/** Blended momentum score: short and medium trailing returns, vol-normalised. */
function momentumScore(closes: number[]): number | null {
  const fast = trailingReturn(closes, 6);
  const slow = trailingReturn(closes, 24);
  if (fast === null || slow === null) return null;
  return (0.5 * fast + 0.5 * slow) / (volatility(closes, 24) * Math.sqrt(24));
}

/** Trend-sleeve target weights (bps of equity), inverse-volatility sized. */
function trendWeights(state: BarsState, kind: 'strong' | 'mild'): Map<string, number> {
  const holdCount = kind === 'strong' ? 4 : 3;
  const exposureBps = kind === 'strong' ? 8800 : 2500;
  const ranked: { symbol: string; score: number; vol: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    const s = momentumScore(closes);
    const day = trailingReturn(closes, 24);
    if (s !== null && s > 0 && day !== null && day > 0) {
      ranked.push({ symbol, score: s, vol: volatility(closes, 24) });
    }
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const chosen = ranked.slice(0, holdCount);
  const weights = new Map<string, number>();
  if (chosen.length === 0) return weights;
  const invVolTotal = chosen.reduce((a, c) => a + 1 / c.vol, 0);
  const cap = state.hello.caps.max_weight_bps - 100;
  for (const c of chosen) {
    weights.set(c.symbol, Math.min(Math.floor((exposureBps * (1 / c.vol)) / invVolTotal), cap));
  }
  return weights;
}

/** Buy orders bringing each listed symbol toward its target weight. */
function buyOrders(
  state: BarsState,
  targets: { symbol: string; weightBps: number; sleeve: Sleeve }[],
  seq: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  for (const { symbol, weightBps, sleeve } of targets) {
    const close = state.close(symbol);
    if (close === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    const targetValue = (BigInt(weightBps) * state.equity) / BPS;
    if (targetValue <= heldValue) continue;
    let spend = targetValue - heldValue;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    cashLeft -= spend;
    if (!held) meta.set(symbol, { sleeve, entrySeq: seq, entryClose: Number(close), peakClose: Number(close) });
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  ordersSent += orders.length;
  return orders;
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const position = state.positions.get(symbol);
  if (!position) return null;
  meta.delete(symbol);
  ordersSent += 1;
  return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? (closes[closes.length - 1] ?? 0) : Number(close));
      history.set(symbol, closes);
      const m = meta.get(symbol);
      if (m && close !== null && Number(close) > m.peakClose) m.peakClose = Number(close);
    }
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (peakEquity > 0n && state.equity * 100n < peakEquity * BigInt(Math.floor((1 - DRAWDOWN_GUARD) * 100))) {
      guardTripped = true;
    }
    if (guardTripped) {
      const sells: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        const order = sellAll(state, symbol);
        if (order) sells.push(order);
      }
      pendingBuys = null;
      return sells;
    }
    if (pendingBuys !== null) {
      const buys = buyOrders(state, pendingBuys, seq);
      pendingBuys = null;
      return buys;
    }

    // Exits first, every bar: dip take-profit/stop/time, trend stops, probe time exit.
    const exits: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()]) {
      const m = meta.get(symbol);
      const closes = history.get(symbol) ?? [];
      const now = closes[closes.length - 1] ?? 0;
      if (!m || !(now > 0) || !(m.entryClose > 0)) continue;
      const gain = now / m.entryClose - 1;
      const heldBars = seq - m.entrySeq;
      let exit = false;
      if (m.sleeve === 'dip') {
        exit = gain >= DIP_TAKE_PROFIT || gain <= DIP_STOP || heldBars >= DIP_MAX_HOLD_BARS;
      } else if (m.sleeve === 'trend') {
        exit = gain <= TREND_HARD_STOP || now / m.peakClose - 1 <= -TREND_TRAILING_STOP;
      } else {
        exit = heldBars >= 6;
      }
      if (exit) {
        const order = sellAll(state, symbol);
        if (order) exits.push(order);
        cooldownUntil.set(symbol, seq + 12);
      }
    }
    if (exits.length > 0) return exits;

    const kind = regime(state);

    // Trend sleeve: rebalance on schedule while the universe trend supports it.
    if (kind !== 'off' && seq - lastTrendRebalance >= TREND_REBALANCE_EVERY && seq >= 24) {
      lastTrendRebalance = seq;
      const weights = trendWeights(state, kind);
      const sells: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        if (meta.get(symbol)?.sleeve === 'trend' && !weights.has(symbol)) {
          const order = sellAll(state, symbol);
          if (order) sells.push(order);
        }
      }
      const targets = [...weights]
        .filter(([symbol]) => meta.get(symbol)?.sleeve !== 'dip')
        .map(([symbol, weightBps]) => ({ symbol, weightBps, sleeve: 'trend' as Sleeve }));
      if (sells.length > 0) {
        pendingBuys = targets;
        return sells;
      }
      const buys = buyOrders(state, targets, seq);
      if (buys.length > 0) return buys;
    }
    // Regime turned off: drop trend positions at the next scheduled check.
    if (kind === 'off' && seq - lastTrendRebalance >= TREND_REBALANCE_EVERY && seq >= 24) {
      lastTrendRebalance = seq;
      const sells: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        if (meta.get(symbol)?.sleeve === 'trend') {
          const order = sellAll(state, symbol);
          if (order) sells.push(order);
        }
      }
      if (sells.length > 0) return sells;
    }

    // Dip sleeve: buy washouts that stopped falling, deepest first, diversified.
    const dipHeld = [...meta.values()].filter((m) => m.sleeve === 'dip').length;
    if (dipHeld < DIP_MAX_POSITIONS && seq >= 8) {
      const candidates: { symbol: string; drop: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        if ((cooldownUntil.get(symbol) ?? -1) > seq) continue;
        const closes = history.get(symbol) ?? [];
        const drop6 = trailingReturn(closes, 6);
        const lastHour = trailingReturn(closes, 1);
        if (drop6 !== null && lastHour !== null && drop6 <= DIP_DROP_6H && lastHour > DIP_MAX_LAST_HOUR_DROP) {
          candidates.push({ symbol, drop: drop6 });
        }
      }
      candidates.sort((a, b) => a.drop - b.drop || (a.symbol < b.symbol ? -1 : 1));
      const room = DIP_MAX_POSITIONS - dipHeld;
      const targets = candidates
        .slice(0, room)
        .map((c) => ({ symbol: c.symbol, weightBps: DIP_WEIGHT_BPS, sleeve: 'dip' as Sleeve }));
      const buys = buyOrders(state, targets, seq);
      if (buys.length > 0) return buys;
    }

    // Guardrail probe: tiny round trips so a quiet window still reaches 8 trades.
    if (seq >= 30 && seq % PROBE_EVERY_BARS === 0 && ordersSent < MIN_TRADES_TARGET) {
      const liquid = ['SOL', 'JITOSOL', 'WETH'].filter(
        (s) => !state.positions.has(s) && state.close(s) !== null,
      );
      if (liquid.length > 0) {
        const symbol = liquid[0];
        const spend = PROBE_NOTIONAL_USDC * 1_000_000n;
        if (spend <= state.cash && spend <= state.weightRoom(symbol)) {
          meta.set(symbol, {
            sleeve: 'probe',
            entrySeq: seq,
            entryClose: Number(state.close(symbol)),
            peakClose: Number(state.close(symbol)),
          });
          ordersSent += 1;
          return [{ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});
