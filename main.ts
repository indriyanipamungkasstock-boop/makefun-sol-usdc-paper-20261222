// Hourly SOL/USDC paper-trading bot — cross-sectional momentum with a trend filter.
//
// Idea (one paragraph in the README): every 12 hourly bars, rank the universe by its
// trailing 12-bar return and hold the top 3, but only symbols whose return is positive
// AND whose close sits above its own trailing 12-bar average — otherwise the bot holds
// cash. Positions are equal-weighted, capped at 25% of equity each, and are only
// rotated at the 12-bar rebalance; nothing is traded between rebalances. Long only,
// no leverage, no shorts. The rules use exact integer (bigint) arithmetic on the raw
// price units, so the same bars always produce the same orders.
//
// Wire protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// The bot reads hello / batch / done lines and answers every batch with exactly one
// reply echoing its seq. Orders decided on bar k fill at bar k+1's open, so a rebalance
// that sells anything sends its buys on the next batch, once the proceeds have landed.
//
// This file speaks the protocol directly (node:readline only) and ships no vendor
// code: every line here was written for this entry.

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
/** Trailing return lookback, in bars. */
const LOOKBACK_BARS = 12;
/** Rebalance every this many bars. */
const REBALANCE_EVERY = 12;
/** Most symbols held at once (fewer than half the 7-symbol universe, so it rotates). */
const TOP_N = 3;
/** Trend filter: the close must sit above the mean of the last this many closes. */
const TREND_BARS = 12;
/** Slippage cap left wide open: a fill at a gapped open still executes. */
const MAX_SLIPPAGE_BPS = 10_000;
const BPS = 10_000n;

type U64 = string;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number;
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}
interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}
interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}
interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}
interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

/** Write one line to stdout, waiting for the drain when the buffer fills. */
function writeLine(text: string): Promise<void> {
  return new Promise<void>((resolve) => {
    if (process.stdout.write(`${text}\n`)) resolve();
    else process.stdout.once('drain', resolve);
  });
}

async function main(): Promise<void> {
  let hello: Hello | null = null;
  /** Each symbol's latest close as of every batch so far (null before its first bar). */
  const history = new Map<string, (bigint | null)[]>();
  /** Latest close per symbol, carried forward across batches without a bar. */
  const latest = new Map<string, bigint>();
  /** Cash, equity and held quantities, from the latest account. */
  let cash = 0n;
  let equity = 0n;
  const positions = new Map<string, bigint>();
  /** First rebalance bar: needs LOOKBACK_BARS of history, and never inside the warm-up. */
  let nextRebalance = LOOKBACK_BARS;
  /** Symbols to buy on this batch, chosen on the rebalance bar before it. */
  let entering: string[] | null = null;
  let orderNo = 1;

  const slots = (): number =>
    Math.min(TOP_N, hello!.caps.max_open_positions, hello!.caps.max_orders_per_bar);

  /** The target symbols as of batch `seq`: positive 12-bar return, above their 12-bar mean. */
  function target(seq: number): string[] {
    const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
    for (const { symbol } of hello!.symbols) {
      const closes = history.get(symbol)!;
      const now = closes[seq];
      const then = closes[seq - LOOKBACK_BARS];
      if (now === null || now === undefined || then === null || then === undefined) continue;
      if (now <= then) continue; // momentum must be positive
      // Above the trailing TREND_BARS mean: TREND_BARS * now > sum of the last TREND_BARS closes.
      let sum = 0n;
      let ok = true;
      for (let i = seq - TREND_BARS + 1; i <= seq; i++) {
        const c = closes[i];
        if (c === null || c === undefined) {
          ok = false;
          break;
        }
        sum += c;
      }
      if (!ok || BigInt(TREND_BARS) * now <= sum) continue;
      ranked.push({ symbol, now, then });
    }
    // now_a / then_a > now_b / then_b, exactly; sort is stable, so ties keep universe order.
    ranked.sort((a, b) => {
      const l = a.now * b.then;
      const r = b.now * a.then;
      return l > r ? -1 : l < r ? 1 : 0;
    });
    return ranked.slice(0, slots()).map((x) => x.symbol);
  }

  function buys(symbols: readonly string[]): Order[] {
    const { caps, fees } = hello!;
    const room = slots() - positions.size;
    const coming = symbols.filter((s) => !positions.has(s) && latest.has(s)).slice(0, room > 0 ? room : 0);
    if (coming.length === 0) return [];
    const even = cash / BigInt(coming.length);
    const byWeight = (BigInt(caps.max_weight_bps) * equity) / BPS;
    const slice = even < byWeight ? even : byWeight;
    if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
    return coming.map((symbol) => ({
      side: 'buy' as const,
      client_id: `o${orderNo++}`,
      symbol,
      notional_quote_units: slice.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
  }

  function onBatch(batch: Batch): Order[] {
    for (const bar of batch.bars) latest.set(bar.symbol, BigInt(bar.c));
    for (const { symbol } of hello!.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(latest.has(symbol) ? latest.get(symbol)! : null);
      history.set(symbol, closes);
    }
    cash = BigInt(batch.account.cash_quote_units);
    equity = BigInt(batch.account.equity_quote_units);
    positions.clear();
    for (const p of batch.account.positions) positions.set(p.symbol, BigInt(p.qty));

    if (entering !== null) {
      const orders = buys(entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_EVERY;
    const want = target(batch.seq);
    const sells: Order[] = [...positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, qty]) => ({
        side: 'sell' as const,
        client_id: `o${orderNo++}`,
        symbol,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    if (sells.length === 0) return buys(want);
    // A sell's proceeds land at the next open and never fund a buy of the same reply.
    entering = want;
    return sells;
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sawDone = false;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === 'hello') {
      if (msg.protocol !== PROTOCOL) throw new Error(`harness speaks ${msg.protocol}, this bot speaks ${PROTOCOL}`);
      hello = msg;
      cash = BigInt(msg.capital.quote_units);
      equity = cash;
      nextRebalance = Math.max(LOOKBACK_BARS, msg.warmup_bars ?? 0);
    } else if (msg.type === 'batch') {
      if (hello === null) throw new Error('batch before hello');
      const orders = onBatch(msg);
      if (orders.length > hello.caps.max_orders_per_bar) {
        throw new Error(`batch ${msg.seq}: ${orders.length} orders, over the cap ${hello.caps.max_orders_per_bar}`);
      }
      await writeLine(JSON.stringify({ type: 'reply', seq: msg.seq, orders }));
    } else if (msg.type === 'done') {
      sawDone = true;
      break;
    } else {
      throw new Error(`unknown message type ${(msg as { type: unknown }).type}`);
    }
  }
  lines.close();
  process.stdin.destroy();
  if (!sawDone) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
