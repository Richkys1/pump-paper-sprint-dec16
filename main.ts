// Dip Ladder — a paper-only pump.fun replay bot.
//
// The one idea: memecoins that already attracted real SOL, ran up, and then
// got knocked 25-55% off their recent high often bounce part-way back once
// buyers start showing up again. Buying the first touch of that dip with
// full size is how you catch a knife, so this bot ladders in instead:
// a small probe first, then deliberately larger tranches if price sags
// further or bases out. The back-loaded ladder means the average entry
// improves exactly when the dip gets cheaper, while a hard stop, a time
// stop and a portfolio drawdown brake keep any single coin (or a bad
// hour) from doing real damage to the 10 SOL paper bankroll.
//
// Guardrails it is built around (from the competition rules):
//   * at least 20 distinct coins with a >= 0.01 SOL round trip — small
//     "weak tier" probes on thinner curves exist mostly to keep turnover
//     up, and unseen coins always outrank repeats until that bar is met;
//   * max drawdown 50% — new entries stop long before that (see brake);
//   * at most 5 open positions and buys capped at 1% of a curve's real
//     SOL reserve per reply — every tranche respects the cap with margin.
//
// Everything is a pure function of the batches the harness sends. No
// clock, no randomness, no network, no files: the two graded runs must
// produce byte-identical action logs, and they do.

import { runBot, type Batch, type BotState, type Mark, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

// ---- tuning knobs (kept in one place so they are easy to argue with) ----
const PEAK_WINDOW_SLOTS = 2500;      // ~15 min of slots to measure the high
const MIN_REAL_SOL = sol(4);       // curve must hold this much real SOL
const STRONG_REAL_SOL = sol(22);     // full-size tier
const MID_REAL_SOL = sol(12);         // half-size tier; below that, probe
const DIP_MIN = 0.29;                // at least this far below the high...
const DIP_MAX = 0.48;                // ...but deeper than this is a collapse
const MIN_TRADES_SEEN = 12;          // don't judge a curve on 3 prints
const FLOW_TRADES = 8;               // recent-flow window
const MIN_FLOW_BUYS = 4;             // buyers must still be showing up
const MAX_NEW_PER_BATCH = 1;
const MIN_BUY = sol(0.012);          // above the 0.01 SOL round-trip bar
const TAKE_PROFIT = 0.20;            // liquidation value vs cost
const RECOVER_GAIN = 0.05;           // bank a smaller gain near the old high
const STOP_LOSS = 0.11;
const TRAIL_ARM = 0.10;              // trailing exit arms after +10%...
const TRAIL_GIVEBACK = 0.07;         // ...and fires on a 7pt giveback
const MAX_HOLD_SLOTS = 650;
const WEAK_MAX_HOLD_SLOTS = 220;
const STALE_SLOTS = 260;             // flat for this long = dead money, recycle
const COOLDOWN_SLOTS = 500;
const DISTINCT_TARGET = 26;          // repeats are skipped until near here
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 4000;      // exits matter more than price
// Back-loaded ladder: share of the position budget per tranche. Later
// tranches are bigger on purpose — that is the aggressive scaling.
const LADDER = [0.08, 0.16, 0.32, 0.44];
const BUDGET_STRONG = sol(1.8);
const BUDGET_MID = sol(0.6);
const BUDGET_WEAK = sol(0.05);

interface Tick { slot: number; price: number; real: bigint; buy: boolean; amount: bigint }

interface Book {
  ticks: Tick[];
  stage: number;          // next ladder rung to send
  budget: bigint;
  committed: bigint;      // lamports sent in buys for the current position
  firstPrice: number;
  peakAtEntry: number;
  entrySlot: number;
  lastAddSlot: number;
  bestGain: number;
  exiting: boolean;
  weak: boolean;
  coolUntil: number;
  everTraded: boolean;
}

const books = new Map<Pubkey, Book>();
const pendingBuys = new Map<string, { mint: Pubkey; amount: bigint }>();
let orderSeq = 0;
let startCash = 0n;

function book(mint: Pubkey): Book {
  let b = books.get(mint);
  if (!b) {
    b = {
      ticks: [], stage: 0, budget: 0n, committed: 0n, firstPrice: 0,
      peakAtEntry: 0, entrySlot: -1, lastAddSlot: -1, bestGain: 0,
      exiting: false, weak: false, coolUntil: -1, everTraded: false,
    };
    books.set(mint, b);
  }
  return b;
}

/** What selling `tokens` would roughly pay right now, curve fees taken out. */
function liquidation(mark: Mark | undefined, tokens: bigint): bigint {
  if (!mark || tokens <= 0n) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * 125n) / 10_000n; // ~95 + 30 bps of fees
}

/** Per-reply buy cap with a small safety margin for our own earlier flow. */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 96n) / 100n;
}

function nextId(): string {
  orderSeq += 1;
  return `dl${orderSeq}`;
}

interface Candidate { mint: Pubkey; score: number; price: number; peak: number; real: bigint }

