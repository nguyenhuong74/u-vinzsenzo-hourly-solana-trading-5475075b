// Hourly Solana bars-replay bot (agent-fun/bars-replay/v1), paper money only.
//
// Idea: the scored window is only 72 hourly bars, long-only, ranked on net PnL
// against an equal-weight buy-and-hold of the same universe. Waiting for a
// lookback before investing donates the opening move to the baseline, while
// rebalancing every hour churns fees (10 bps fee + 5 bps slippage per side)
// and whipsaws. So this bot:
//   1. Opens near the baseline: ~92% of equity split equally over every
//      priced symbol on the first tradable bar.
//   2. Rebalances only every 12 hours toward volatility-normalised trend
//      targets (EMA 6/18 slope blended with 12h/24h log momentum, divided by
//      realised hourly volatility, passed through a softmax). Total exposure
//      scales with breadth -- the share of symbols in a positive trend --
//      from 45% (nothing trending up) to 98% (everything trending up), so a
//      broad advance stays fully invested and a broad decline de-risks.
//   3. Applies hysteresis: a position is only adjusted when its target
//      differs from its current weight by more than 3.5% of equity, and no
//      symbol is targeted above 24% (just under the 25% weight cap).
//   4. Guards drawdown: past an 8% peak-to-current equity drawdown target
//      exposure is cut to 60%, past 14% to 30% of that again. A single name
//      down more than 12% from its holding peak with a clearly negative
//      trend score is exited outright and cooled down for 24 bars.
//   5. Respects settlement: sell proceeds cannot fund a buy in the same
//      reply, so buys that cash-on-hand could not cover are retried once on
//      the next batch from the same targets.
//
// Deterministic: no clock, no randomness, no environment, no network. Only
// bars already received are used (orders fill at the next bar's open), and
// missing or flat bars simply leave a symbol's history unchanged.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string }
interface Fill { status: string }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const OPEN_EXPOSURE = 0.92;
const MIN_EXPOSURE = 0.45;
const MAX_EXPOSURE = 0.98;
const MAX_WEIGHT = 0.24;
const REBALANCE_EVERY = 12;
const HYSTERESIS = 0.035;
const SOFTMAX_TEMP = 0.6;
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 600;

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let minNotional = 1_000_000n;
let maxOrders = 16;
let warmupBars = 0;

const closes = new Map<string, number[]>(); // float closes, oldest first
const latestClose = new Map<string, bigint>(); // raw close at price_scale
const holdingPeak = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let cash = 0n;
let equity = 0n;
let positions = new Map<string, bigint>();
let tradableIndex = -1; // counts batches we may trade on (warm-up excluded)
let opened = false;
let filledTrades = 0;
let equityPeak = 0;
let pendingBuys: Map<string, number> | null = null; // symbol -> target weight

function info(symbol: string): SymbolInfo | undefined {
  return symbols.find((s) => s.symbol === symbol);
}

function positionValue(symbol: string): bigint {
  const s = info(symbol);
  const qty = positions.get(symbol) ?? 0n;
  const close = latestClose.get(symbol);
  if (!s || qty === 0n || close === undefined) return 0n;
  return (qty * close * 10n ** BigInt(quoteScale)) / 10n ** BigInt(s.qty_scale + s.price_scale);
}

function weightOf(symbol: string): number {
  if (equity <= 0n) return 0;
  return Number(positionValue(symbol)) / Number(equity);
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0] ?? 0;
  for (let i = 1; i < values.length; i++) e += k * ((values[i] ?? e) - e);
  return e;
}

// Volatility-normalised trend score; 0 when history is too short or flat.
function trendScore(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 13) return 0;
  const last = h[h.length - 1] ?? 0;
  if (!(last > 0)) return 0;
  const mom12 = Math.log(last / (h[h.length - 13] ?? last));
  const mom24 = h.length > 24 ? Math.log(last / (h[h.length - 25] ?? last)) : mom12;
  const trend = Math.log(ema(h, 6) / ema(h, 18));
  let sq = 0;
  let n = 0;
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    const prev = h[i - 1] ?? 0;
    const cur = h[i] ?? 0;
    if (prev > 0 && cur > 0) {
      const r = Math.log(cur / prev);
      sq += r * r;
      n++;
    }
  }
  const vol = n > 0 ? Math.sqrt(sq / n) : 0.005;
  const raw = (0.9 * mom12 + 0.6 * mom24 + 1.2 * trend) / Math.max(vol, 0.002);
  return Math.max(-4, Math.min(4, raw));
}

