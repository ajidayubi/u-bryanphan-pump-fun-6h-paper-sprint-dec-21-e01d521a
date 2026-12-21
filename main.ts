// Proven-curve burst rider for the pumpfun-replay 6-hour paper sprint.
//
// Idea, in plain terms: most fresh bonding curves die quietly, so this bot
// never touches a curve until it has already proven real demand -- a healthy
// real SOL reserve, dozens of trades, many distinct buyers. It enters only
// while a fresh, broad-based buying burst is in progress on such a curve:
// several buys from several different wallets inside a short slot window,
// net inflow strongly positive, no single wallet dominating, price climbing
// but not yet parabolic and still near the burst peak. Positions are sized
// as a small slice of equity, capped by the harness order-size cap, with at
// most a handful open at once. Exits are mechanical: a hard stop, a
// give-back trail once a position has run, partial skims into strength, a
// flow-flip exit when recent tape turns to heavy net selling, a stale-tape
// exit, and a slot time stop. Late in the window, tiny round trips on
// liquid, balanced curves top up the distinct-mint guardrail (at least 20
// coins with a round trip of at least 0.01 SOL), and everything is flattened
// before the window ends.
//
// Deterministic: decisions depend only on batch slots, event timestamps,
// fills and account state. No clock, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gates (proven curve + live burst) ----
const RESERVE_MIN_SOL = 9; // real SOL reserve must already be meaningful
const RESERVE_MAX_SOL = 30; // ...but not so large the move is over
const MIN_TRADES = 40;
const MIN_BUYERS = 16; // distinct buyers over the curve's life
const BURST_SLOTS = 300; // burst lookback window
const BURST_MIN_BUYS = 8;
const BURST_MIN_BUYERS = 6;
const BURST_MIN_NET_SOL = 3; // net inflow inside the burst window
const BURST_MIN_BUY_SHARE = 0.45; // buys as a share of burst volume
const BURST_MAX_SINGLE_SHARE = 0.45; // no wallet may dominate burst buys
const CLIMB_MIN = 1.02; // price vs burst-window start
const CLIMB_MAX = 1.5;
const PEAK_TOLERANCE = 0.88; // price still within 12% of the burst peak

// ---- sizing ----
const SIZE_CAP_SOL = 0.38;
const SIZE_EQUITY_FRAC = 0.035;
const SIZE_CAP_FRAC = 0.92; // stay under the harness per-order cap
const MAX_OPEN = 4;

// ---- exits ----
const STOP_RATIO = 0.78; // -22% hard stop
const TRAIL_ARM_RATIO = 1.25; // trail arms once up 25%
const TRAIL_GIVEBACK = 0.9; // exit after giving back to 90% of peak value
const SKIM_RATIO = 2.2; // skim half at +120%
const TAKE_RATIO = 3.2; // take everything at +220%
const FLOW_FLIP_SLOTS = 120;
const FLOW_FLIP_NET_SOL = -3;
const STALE_SLOTS = 900; // no trades for this long: leave
const TIME_STOP_SLOTS = 6500;

// ---- window clock (hours from the first event timestamp) ----
const WINDOW_HOURS = 6;
const FILLER_START_H = 1.5;
const NO_NEW_AFTER_H = 5.64;
const FLATTEN_AT_H = 5.94;

// ---- guardrail filler round trips ----
const FILLER_SOL = 0.03;
const FILLER_RESERVE_MIN = 15;
const FILLER_RESERVE_MAX = 120;
const FILLER_MIN_TRADES = 30;
const FILLER_TARGET_MINTS = 26; // distinct mints bought, guardrail is 20
const FILLER_HOLD_SLOTS = 40; // hold briefly, then sell back

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token after the trade
}

interface CurveMemory {
  buyers: Set<string>;
  tape: TapePrint[]; // recent prints, pruned to the burst window
  lastTradeSlot: number;
  lastPrice: number;
}

interface PositionMemory {
  entrySlot: number;
  peakValue: number; // best marked value in SOL
  skimmed: boolean;
  filler: boolean;
}

const curves = new Map<string, CurveMemory>();
const held = new Map<string, PositionMemory>();
const boughtMints = new Set<string>(); // mints with a filled buy
const fillerMints = new Set<string>();
let windowStartTs: number | null = null;
let latestTs = 0;