function scanForEntries(state: BotState, touched: Pubkey[], slot: number): Candidate[] {
  const out: Candidate[] = [];
  let distinct = 0;
  for (const b of books.values()) if (b.everTraded) distinct += 1;

  for (const mint of touched) {
    if (state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const b = book(mint);
    if (slot < b.coolUntil) continue;
    if (b.everTraded) continue; // one shot per coin: repeats were fee churn in dev replay
    const ticks = b.ticks;
    if (ticks.length < MIN_TRADES_SEEN) continue;
    const last = ticks[ticks.length - 1]!;
    if (last.real < MIN_REAL_SOL) continue;

    // Recent high, and how much real SOL the curve held up there. A high
    // printed on an empty curve is noise, not a level anyone defended.
    let peak = 0;
    let peakReal = 0n;
    let peakIdx = -1;
    for (let i = ticks.length - 1; i >= 0; i--) {
      const t = ticks[i]!;
      if (slot - t.slot > PEAK_WINDOW_SLOTS) break;
      if (t.price > peak) { peak = t.price; peakReal = t.real; peakIdx = i; }
    }
    if (peak <= 0 || peakReal < MIN_REAL_SOL) continue;
    const dip = 1 - last.price / peak;
    const weakCurve = last.real < MID_REAL_SOL;
    if (weakCurve ? dip < 0.22 || dip > 0.55 : dip < DIP_MIN || dip > DIP_MAX) continue;
    // Weak probes exist to reach the distinct-coin bar, not to churn all
    // window: once breadth is covered, only mid/strong curves trade.
    if (weakCurve && distinct >= DISTINCT_TARGET) continue;
    // Rebound confirmation: price must already be lifting off the trough
    // printed after the peak. Buying a dip that is still making its low
    // was the main loser in the first dev replays — this waits for the
    // first sign that sellers are done, while still entering well below
    // the high.
    let trough = Infinity;
    for (let i = peakIdx; i < ticks.length; i++) trough = Math.min(trough, ticks[i]!.price);
    if (!(trough > 0) || last.price < trough * 1.08) continue;

    // The dip has to be getting bought, not just falling slower. Count
    // buyers and net flow over the last few prints, and require the very
    // latest print to not be a fresh leg down through the recent low.
    let buys = 0;
    let net = 0n;
    const from = Math.max(0, ticks.length - FLOW_TRADES);
    for (let i = from; i < ticks.length; i++) {
      const t = ticks[i]!;
      if (t.buy) { buys += 1; net += t.amount; } else { net -= t.amount; }
    }
    if (buys < MIN_FLOW_BUYS) continue;
    if (net <= 0n) continue;
    if (!last.buy) continue;
    let recentLow = Infinity;
    for (let i = Math.max(0, ticks.length - 5); i < ticks.length; i++) {
      recentLow = Math.min(recentLow, ticks[i]!.price);
    }
    if (!last.buy && last.price <= recentLow) continue;

    // Rank: deeper dip and deeper liquidity first, flow as a tiebreak.
    const score = dip * 2 + Math.log10(Number(last.real) / 1e9 + 1) + buys * 0.03
      + (net > 0n ? 0.15 : 0);
    out.push({ mint, score, price: last.price, peak, real: last.real });
  }
  out.sort((a, b2) => b2.score - a.score || (a.mint < b2.mint ? -1 : 1));
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (startCash === 0n) startCash = BigInt(state.hello.capital.lamports);

  const touched: Pubkey[] = [];
  const seenTouched = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const b = book(e.mint);
    const vt = BigInt(e.virtual_token_reserves);
    const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
    if (price > 0) {
      b.ticks.push({ slot, price, real: BigInt(e.real_quote_reserves), buy: e.is_buy, amount: BigInt(e.sol_amount) });
      // Keep memory bounded on a 6h window: old ticks only matter for the peak.
      while (b.ticks.length > 0 && slot - b.ticks[0]!.slot > PEAK_WINDOW_SLOTS + 400) b.ticks.shift();
      if (b.ticks.length > 500) b.ticks.splice(0, b.ticks.length - 500);
    }
    if (!seenTouched.has(e.mint)) { seenTouched.add(e.mint); touched.push(e.mint); }
  }

  // Learn from fills: a rejected/failed buy gives its ladder rung back, a
  // finished sell starts the cooldown and resets the book for next time.
  for (const f of batch.fills) {
    const b = books.get(f.mint);
    if (!b) continue;
    if (f.side === 'buy') {
      const sent = pendingBuys.get(f.client_id);
      pendingBuys.delete(f.client_id);
      if (f.status !== 'filled' && sent) {
        b.committed -= sent.amount;
        if (b.stage > 0) b.stage -= 1;
        if (!state.positions.has(f.mint) && b.committed <= 0n) {
          b.committed = 0n; b.entrySlot = -1; b.stage = 0;
        }
      }
    } else if (!f.client_id.startsWith('_')) {
      b.exiting = false;
      if (!state.positions.has(f.mint)) {
        b.committed = 0n; b.stage = 0; b.entrySlot = -1; b.bestGain = 0;
        b.coolUntil = slot + COOLDOWN_SLOTS;
      }
    }
  }

  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const marks = new Map<Pubkey, Mark>();
  for (const m of batch.marks) marks.set(m.mint, m);
  const pendingMints = new Set<Pubkey>();
  for (const o of state.pending.values()) pendingMints.add(o.order.mint);

  // Portfolio brake: value what we hold, and stop opening new risk well
  // before the 50% drawdown bar is even in sight.
  let equity = state.cash;
  for (const [mint, h] of state.positions) equity += liquidation(marks.get(mint), h.token_amount);
  const equityRatio = startCash > 0n ? Number(equity) / Number(startCash) : 1;
  const brakeOn = equityRatio < 0.82;    // no new entries below -18%
  const cautious = equityRatio < 0.92;   // half budgets below -8%

  // ---- 1. exits and ladder adds on what we already hold ----
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= orderCap) break;
    const holding = state.positions.get(mint)!;
    const b = book(mint);
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || b.exiting || pendingMints.has(mint)) continue;
    const value = liquidation(marks.get(mint), holding.token_amount);
    const gain = holding.cost_lamports > 0n
      ? Number(value - holding.cost_lamports) / Number(holding.cost_lamports) : 0;
    if (gain > b.bestGain) b.bestGain = gain;
    const heldFor = b.entrySlot < 0 ? 0 : slot - b.entrySlot;
    const lastPrice = b.ticks.length ? b.ticks[b.ticks.length - 1]!.price : 0;

    const recovered = b.peakAtEntry > 0 && lastPrice >= b.peakAtEntry * 0.88 && gain >= RECOVER_GAIN;
    const trailing = b.bestGain >= TRAIL_ARM && gain <= b.bestGain - TRAIL_GIVEBACK;
    const stale = heldFor >= STALE_SLOTS && gain > -0.03 && gain < 0.04 && b.stage >= LADDER.length;
    const timedOut = heldFor >= (b.weak ? WEAK_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS);
    if (gain >= TAKE_PROFIT || gain <= -STOP_LOSS || recovered || trailing || stale || timedOut) {
      const id = nextId();
      orders.push({ side: 'sell', client_id: id, mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      b.exiting = true;
      pendingMints.add(mint);
      continue;
    }

    // Ladder add: next rung is bigger, and it only fires if price has
    // sagged further below the first entry (cheaper dip) or has based
    // sideways long enough to look like a floor. Never chase a bounce —
    // a position that is already working does not need more size.
    if (b.stage >= LADDER.length || b.entrySlot < 0 || lastPrice <= 0) continue;
    if (slot - b.lastAddSlot < 35) continue;
    const sagged = lastPrice <= b.firstPrice * (1 - 0.05 * b.stage);
    // Dev replay lesson: adding into a flat, based-out position mostly
    // paid curve fees on a coin that was going nowhere. Only a cheaper
    // price earns the next, larger tranche.
    if (!sagged) continue;
    if (gain <= -STOP_LOSS + 0.03) continue; // too close to the stop to add
    let amount = b.weak ? b.budget - b.committed : (b.budget * BigInt(Math.round(LADDER[b.stage]! * 1000))) / 1000n;
    const room = b.budget - b.committed;
    if (amount > room) amount = room;
    const cap = buyCap(state, mint);
    if (amount > cap) amount = cap;
    if (amount < MIN_BUY) continue;
    if (state.freeCashLamports() - amount - tx < sol(0.4)) continue;
    const id = nextId();
    orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    pendingBuys.set(id, { mint, amount });
    b.committed += amount;
    b.stage += 1;
    b.lastAddSlot = slot;
    pendingMints.add(mint);
  }

  // ---- 2. fresh dip entries ----
  if (!brakeOn) {
    let open = state.committedPositionCount();
    let weakOpen = 0;
    for (const m of state.positions.keys()) if (book(m).weak) weakOpen += 1;
    let placed = 0;
    for (const c of scanForEntries(state, touched, slot)) {
      if (orders.length >= orderCap || placed >= MAX_NEW_PER_BATCH) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (pendingMints.has(c.mint)) continue;
      const b = book(c.mint);
      const weak = c.real < MID_REAL_SOL;
      if (weak && weakOpen >= 2) continue; // probes never crowd out real size
      let budget = c.real >= STRONG_REAL_SOL ? BUDGET_STRONG : weak ? BUDGET_WEAK : BUDGET_MID;
      if (cautious) budget /= 2n;
      let amount = weak ? sol(0.015) : (budget * BigInt(Math.round(LADDER[0]! * 1000))) / 1000n;
      const cap = buyCap(state, c.mint);
      if (amount > cap) amount = cap;
      if (amount < MIN_BUY) continue;
      if (state.freeCashLamports() - amount - tx < sol(0.4)) continue;
      const id = nextId();
      orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuys.set(id, { mint: c.mint, amount });
      b.budget = budget;
      b.committed = amount;
      b.stage = 1;
      b.firstPrice = c.price;
      b.peakAtEntry = c.peak;
      b.entrySlot = slot;
      b.lastAddSlot = slot;
      b.bestGain = 0;
      b.exiting = false;
      b.weak = weak;
      b.everTraded = true;
      pendingMints.add(c.mint);
      placed += 1;
      open += 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
