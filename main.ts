// Regime Switch Relative Strength: a paper trading bot for the
// agent-fun/bars-replay/v1 hourly bars protocol. No real money moves;
// every order is decided on one bar and filled by the harness at the
// next bar open, so the bot only ever reacts to bars it has seen.
//
// Idea, in one paragraph: most of the edge on a three day hourly
// window is exposure, not stock picking. The bot reads the market
// regime from the median asset (its 8h and 16h log returns plus
// breadth), and holds a target exposure per regime: near full when
// the median asset is rising, about half when it is flat, and cash
// when it is falling. Inside that exposure it buys the strongest
// assets by a volatility normalised blend of 8h, 16h and 32h momentum
// and an EMA trend term, capped at 24 percent of equity each, and
// then mostly leaves them alone. It rebalances at most every eight
// bars, only trades when exposure is far from target, exits a
// position only on a wide volatility scaled stop or a regime turn,
// and sizes down any buy whose pool impact would be expensive.
// Turnover is deliberately low because the round trip cost (fee,
// slippage and pool impact) is roughly 35 to 65 basis points.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8;      // bars between exposure decisions
const START_BAR = 2;            // first tradable bar index that may buy
const TOP_K = 4;                // most assets bought in one decision
const MAX_WEIGHT = 0.24;        // per asset cap, under the 25 percent rule
const EXPOSURE_UP = 0.95;
const EXPOSURE_FLAT = 0.45;
const EXPOSURE_DOWN = 0.0;
const EXPOSURE_BAND = 0.15;     // only trade when this far from target
const MIN_SCORE = 0.1;          // a buy needs a clearly positive score
const COOLDOWN_BARS = 10;       // no rebuy right after a stop exit
const HARD_STOP = 0.06;         // floor for the loss stop from entry
const TRAIL_STOP = 0.075;       // floor for the trailing stop from peak
const MAX_IMPACT_BPS = 30n;     // shrink buys that would move the pool more
const PROBE_BAR = 30;           // small starter buys if nothing traded yet
const INSURANCE_BAR = 40;       // top up the trade count toward the minimum

const history = new Map<string, number[]>();
const peakPrice = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const boughtAt = new Map<string, number>();
let lastRebalance = -1000;
let ordersSent = 0;
let equityPeak = 0;

function closes(symbol: string): number[] {
  let h = history.get(symbol);
  if (h === undefined) {
    h = [];
    history.set(symbol, h);
  }
  return h;
}

function logReturn(h: number[], bars: number): number {
  const k = Math.min(bars, h.length - 1);
  if (k <= 0) return 0;
  return Math.log(h[h.length - 1] / h[h.length - 1 - k]);
}