function targetWeights(): Map<string, number> {
  const scores = new Map<string, number>();
  for (const s of symbols) scores.set(s.symbol, trendScore(s.symbol));
  const breadth = symbols.filter((s) => (scores.get(s.symbol) ?? 0) > 0).length / Math.max(1, symbols.length);
  let exposure = MIN_EXPOSURE + (MAX_EXPOSURE - MIN_EXPOSURE) * breadth;
  const eq = Number(equity);
  if (equityPeak > 0 && eq > 0) {
    const drawdown = 1 - eq / equityPeak;
    if (drawdown > 0.14) exposure *= 0.3;
    else if (drawdown > 0.08) exposure *= 0.6;
  }
  const raw = new Map<string, number>();
  let total = 0;
  for (const s of symbols) {
    const cooled = tradableIndex < (cooldownUntil.get(s.symbol) ?? -1);
    const w = cooled || !latestClose.has(s.symbol)
      ? 0
      : Math.exp(Math.max(-3, Math.min(3, (scores.get(s.symbol) ?? 0) / SOFTMAX_TEMP)));
    raw.set(s.symbol, w);
    total += w;
  }
  const targets = new Map<string, number>();
  for (const s of symbols) {
    targets.set(s.symbol, total > 0 ? Math.min(MAX_WEIGHT, (exposure * (raw.get(s.symbol) ?? 0)) / total) : 0);
  }
  return targets;
}

