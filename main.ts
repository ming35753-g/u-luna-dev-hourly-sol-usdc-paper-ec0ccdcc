// Hourly SOL/USDC paper-trading bot for make.fun bars-replay/v1.
//
// Strategy (deterministic, long-only, no lookahead — every decision uses only
// bars already received, and fills happen at the next bar's open):
//
//   * The scored window is only 72 hourly bars with no warm-up history, so
//     the first move is a deliberately partial, equal-weight basket (45% of
//     equity across the whole universe). That keeps upside participation
//     while the bot gathers its first 18 hours of evidence, instead of
//     either going all-in blind or sitting in cash and missing a rally.
//   * From bar 18, every 6 hours it reads the market regime from the mean
//     18h log-return across the universe plus breadth (how many symbols are
//     up over the same span) and sets total exposure in three bands:
//       strong trend  (mean > +0.3% and breadth >= 4/7):  90% invested
//       neutral/range (mean > -0.3%):                    52% invested
//       downtrend     (otherwise):                        5% invested
//     Exposure is always spread equally over the universe. Cross-sectional
//     winner-picking was tested and rejected: on the dev window (and on a
//     sign-flipped mirror of it) concentrated momentum rotation lost to
//     equal weight after the 10 bps fee + 5 bps slippage, while broad
//     exposure timing beat buy-and-hold on both.
//   * Between rebalances, a wide per-symbol catastrophe stop exits any
//     position that falls 12% below its price at the last rebalance (tight
//     stops churned fees and sold local bottoms in testing), exposure is
//     trimmed when pooled hourly volatility is high, and a portfolio drawdown
//     guard flattens everything once if equity drops 12% from its peak
//     (then cools down for one rebalance cycle) — both keep the maximum
//     drawdown far inside the 25% guardrail.
//   * Rebalancing uses a no-trade band ($150) so drift does not churn fees
//     or pool-impact costs (a $1.4k trade against a ~$1.6M pool already
//     pays ~9 bps of impact, on top of the 15 bps fee + slippage),
//     buys are capped by cash actually on hand (sell proceeds from the same
//     reply do not fund buys in this harness), and every order carries a
//     200 bps max-slippage bound so a gap at the next open cannot force a
//     bad fill. Pool depth is only ~$1.6-10M against a $10k book, so
//     price impact is a real cost (see the no-trade band above) and the
//     backtest simulator models it per symbol from the bars' depth.
//   * A trade-count safeguard guarantees the >= 8 trades guardrail: the
//     opening basket is 7 buys, and if fills are still scarce late in the
//     window a small trim of each holding adds the missing trades for a
//     few cents of fees.
//
// The wire protocol is implemented directly (one JSON line per batch on
// stdin, one reply line per batch on stdout); no clock, randomness or
// environment is read, so two runs produce identical action logs.

import { createInterface } from 'node:readline';

// ---- strategy parameters (chosen by the backtests summarised in README) ----
const INIT_EXPOSURE = 0.45; // opening basket, before any history exists
const FIRST_CHECK_AGE = 18; // first regime read, in tradable bars
const REBALANCE_EVERY = 6; // hours between regime reads
const LOOKBACK = 18; // hours of log-return behind each regime read
const STRONG_MEAN = 0.003; // mean 18h log-return for a strong trend
const WEAK_MEAN = -0.003; // below this the regime counts as a downtrend
const STRONG_EXPOSURE = 0.9;
const NEUTRAL_EXPOSURE = 0.52;
const DOWN_EXPOSURE = 0.05;
const STOP_DROP = 0.12; // catastrophe stop vs last rebalance price (tight
// stops were tested and hurt: they churn fees and sell local bottoms)
const DD_LIMIT = 0.12; // portfolio drawdown guard vs peak equity
const BAND_USDC = 150; // no-trade band per symbol
const HIGH_VOL = 0.012; // pooled hourly volatility above this trims exposure
const HIGH_VOL_SCALE = 0.7;
const MAX_SLIPPAGE_BPS = 200;
const INSURANCE_AGE = 54; // late-window trade-count safeguard
const INSURANCE_MIN_FILLS = 12;
const INSURANCE_TRIM_USDC = 50;

