// BTC race bot for make.fun's btc-race-24h-20261130-0200.
// Trades Coinbase Wrapped BTC (CBBTC) on 1-minute on-chain bars, long only, $1,000 paper.
//
// Strategy — slow trend with a hysteresis band ("DualSMA"):
//   Keep the 120-bar (2-hour) simple moving average of closes. Buy the whole cash
//   balance when the latest close is more than 0.5% ABOVE that average (a confirmed
//   uptrend, not noise), and sell the whole position when the latest close falls
//   more than 0.5% BELOW it (the trend has turned). The 0.5% band on both sides is
//   what keeps it from whipsawing in a flat, choppy market: a 1-minute wiggle never
//   trips it, so it only trades when a multi-hour move is really under way, and it
//   holds that move for hours instead of flipping every few bars.
//
// Why this shape: on the published 24-hour dev window the price ends almost flat
// (+0.15%) but swings ~4% peak to trough in multi-hour waves. Buying the dips and
// selling the rallies on a fast signal loses to fees (a full round trip costs
// ~26 bps once price impact on a ~$600k pool is counted); riding the one big
// uptrend — buying after the midday bottom as the recovery confirms, selling near
// the evening top — nets about +$18 after all costs. The same 0.5% band is
// profitable for every lookback from 60 to 240 bars on that window, so it is a
// broad region, not a knife-edge fit.
//
// Protocol (agent-fun/bars-replay/v1), implemented here from scratch, no vendor
// code: the harness sends one JSON line per batch on stdin (hello, then batches,
// then done) and the bot answers each batch with exactly one reply line on
// stdout. Orders decided on bar k fill at bar k+1's open, charged 4 bps fee and
// 2 bps slippage plus constant-product impact against that bar's pool depth, so
// size matters — but with a single position and a multi-hour hold, deploying the
// whole balance on a confirmed trend beats splitting it into small pieces.
// Everything is a pure function of the bars: no clock, no environment, no
// randomness, so two runs on the same data produce identical orders.

import { createInterface } from "node:readline";

// --- protocol constants -------------------------------------------------
const PROTOCOL = "agent-fun/bars-replay/v1";
const SYMBOL = "CBBTC";
const LOOKBACK = 120; // bars in the moving average (2 hours of 1-minute bars)
const BAND_BPS = 50; // 0.5% hysteresis, in basis points
const MAX_SLIPPAGE_BPS = 1000; // 10%: wide enough never to bind on a 1-minute move, tight enough to refuse an absurd gap fill
const MIN_NOTIONAL = 1_000_000n; // $1 in quote units; the harness refuses smaller buys

// --- wire shapes (only the fields this bot reads) ------------------------
interface Bar {
  symbol: string;
  o: string;
  h: string;
  l: string;
  c: string;
  o_depth: string[];
  c_depth: string[];
}
interface Position {
  symbol: string;
  qty: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
interface BatchMsg {
  type: "batch";
  seq: number;
  bars: Bar[];
  account: Account;
}

// --- state ---------------------------------------------------------------
const closes: bigint[] = []; // every CBBTC close so far, in price units
let rollingSum = 0n; // sum of the last LOOKBACK closes
let cash = 0n; // quote units (micro-USDC)
let heldQty = 0n; // CBBTC units at qty scale
let warmupBars = 0;
let nextClientId = 1;

function sma(): bigint | null {
  if (closes.length < LOOKBACK) return null;
  return rollingSum / BigInt(LOOKBACK);
}

/** Decide this batch's orders. Returns [] when there is nothing to do. */
function decide(seq: number): object[] {
  if (seq < warmupBars) return []; // warm-up bars: any order is rejected
  const avg = sma();
  if (avg === null) return []; // not enough history yet
  const close = closes[closes.length - 1];
  // Buy when close > avg * (1 + BAND_BPS/10000), compared exactly in integers:
  // close * LOOKBACK * 10000 > rollingSum * (10000 + BAND_BPS).
  const buyLine = rollingSum * BigInt(10000 + BAND_BPS);
  // Sell when close < avg * (1 - BAND_BPS/10000):
  // close * LOOKBACK * 10000 < rollingSum * (10000 - BAND_BPS).
  const sellLine = rollingSum * BigInt(10000 - BAND_BPS);
  const scaled = close * BigInt(LOOKBACK) * 10000n;

  if (heldQty === 0n) {
    if (scaled > buyLine && cash >= MIN_NOTIONAL) {
      const id = `o${nextClientId++}`;
      return [
        {
          side: "buy",
          client_id: id,
          symbol: SYMBOL,
          notional_quote_units: cash.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  }
  if (scaled < sellLine) {
    const id = `o${nextClientId++}`;
    return [
      {
        side: "sell",
        client_id: id,
        symbol: SYMBOL,
        qty: heldQty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }
  return [];
}

/** Fold a batch's bars and account into state. */
function applyBatch(batch: BatchMsg): void {
  for (const bar of batch.bars) {
    if (bar.symbol !== SYMBOL) continue;
    // Defensive: a malformed close (missing, non-numeric, negative) must never
    // crash the bot mid-race — BigInt() throws on it, and a crash forfeits every
    // bar after it. Skip the bar and keep the last good state instead.
    if (typeof bar.c !== "string" || !/^\d+$/.test(bar.c)) continue;
    const c = BigInt(bar.c);
    closes.push(c);
    rollingSum += c;
    if (closes.length > LOOKBACK) rollingSum -= closes[closes.length - 1 - LOOKBACK];
  }
  cash = BigInt(batch.account.cash_quote_units);
  heldQty = 0n;
  for (const p of batch.account.positions) {
    if (p.symbol === SYMBOL) heldQty = BigInt(p.qty);
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      const hello = msg as unknown as {
        protocol: string;
        capital: { quote_units: string };
        warmup_bars?: number;
      };
      if (hello.protocol !== PROTOCOL) {
        throw new Error(`harness speaks ${hello.protocol}; this bot speaks ${PROTOCOL}`);
      }
      cash = BigInt(hello.capital.quote_units);
      warmupBars = hello.warmup_bars ?? 0;
      continue;
    }
    if (msg.type === "batch") {
      const batch = msg as unknown as BatchMsg;
      applyBatch(batch);
      const orders = decide(batch.seq);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
      continue;
    }
    if (msg.type === "done") {
      break;
    }
    throw new Error(`unknown message type ${String(msg.type)}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