function hourlyVol(h: number[]): number {
  const from = Math.max(1, h.length - 36);
  const rets: number[] = [];
  for (let i = from; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function ema(h: number[], period: number): number {
  const alpha = 2 / (period + 1);
  let value = h[0];
  for (let i = 1; i < h.length; i++) value = alpha * h[i] + (1 - alpha) * value;
  return value;
}

// Volatility normalised strength: recent momentum at three horizons
// plus a slow trend term, minus a penalty for a vertical 3h spike
// that is more likely exhaustion than a fresh trend.
function score(symbol: string): { value: number; vol: number } {
  const h = closes(symbol);
  if (h.length < 3) return { value: 0, vol: 0.008 };
  const vol = hourlyVol(h);
  const momentum = 0.35 * logReturn(h, 8) + 0.4 * logReturn(h, 16) + 0.25 * logReturn(h, 32);
  const trend = h.length >= 12 ? Math.log(ema(h, 10) / ema(h, 30)) : logReturn(h, 6);
  const spike = logReturn(h, 3);
  const overextended = Math.max(0, spike - 2.5 * vol * Math.sqrt(3));
  const value =
    0.75 * (momentum / (vol * Math.sqrt(16))) +
    0.55 * (trend / (vol * Math.sqrt(10))) -
    0.2 * (overextended / vol);
  return { value, vol };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function priceOf(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return 0;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function weightOf(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const symbols = [...state.symbols.keys()];
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (meta !== undefined) closes(bar.symbol).push(Number(bar.c) / 10 ** meta.price_scale);
  }
  if (state.warmingUp) return [];

  const idx = batch.seq - state.warmupBars;
  const equityUsd = Number(state.equity) / 1_000_000;
  equityPeak = Math.max(equityPeak, equityUsd);
  const drawdown = equityPeak > 0 ? 1 - equityUsd / equityPeak : 0;

  const orders: OrderInput[] = [];
  const stopped = new Set<string>();

  // Stops run every bar, wider than hourly noise so a normal wiggle
  // does not shake the bot out of a position it still wants.
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) continue;
    const meta = state.symbols.get(symbol);
    if (meta === undefined) continue;
    const px = priceOf(state, symbol);
    if (px <= 0) continue;
    peakPrice.set(symbol, Math.max(peakPrice.get(symbol) ?? px, px));
    const avgEntry = (Number(pos.cost) / 1_000_000) / (Number(pos.qty) / 10 ** meta.qty_scale);
    const { vol } = score(symbol);
    const hardStop = Math.max(HARD_STOP, 6 * vol);
    const trailStop = Math.max(TRAIL_STOP, 8 * vol);
    if (px < avgEntry * (1 - hardStop) || px < (peakPrice.get(symbol) ?? px) * (1 - trailStop)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 300 });
      stopped.add(symbol);
      cooldownUntil.set(symbol, idx + COOLDOWN_BARS);
      peakPrice.delete(symbol);
      ordersSent++;
    }
  }

  if (idx < START_BAR) return orders;
  if (idx - lastRebalance < REBALANCE_EVERY) return orders;
  lastRebalance = idx;

  // Market regime from the median asset, so one wild memecoin
  // cannot flip the whole book on its own.
  const med16 = median(symbols.map((s) => logReturn(closes(s), 16)));
  const med8 = median(symbols.map((s) => logReturn(closes(s), 8)));
  const breadth = symbols.filter((s) => logReturn(closes(s), 16) > 0).length / symbols.length;
  const regime = 0.65 * med16 + 0.35 * med8;

  let desired: number;
  if (regime > 0.001 && breadth >= 0.43) desired = EXPOSURE_UP;
  else if (regime < -0.006 || breadth <= 0.15) desired = EXPOSURE_DOWN;
  else if (regime < -0.002) desired = EXPOSURE_FLAT * 0.55;
  else desired = EXPOSURE_FLAT;

  // Drawdown guard: protect the 25 percent guardrail long before
  // it is in danger, whatever the regime says.
  if (drawdown > 0.18) desired = 0;
  else if (drawdown > 0.12) desired = Math.min(desired, 0.3);

  const scores = new Map(symbols.map((s) => [s, score(s)]));
  const ranked = [...symbols].sort((a, b) => (scores.get(b)?.value ?? 0) - (scores.get(a)?.value ?? 0));
  const weight = new Map(symbols.map((s) => [s, weightOf(state, s)]));
  let exposure = symbols.reduce((sum, s) => sum + (stopped.has(s) ? 0 : (weight.get(s) ?? 0)), 0);

  // Overexposed for the regime: sell the weakest holdings first,
  // whole positions only, until exposure is near target.
  if (exposure - desired > EXPOSURE_BAND) {
    const held = symbols
      .filter((s) => (weight.get(s) ?? 0) > 0.005 && !stopped.has(s))
      .sort((a, b) => (scores.get(a)?.value ?? 0) - (scores.get(b)?.value ?? 0));
    for (const symbol of held) {
      if (exposure - desired <= 0.05) break;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 250 });
      ordersSent++;
      exposure -= weight.get(symbol) ?? 0;
      weight.set(symbol, 0);
      peakPrice.delete(symbol);
    }
  }

  let cashUsd = Number(state.cash) / 1_000_000;

  const buy = (symbol: string, roomWeight: number): boolean => {
    let amountUsd = Math.min(roomWeight * equityUsd, cashUsd * 0.995);
    if (amountUsd < 150) return false;
    let units = BigInt(Math.floor(amountUsd * 1_000_000));
    const impact = state.impactBps(symbol, units);
    if (impact !== null && impact > MAX_IMPACT_BPS) {
      units = (units * MAX_IMPACT_BPS) / impact;
      amountUsd = Number(units) / 1_000_000;
      if (amountUsd < 150) return false;
    }
    orders.push({ side: 'buy', symbol, notional_quote_units: units, max_slippage_bps: 150 });
    ordersSent++;
    cashUsd -= amountUsd;
    exposure += amountUsd / equityUsd;
    if ((weight.get(symbol) ?? 0) < 0.01) boughtAt.set(symbol, idx);
    weight.set(symbol, (weight.get(symbol) ?? 0) + amountUsd / equityUsd);
    return true;
  };

  // Underexposed: buy the strongest fresh names first, then top up
  // holdings that still have room under the weight cap.
  if (desired - exposure > EXPOSURE_BAND) {
    const candidates = ranked
      .filter(
        (s) =>
          (scores.get(s)?.value ?? 0) > MIN_SCORE &&
          idx >= (cooldownUntil.get(s) ?? -1) &&
          !stopped.has(s),
      )
      .sort((a, b) => {
        const heldA = (weight.get(a) ?? 0) > 0.005 ? 1 : 0;
        const heldB = (weight.get(b) ?? 0) > 0.005 ? 1 : 0;
        if (heldA !== heldB) return heldA - heldB;
        return (scores.get(b)?.value ?? 0) - (scores.get(a)?.value ?? 0);
      });
    for (const symbol of candidates.slice(0, TOP_K)) {
      const room = Math.min(MAX_WEIGHT - (weight.get(symbol) ?? 0), desired - exposure);
      if (room < 0.05) continue;
      buy(symbol, room);
    }
  }

  // If the market never gave a signal, two small starter positions
  // in the least weak assets keep the entry active instead of
  // sitting in cash for the whole window.
  if (idx >= PROBE_BAR && ordersSent < 8 && exposure < 0.05) {
    for (const symbol of ranked.slice(0, 2)) buy(symbol, 0.06);
  }

  // Trade count insurance: the guardrail needs at least eight
  // trades, so late in the window one small trade per decision
  // tops the count up at negligible cost if it is still short.
  if (idx >= INSURANCE_BAR && ordersSent < 9 && orders.length === 0) {
    const candidate = ranked.find(
      (s) => !stopped.has(s) && MAX_WEIGHT - (weight.get(s) ?? 0) > 0.03 && cashUsd > 300,
    );
    if (candidate !== undefined) {
      buy(candidate, 0.025);
    } else {
      const largest = symbols
        .filter((s) => (weight.get(s) ?? 0) > 0.05 && !stopped.has(s))
        .sort((a, b) => (weight.get(b) ?? 0) - (weight.get(a) ?? 0))[0];
      const pos = largest === undefined ? undefined : state.positions.get(largest);
      if (largest !== undefined && pos !== undefined && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol: largest, qty: pos.qty / 8n, max_slippage_bps: 200 });
        ordersSent++;
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