function memoryFor(mint: string): CurveMemory {
  let m = curves.get(mint);
  if (!m) {
    m = { buyers: new Set(), tape: [], lastTradeSlot: -1, lastPrice: 0 };
    curves.set(mint, m);
  }
  return m;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

/** Marked value of a holding in SOL, before exit fees. */
function markSol(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  if (!pos) return 0;
  return (Number(pos.token_amount) * priceOf(state, mint)) / SOL;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) eq += markSol(state, mint);
  return eq;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

/** Net signed SOL flow over the last `slots` slots of tape. */
function netFlowSol(mem: CurveMemory, nowSlot: number, slots: number): number {
  let net = 0;
  for (const t of mem.tape) {
    if (nowSlot - t.slot <= slots) net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

/** Does this curve pass the proven-demand + live-burst entry gates? */
function burstQualifies(state: BotState, mint: string, nowSlot: number): boolean {
  const curve = state.curves.get(mint);
  const mem = curves.get(mint);
  if (!curve || !mem || curve.complete) return false;
  const reserve = reserveSol(state, mint);
  if (reserve < RESERVE_MIN_SOL || reserve > RESERVE_MAX_SOL) return false;
  if (curve.trades < MIN_TRADES) return false;
  if (mem.buyers.size < MIN_BUYERS) return false;

  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let peak = 0;
  const burstBuyers = new Map<string, number>();
  let windowStartPrice = 0;
  for (const t of mem.tape) {
    if (nowSlot - t.slot > BURST_SLOTS) continue;
    if (windowStartPrice === 0) windowStartPrice = t.price;
    if (t.price > peak) peak = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      burstBuyers.set(t.user, (burstBuyers.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  if (buys < BURST_MIN_BUYS) return false;
  if (burstBuyers.size < BURST_MIN_BUYERS) return false;
  if (buySol - sellSol < BURST_MIN_NET_SOL) return false;
  const total = buySol + sellSol;
  if (total <= 0 || buySol / total < BURST_MIN_BUY_SHARE) return false;
  for (const v of burstBuyers.values()) {
    if (v / buySol > BURST_MAX_SINGLE_SHARE) return false;
  }
  const price = priceOf(state, mint);
  if (price <= 0 || windowStartPrice <= 0 || peak <= 0) return false;
  const climb = price / windowStartPrice;
  if (climb < CLIMB_MIN || climb > CLIMB_MAX) return false;
  if (price < PEAK_TOLERANCE * peak) return false;
  return true;
}

/** Stable, liquid curve suitable for a tiny guardrail round trip. */
function fillerQualifies(state: BotState, mint: string, nowSlot: number): boolean {
  const curve = state.curves.get(mint);
  const mem = curves.get(mint);
  if (!curve || !mem || curve.complete) return false;
  const reserve = reserveSol(state, mint);
  if (reserve < FILLER_RESERVE_MIN || reserve > FILLER_RESERVE_MAX) return false;
  if (curve.trades < FILLER_MIN_TRADES) return false;
  // Balanced recent flow: neither a pump nor a dump in the burst window.
  let buySol = 0;
  let sellSol = 0;
  for (const t of mem.tape) {
    if (nowSlot - t.slot > BURST_SLOTS) continue;
    if (t.buy) buySol += t.sol;
    else sellSol += t.sol;
  }
  const total = buySol + sellSol;
  if (total < 1) return false;
  const share = buySol / total;
  return share >= 0.35 && share <= 0.65;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const nowSlot = batch.slot;

  // Fold this batch's events into per-curve memory.
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (windowStartTs === null && ts > 0) windowStartTs = ts;
    if (ts > latestTs) latestTs = ts;
    if (e.event !== 'TradeEvent') continue;
    const mem = memoryFor(e.mint);
    const price =
      e.virtual_token_reserves === '0'
        ? 0
        : Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
    mem.tape.push({
      slot: e.slot,
      buy: e.is_buy,
      sol: Number(e.quote_amount) / SOL,
      user: e.user,
      price,
    });
    if (e.is_buy) mem.buyers.add(e.user);
    mem.lastTradeSlot = e.slot;
    if (price > 0) mem.lastPrice = price;
    // Prune prints older than the burst window (keep a small margin).
    while (mem.tape.length > 0 && nowSlot - mem.tape[0].slot > BURST_SLOTS + 60) {
      mem.tape.shift();
    }
  }

  // Learn from fills: which mints we actually bought, and when.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, {
          entrySlot: f.slot,
          peakValue: 0,
          skimmed: false,
          filler: fillerMints.has(f.mint),
        });
      }
    }
  }
  // Forget positions that are gone.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints(state).has(mint)) {
      held.delete(mint);
    }
  }

  const elapsedH =
    windowStartTs === null
      ? 0
      : Math.max(0, (latestTs - windowStartTs) / 3600);
  const flattening = elapsedH >= FLATTEN_AT_H;
  const pending = pendingMints(state);

  // ---- exits first ----
  for (const [mint, pos] of state.positions) {
    if (pending.has(mint)) continue;
    const mem = held.get(mint) ?? {
      entrySlot: nowSlot,
      peakValue: 0,
      skimmed: false,
      filler: fillerMints.has(mint),
    };
    held.set(mint, mem);
    const cost = Number(pos.cost_lamports) / SOL;
    const value = markSol(state, mint);
    if (value > mem.peakValue) mem.peakValue = value;
    const ratio = cost > 0 ? value / cost : 0;
    const curveMem = curves.get(mint);

    let sellFrac = 0;
    if (flattening) sellFrac = 1;
    else if (mem.filler) {
      if (nowSlot - mem.entrySlot >= FILLER_HOLD_SLOTS) sellFrac = 1;
    } else if (ratio >= TAKE_RATIO) sellFrac = 1;
    else if (ratio <= STOP_RATIO) sellFrac = 1;
    else if (
      mem.peakValue >= TRAIL_ARM_RATIO * cost &&
      value <= TRAIL_GIVEBACK * mem.peakValue
    )
      sellFrac = 1;
    else if (
      curveMem &&
      netFlowSol(curveMem, nowSlot, FLOW_FLIP_SLOTS) <= FLOW_FLIP_NET_SOL
    )
      sellFrac = 1;
    else if (curveMem && nowSlot - curveMem.lastTradeSlot >= STALE_SLOTS) sellFrac = 1;
    else if (nowSlot - mem.entrySlot >= TIME_STOP_SLOTS) sellFrac = 1;
    else if (!mem.skimmed && ratio >= SKIM_RATIO) {
      sellFrac = 0.5;
      mem.skimmed = true;
    }

    if (sellFrac > 0) {
      const tokens =
        sellFrac >= 1
          ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
      if (tokens > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pending.add(mint);
      }
    }
  }

  if (flattening || elapsedH >= NO_NEW_AFTER_H) return orders;

  // ---- entries ----
  const openCount = state.committedPositionCount();
  if (openCount < MAX_OPEN) {
    const equity = equitySol(state);
    const sizeSol = Math.min(SIZE_CAP_SOL, SIZE_EQUITY_FRAC * equity);
    // Rank qualifying curves by burst net inflow, strongest first.
    const candidates: { mint: string; net: number }[] = [];
    for (const mint of curves.keys()) {
      if (state.positions.has(mint) || pending.has(mint)) continue;
      if (boughtMints.has(mint)) continue; // no rebuys of a mint we already traded
      if (!burstQualifies(state, mint, nowSlot)) continue;
      const mem = curves.get(mint);
      candidates.push({ mint, net: mem ? netFlowSol(mem, nowSlot, BURST_SLOTS) : 0 });
    }
    candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
    let slotsLeft = MAX_OPEN - openCount;
    for (const c of candidates) {
      if (slotsLeft <= 0) break;
      const capSol = (Number(state.maxBuyLamports(c.mint)) / SOL) * SIZE_CAP_FRAC;
      const spend = Math.min(sizeSol, capSol);
      if (spend < 0.05) continue;
      if (spend * SOL > Number(state.freeCashLamports())) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(spend * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.add(c.mint);
      slotsLeft -= 1;
    }
  }

  // ---- guardrail filler ----
  if (
    elapsedH >= FILLER_START_H &&
    boughtMints.size < FILLER_TARGET_MINTS &&
    state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
      MAX_OPEN + 2
  ) {
    for (const mint of curves.keys()) {
      if (boughtMints.has(mint) || fillerMints.has(mint)) continue;
      if (state.positions.has(mint) || pending.has(mint)) continue;
      if (!fillerQualifies(state, mint, nowSlot)) continue;
      const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * SIZE_CAP_FRAC;
      const spend = Math.min(FILLER_SOL, capSol);
      if (spend < 0.015) continue;
      if (spend * SOL > Number(state.freeCashLamports())) break;
      fillerMints.add(mint);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(spend * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      break; // one filler per batch paces the round trips
    }
  }

  return orders;
}

await runBot({ onBatch });