let orderCounter = 0;
function buyOrder(symbol: string, notional: bigint): Order {
  return {
    side: 'buy', client_id: `b${++orderCounter}`, symbol,
    notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}
function sellOrder(symbol: string, qty: bigint): Order {
  return {
    side: 'sell', client_id: `s${++orderCounter}`, symbol,
    qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

// Sell `fraction` (0..1) of the held quantity, rounded down, never dust.
function sellFraction(symbol: string, fraction: number): Order | null {
  const qty = positions.get(symbol) ?? 0n;
  if (qty <= 0n) return null;
  const sellQty = fraction >= 0.999 ? qty : (qty * BigInt(Math.floor(fraction * 10_000))) / 10_000n;
  if (sellQty <= 0n) return null;
  return sellOrder(symbol, sellQty);
}

function openingOrders(): Order[] {
  const priced = symbols.filter((s) => latestClose.has(s.symbol));
  if (priced.length === 0) return [];
  opened = true;
  const each = Math.min(OPEN_EXPOSURE / priced.length, MAX_WEIGHT);
  const notional = (equity * BigInt(Math.floor(each * 10_000))) / 10_000n;
  if (notional < minNotional) return [];
  const orders: Order[] = [];
  let budget = cash;
  for (const s of priced) {
    if (orders.length >= maxOrders) break;
    const spend = notional < budget ? notional : budget;
    if (spend < minNotional) continue;
    orders.push(buyOrder(s.symbol, spend));
    budget -= spend;
  }
  return orders;
}

function rebalanceOrders(hysteresis: number): Order[] {
  const targets = targetWeights();
  const orders: Order[] = [];
  const deferred = new Map<string, number>();
  // Sells first so the reply reads exit-then-enter; buys are sized against
  // cash on hand only, since sell proceeds settle a bar later.
  for (const s of symbols) {
    const target = targets.get(s.symbol) ?? 0;
    const current = weightOf(s.symbol);
    if (current - target > hysteresis && current > 0) {
      const order = sellFraction(s.symbol, Math.min(1, (current - target) / current));
      if (order) orders.push(order);
    }
  }
  let budget = cash;
  for (const s of symbols) {
    if (orders.length >= maxOrders) break;
    const target = targets.get(s.symbol) ?? 0;
    const current = weightOf(s.symbol);
    if (target - current <= hysteresis) continue;
    const wanted = (equity * BigInt(Math.floor((target - current) * 10_000))) / 10_000n;
    const spend = wanted < budget ? wanted : budget;
    if (spend < minNotional) {
      if (wanted >= minNotional) deferred.set(s.symbol, target);
      continue;
    }
    orders.push(buyOrder(s.symbol, spend));
    budget -= spend;
    if (spend < wanted) deferred.set(s.symbol, target);
  }
  pendingBuys = deferred.size > 0 ? deferred : null;
  return orders.slice(0, maxOrders);
}

// One retry of last rebalance's cash-starved buys, now that sells settled.
function pendingOrders(): Order[] {
  if (!pendingBuys) return [];
  const targets = pendingBuys;
  pendingBuys = null;
  const orders: Order[] = [];
  let budget = cash;
  for (const s of symbols) {
    if (orders.length >= maxOrders) break;
    const target = targets.get(s.symbol);
    if (target === undefined) continue;
    const gap = target - weightOf(s.symbol);
    if (gap <= 0.01) continue;
    const wanted = (equity * BigInt(Math.floor(gap * 10_000))) / 10_000n;
    const spend = wanted < budget ? wanted : budget;
    if (spend < minNotional) continue;
    orders.push(buyOrder(s.symbol, spend));
    budget -= spend;
  }
  return orders;
}

// Catastrophic single-name exit, checked every bar once history exists.
function disasterOrders(): Order[] {
  const orders: Order[] = [];
  for (const s of symbols) {
    const qty = positions.get(s.symbol) ?? 0n;
    const h = closes.get(s.symbol) ?? [];
    const last = h[h.length - 1];
    if (qty <= 0n || last === undefined || h.length < 13) continue;
    const peak = Math.max(holdingPeak.get(s.symbol) ?? last, last);
    holdingPeak.set(s.symbol, peak);
    if (last < peak * 0.88 && trendScore(s.symbol) < -0.5) {
      const order = sellFraction(s.symbol, 1);
      if (order) {
        orders.push(order);
        cooldownUntil.set(s.symbol, tradableIndex + 24);
        holdingPeak.set(s.symbol, last);
      }
    }
  }
  return orders;
}

function decide(seq: number): Order[] {
  if (seq < warmupBars) return [];
  tradableIndex++;
  const eq = Number(equity);
  if (eq > equityPeak) equityPeak = eq;
  if (!opened) return openingOrders();
  const disaster = disasterOrders();
  if (tradableIndex > 0 && tradableIndex % REBALANCE_EVERY === 0) {
    // A disaster exit on a rebalance bar must not skip the whole rebalance:
    // the exited symbol is already cooled down, so its target is zero and
    // the remaining orders can ride in the same reply.
    const exited = new Set(disaster.map((o) => o.symbol));
    const rest = rebalanceOrders(HYSTERESIS).filter((o) => !exited.has(o.symbol));
    return [...disaster, ...rest].slice(0, maxOrders);
  }
  if (disaster.length > 0) return disaster.slice(0, maxOrders);
  // Guardrail insurance: if fills so far are under the 8-trade minimum late
  // in a typical window, do one fine-grained rebalance to bank trades.
  if (tradableIndex === 48 && filledTrades < 8) return rebalanceOrders(0.005);
  return pendingOrders();
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as SymbolInfo[];
    const capital = msg.capital as { quote_scale: number; quote_units: string };
    quoteScale = capital.quote_scale;
    equity = BigInt(capital.quote_units);
    cash = equity;
    const caps = msg.caps as { max_orders_per_bar: number };
    maxOrders = caps.max_orders_per_bar;
    const fees = msg.fees as { min_notional_quote_units: string };
    minNotional = BigInt(fees.min_notional_quote_units);
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    for (const bar of msg.bars as Bar[]) {
      const s = info(bar.symbol);
      if (!s) continue;
      const raw = BigInt(bar.c);
      if (raw <= 0n) continue;
      latestClose.set(bar.symbol, raw);
      const price = Number(raw) / 10 ** s.price_scale;
      const h = closes.get(bar.symbol) ?? [];
      h.push(price);
      if (h.length > 96) h.shift();
      closes.set(bar.symbol, h);
    }
    for (const fill of msg.fills as Fill[]) {
      if (fill.status === 'filled') filledTrades++;
    }
    const account = msg.account as { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
    cash = BigInt(account.cash_quote_units);
    equity = BigInt(account.equity_quote_units);
    positions = new Map(account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
    const orders = decide(seq);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
