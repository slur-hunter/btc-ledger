// BTC Ledger bot: 12-hour trend-following with drawdown control.
//
// Strategy (see STRATEGY.md for the full reasoning):
//   - Per asset (ETH, SOL, RAY vs BTC), track the last 48 closes.
//   - BUY 25% of total holdings when the 48-candle (12h) return exceeds +2%,
//     or 40% when it exceeds +4% (strong trend). At most one open position per asset.
//   - SELL 100% when the 48-candle return falls below -0.8% (trend reversal),
//     or when the price falls 3% below the position's peak close (trailing stop).
//   - Portfolio drawdown guard: if total holdings fall 5% below their running peak,
//     sell everything and stay flat until holdings recover to the peak.
//   - After any sell, wait 8 steps (2h) before re-buying that asset.
//   - Deterministic: no randomness, no wall-clock, no network. All prices BigInt.
//
// The bot mirrors the replay's ledger exactly so it can size orders and run the
// guard from its own balances: BTC starts at 1e12 pBTC; a buy decided on a line
// fills at the next candle's open (qty = floor(afterFee(spend) * 1e12 / open));
// a sell fills the same way (proceeds = floor(value(qty, open) * 9970 / 10000)).
// A pending order settles when the asset's next line arrives (its t is exactly
// one step after the decision's t); an order decided on the last step never fills.
// Equity = BTC balance + sum of positions at their latest closes (no fee).
//
// The protocol (agent-fun/btc-ledger/v1): one JSON line in per candle, exactly one
// JSON decision out per line, read until stdin ends, then exit. Nothing else.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

// Strategy parameters (fitted on the practice window, chosen on a plateau).
const L = 48; // lookback in candles (12h)
const ENTRY_THR_NUM = 2n; // +2% over L candles (as a fraction: 2/100)
const ENTRY_THR_DEN = 100n;
const BOOST_THR_NUM = 4n; // +4% -> bigger size
const BOOST_THR_DEN = 100n;
const BASE_PCT = 25;
const BOOST_PCT = 40;
const EXIT_THR_NUM = -8n; // -0.8% over L candles
const EXIT_THR_DEN = 1000n;
const STOP_NUM = 3n; // 3% below the position's peak close
const STOP_DEN = 100n;
const GUARD_NUM = 5n; // 5% below the equity peak
const GUARD_DEN = 100n;
const COOL_STEPS = 8;
const GUARD_COOL_STEPS = 12;

const HOLD = '{"action":"hold"}\n';

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

interface AssetState {
  closes: bigint[]; // last L+1 closes (oldest first)
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number; spendOrQty: bigint } | null;
  peakClose: bigint | null; // peak close since the position opened
  coolUntil: number; // step index; no re-buy before this
  qty: bigint;
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let latest = new Map<string, bigint>();
let step = -1; // increments when a new step starts (first line of a step)
let lastT = -1;
let eqPeak = START_PBTC;
let flatUntil = -1;
let guardOn = false;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], held: false, pending: null, peakClose: null, coolUntil: -1, qty: 0n };
    assets.set(asset, s);
  }
  return s;
}

function equity(): bigint {
  let e = btc;
  for (const [a, s] of assets) {
    if (s.qty > 0n) e += value(s.qty, latest.get(a)!);
  }
  return e;
}