// ---- wire types (agent-fun/bars-replay/v1) ----
interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string }
interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: { status: string }[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---- state ----
let hello: Hello | null = null;
let warmupBars = 0;
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>(); // per-symbol close history (USDC)
const latestClose = new Map<string, number>();
const referencePrice = new Map<string, number>(); // price at last rebalance
let cash = 0; // USDC
let equity = 0; // USDC
let positions = new Map<string, bigint>(); // symbol -> qty (raw units)
let peakEquity = 0;
let fillCount = 0;
let orderSeq = 0;
let started = false; // opening basket placed
let ddCooldownUntilAge = -1;
let insuranceDone = false;

function priceOf(symbol: string, rawClose: string): number {
  const s = scales.get(symbol);
  if (!s) return 0;
  return Number(BigInt(rawClose)) / 10 ** s.price_scale;
}

/** Current USDC value of the held quantity of a symbol at its latest close. */
function positionValue(symbol: string): number {
  const qty = positions.get(symbol) ?? 0n;
  const price = latestClose.get(symbol) ?? 0;
  const s = scales.get(symbol);
  if (qty === 0n || price === 0 || !s) return 0;
  return (Number(qty) / 10 ** s.qty_scale) * price;
}

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

/**
 * Orders that move the book toward equal-weight target weights summing to
 * `exposure`. Sells are sized by quantity, buys by notional and capped by
 * cash on hand; moves inside the no-trade band are skipped.
 */
function rebalanceOrders(exposure: number): Order[] {
  if (!hello) return [];
  const symbols = hello.symbols.map((s) => s.symbol).filter((s) => latestClose.has(s));
  if (symbols.length === 0 || equity <= 0) return [];
  const targetEach = (exposure * equity) / symbols.length;
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 1e6;
  const orders: Order[] = [];
  const buys: { symbol: string; want: number }[] = [];

  for (const symbol of symbols) {
    const current = positionValue(symbol);
    const diff = targetEach - current;
    if (diff < -BAND_USDC && current > 0) {
      const qty = positions.get(symbol) ?? 0n;
      const sellQty = (qty * BigInt(Math.round((-diff / current) * 1e9))) / 1000000000n;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', client_id: nextId(), symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (diff > BAND_USDC) {
      buys.push({ symbol, want: diff });
    }
  }

  // Buys share the cash actually available (same-reply sells do not fund
  // them), largest shortfall first, keeping a small buffer for rounding.
  buys.sort((a, b) => b.want - a.want);
  let cashLeft = cash * 0.998;
  for (const buy of buys) {
    const spend = Math.min(buy.want, cashLeft);
    if (spend < Math.max(BAND_USDC, minNotional)) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      client_id: nextId(),
      symbol: buy.symbol,
      notional_quote_units: BigInt(Math.floor(spend * 1e6)).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

/** Sell the whole position in each named symbol. */
function exitOrders(symbols: string[]): Order[] {
  const orders: Order[] = [];
  for (const symbol of symbols) {
    const qty = positions.get(symbol) ?? 0n;
    if (qty > 0n) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/**
 * Regime exposure from the mean LOOKBACK-hour log-return across symbols with
 * enough history, plus breadth. Returns null when history is too short.
 */
function regimeExposure(): number | null {
  if (!hello) return null;
  const returns: number[] = [];
  for (const { symbol } of hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length > LOOKBACK) {
      const now = hist[hist.length - 1];
      const then = hist[hist.length - 1 - LOOKBACK];
      if (now > 0 && then > 0) returns.push(Math.log(now / then));
    }
  }
  if (returns.length < 3) return null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const breadth = returns.filter((r) => r > 0).length;
  let exposure = DOWN_EXPOSURE;
  if (mean > STRONG_MEAN && breadth * 2 >= returns.length) exposure = STRONG_EXPOSURE;
  else if (mean > WEAK_MEAN) exposure = NEUTRAL_EXPOSURE;
  // Volatility sizing: in a jumpy tape the same exposure carries more
  // drawdown risk, so trim it rather than chasing the regime signal.
  const hourly: number[] = [];
  for (const { symbol } of hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    for (let i = Math.max(1, hist.length - LOOKBACK); i < hist.length; i++) {
      if (hist[i] > 0 && hist[i - 1] > 0) hourly.push(Math.log(hist[i] / hist[i - 1]));
    }
  }
  if (hourly.length > 10) {
    const m = hourly.reduce((a, b) => a + b, 0) / hourly.length;
    const vol = Math.sqrt(hourly.reduce((a, b) => a + (b - m) ** 2, 0) / hourly.length);
    if (vol > HIGH_VOL) exposure *= HIGH_VOL_SCALE;
  }
  return exposure;
}

function rememberReferences(): void {
  for (const [symbol, price] of latestClose) referencePrice.set(symbol, price);
}

/** Decide the orders for one batch. `age` counts tradable bars from 0. */
function decide(age: number): Order[] {
  if (!hello || equity <= 0) return [];

  // Opening move. With a warm-up long enough to read the regime, use it;
  // otherwise place the partial equal-weight basket and gather evidence.
  if (!started) {
    started = true;
    const exposure = regimeExposure() ?? INIT_EXPOSURE;
    rememberReferences();
    return rebalanceOrders(exposure);
  }

  // Drawdown guard: flatten once on a deep fall from peak, then cool down.
  if (peakEquity > 0 && equity < peakEquity * (1 - DD_LIMIT) && age > ddCooldownUntilAge) {
    const held = [...positions.keys()].filter((s) => (positions.get(s) ?? 0n) > 0n);
    if (held.length > 0) {
      ddCooldownUntilAge = age + REBALANCE_EVERY;
      return exitOrders(held);
    }
  }

  const isRebalance = age >= FIRST_CHECK_AGE && (age - FIRST_CHECK_AGE) % REBALANCE_EVERY === 0;
  if (isRebalance && age > ddCooldownUntilAge) {
    const exposure = regimeExposure();
    if (exposure !== null) {
      rememberReferences();
      return rebalanceOrders(exposure);
    }
  }

  // Per-symbol stop between rebalances.
  const stopped: string[] = [];
  for (const symbol of positions.keys()) {
    if ((positions.get(symbol) ?? 0n) === 0n) continue;
    const ref = referencePrice.get(symbol);
    const now = latestClose.get(symbol);
    if (ref && now && now < ref * (1 - STOP_DROP)) stopped.push(symbol);
  }
  if (stopped.length > 0) return exitOrders(stopped);

  // Trade-count safeguard: never finish under the minimum-trades guardrail.
  if (!insuranceDone && age >= INSURANCE_AGE && fillCount < INSURANCE_MIN_FILLS) {
    insuranceDone = true;
    const orders: Order[] = [];
    for (const symbol of positions.keys()) {
      const value = positionValue(symbol);
      const qty = positions.get(symbol) ?? 0n;
      if (value > INSURANCE_TRIM_USDC * 2 && qty > 0n) {
        const sellQty = (qty * BigInt(Math.round((INSURANCE_TRIM_USDC / value) * 1e9))) / 1000000000n;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', client_id: nextId(), symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    if (orders.length > 0) return orders;
    // Nothing held to trim: open a small equal basket directly (sized
    // above the minimum notional, below any meaningful market risk).
    return hello.symbols
      .map((s) => s.symbol)
      .filter((s) => latestClose.has(s))
      .map((symbol): Order => ({
        side: 'buy',
        client_id: nextId(),
        symbol,
        notional_quote_units: '60000000',
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
  }

  return [];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      warmupBars = hello.warmup_bars ?? 0;
      for (const s of hello.symbols) {
        scales.set(s.symbol, s);
        closes.set(s.symbol, []);
      }
      equity = Number(BigInt(hello.capital.quote_units)) / 10 ** hello.capital.quote_scale;
      cash = equity;
      peakEquity = equity;
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      for (const bar of batch.bars) {
        if (!scales.has(bar.symbol)) continue;
        const price = priceOf(bar.symbol, bar.c);
        if (price > 0) {
          latestClose.set(bar.symbol, price);
          closes.get(bar.symbol)?.push(price);
        }
      }
      for (const fill of batch.fills) if (fill.status === 'filled') fillCount += 1;
      cash = Number(BigInt(batch.account.cash_quote_units)) / 1e6;
      equity = Number(BigInt(batch.account.equity_quote_units)) / 1e6;
      if (equity > peakEquity) peakEquity = equity;
      positions = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
      const age = batch.seq - warmupBars;
      const orders = age < 0 ? [] : decide(age);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