/** Settle a pending order for this asset at this candle's open (the fill). */
function settle(s: AssetState, cd: { open: bigint }): void {
  if (s.pending === null) return;
  const p = s.pending;
  s.pending = null;
  if (p.side === 'buy') {
    const q = (afterFee(p.spendOrQty) * PBTC) / cd.open;
    if (q === 0n) return; // zero_qty: rejected, no BTC moves
    btc -= p.spendOrQty;
    s.qty += q;
  } else {
    const gross = value(p.spendOrQty, cd.open);
    btc += afterFee(gross);
    s.qty -= p.spendOrQty;
  }
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  // A new step starts when t advances by exactly one step from the previous line's t.
  if (lastT !== -1 && tNum !== lastT) step += 1;
  if (lastT === -1) step = 0;
  lastT = tNum;
  const o = BigInt(open);
  const k = BigInt(close);
  const s = stateFor(asset as string);
  // The order decided on this asset's previous line filled at this candle's open
  // only when this is the very next step.
  if (s.pending !== null && tNum === s.pending.t + STEP_MS) {
    const wasBuy = s.pending.side === 'buy';
    settle(s, { open: o });
    s.held = wasBuy && s.qty > 0n;
    if (s.held) s.peakClose = o;
    if (!s.held) s.peakClose = null;
  } else if (s.pending !== null) {
    // The asset had no candle at the next step: the order was rejected (no_candle).
    s.pending = null;
  }
  latest.set(asset as string, k);
  s.closes.push(k);
  if (s.closes.length > L + 1) s.closes.shift();
  if (s.held && s.peakClose !== null && k > s.peakClose) s.peakClose = k;

  const e = equity();
  if (e > eqPeak) eqPeak = e;

  // --- portfolio drawdown guard (time-based recovery) ---
  // NOTE: recovery is by time, not by price. Once flat, equity is constant (all
  // BTC), so it can never climb back to the old peak; a price-based recovery
  // would leave the bot stuck flat forever. After the cooldown the peak resets
  // to current equity and normal trading resumes.
  if (guardOn) {
    if (step >= flatUntil) {
      guardOn = false;
      flatUntil = -1;
      eqPeak = e;
    } else {
      if (s.held) {
        const q = s.qty;
        s.pending = { side: 'sell', t: tNum, spendOrQty: q };
        s.held = false;
        s.peakClose = null;
        return '{"action":"sell","pct":100}\n';
      }
      return HOLD;
    }
  } else if (e < (eqPeak * (GUARD_DEN - GUARD_NUM)) / GUARD_DEN) {
    guardOn = true;
    flatUntil = step + GUARD_COOL_STEPS;
    eqPeak = e;
    if (s.held) {
      const q = s.qty;
      s.pending = { side: 'sell', t: tNum, spendOrQty: q };
      s.held = false;
      s.peakClose = null;
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }
  if (step < flatUntil) return HOLD;

  // --- trend over the last L candles ---
  let trendNum: bigint | null = null; // (close_now - close_L_ago) / close_L_ago, as a fraction
  if (s.closes.length > L) {
    const old = s.closes[0];
    trendNum = ((k - old) * 1000n) / old; // in thousandths
  }
  const entryThr = (ENTRY_THR_NUM * 1000n) / ENTRY_THR_DEN; // 20 thousandths
  const boostThr = (BOOST_THR_NUM * 1000n) / BOOST_THR_DEN; // 40 thousandths
  const exitThr = (EXIT_THR_NUM * 1000n) / EXIT_THR_DEN; // -8 thousandths

  // --- trailing stop on the position's peak close ---
  if (s.held && s.peakClose !== null) {
    if (k < (s.peakClose * (STOP_DEN - STOP_NUM)) / STOP_DEN) {
      const q = s.qty;
      s.pending = { side: 'sell', t: tNum, spendOrQty: q };
      s.held = false;
      s.peakClose = null;
      s.coolUntil = step + COOL_STEPS;
      return '{"action":"sell","pct":100}\n';
    }
  }
  // --- exit on trend reversal ---
  if (s.held && trendNum !== null && trendNum < exitThr) {
    const q = s.qty;
    s.pending = { side: 'sell', t: tNum, spendOrQty: q };
    s.held = false;
    s.peakClose = null;
    s.coolUntil = step + COOL_STEPS;
    return '{"action":"sell","pct":100}\n';
  }
  // --- entry ---
  if (!s.held && step >= s.coolUntil && trendNum !== null && trendNum > entryThr) {
    const pct = trendNum > boostThr ? BOOST_PCT : BASE_PCT;
    const want = (e * BigInt(pct)) / 100n;
    // The replay rejects a buy when want exceeds the BTC balance less waiting buys.
    // Waiting buys are this bot's own pending buys; mirror that check.
    let waiting = 0n;
    for (const [, st] of assets) {
      if (st.pending !== null && st.pending.side === 'buy') waiting += st.pending.spendOrQty;
    }
    if (want > btc - waiting) return HOLD;
    s.pending = { side: 'buy', t: tNum, spendOrQty: want };
    return `{"action":"buy","pct":${pct}}\n`;
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = decide(line);
  if (!process.stdout.write(out)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
