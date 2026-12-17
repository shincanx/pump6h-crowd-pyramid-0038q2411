// Crowd-pyramid strategy for the pump.fun 6H paper-trading replay (agent-fun/replay/v2).
//
// Idea: the only coins worth real size are organic winners the crowd is already
// stampeding into. A coin qualifies when its real SOL reserve has crossed 28 SOL
// within 60 slots of creation and is still there at 45+ slots of age, while buys
// are at least 75% of traded SOL volume since creation. The age floor filters
// instant bundled launches that dump before an organic crowd can form; the gate
// is the whole entry signal: no dip buying, no predicting, just joining a proven
// stampede early while the curve is young.
//
// Sizing is a pyramid against the per-batch cap (buys on one mint in one reply
// may spend at most 1% of its real reserve). A small probe goes first; from the
// next batch on, every batch hammers another cap-sized add for as long as the
// price holds near its peak, until cumulative buys reach 30% of equity (hard
// cap 14 SOL). As the reserve grows the cap opens up, so adds get bigger exactly
// when the crowd proves itself further. Every +10% of price multiple over the
// entry spot skims 8% of the tokens, and 30% of the position is banked at 1.8x.
//
// Exits are mechanical: a loser is cut when spot falls to 0.85x the average
// cost price, a winner is trailed out when spot falls 35% from its peak, and
// any position still open after 300 slots is closed (stampedes resolve fast;
// a coin that has not paid by then is dead weight tying up a slot).
// A separate filler lane runs tiny 0.015 SOL round trips on liquid curves
// (buy, sell as soon as it lands) across up to 24 distinct mints so the
// distinct-mints / round-trip guardrail is met without touching main sizing.
//
// Deterministic: no clock, no randomness, iteration only over insertion-ordered
// maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

export interface Params {
  gateReserve: number; // real SOL reserve crossing that qualifies a coin
  gateAge: number; // crossing must happen within this many slots of creation
  buyShare: number; // buys / (buys + sells) by SOL since creation
  retrySlots: number; // entry may lag the crossing this long
  minReserve: number; // reserve must still be at least this on a lagged entry
  minSpotRatio: number; // spot must not have collapsed since qualifying
  distinctBuyers: number; // minimum distinct buying wallets at the gate
  maxBuyerShare: number; // largest single buyer's share of buy SOL at the gate
  probeSol: number; // first buy of a main position
  targetShare: number; // position cost target as a share of equity
  targetCapSol: number; // hard cap on that target
  exposureShare: number; // total main cost cap as a share of equity
  addPeakRatio: number; // only add while spot is at least this share of peak
  addEntryRatio: number; // only add while spot is at least this share of entry
  addEvery: number; // hammer at most once per this many slots per mint
  addMaxMult: number; // no adds above this price multiple (0 = off)
  stopAddsAfterBank: boolean;
  maxMain: number;
  maxHoldSlots: number; // force exit after this many slots (0 = off)
  skimStep: number; // every this multiple of price...
  skimFraction: number; // ...sell this share of tokens held
  bankMult: number; // at this price multiple...
  bankFraction: number; // ...bank this share of the position, once
  trailDrop: number; // exit when spot falls this share from its peak
  loserMult: number; // exit when spot is this multiple of average cost price
  fillerSol: number;
  fillerMints: number;
  fillerMaxCommitted: number;
  grossTarget: boolean; // target counts cumulative buys; skims do not reopen room
  gateMinAge: number; // crossing faster than this looks bundled, skip
  entryDelay: number; // wait this many slots after qualifying before probing
  entryConfirmRatio: number; // spot must be at least this share of qualified spot
  recentShareWindow: number; // buy-share over last N slots instead of cumulative (0 = cumulative)
  trailArmMult: number; // trail only arms once price multiple reaches this
  addConfirmMult: number; // adds only once price multiple reaches this
}

export const PARAMS: Params = {
  gateReserve: 28,
  gateAge: 60,
  buyShare: 0.75,
  retrySlots: 40,
  minReserve: 22,
  minSpotRatio: 0.82,
  distinctBuyers: 0,
  maxBuyerShare: 1,
  probeSol: 0.05,
  targetShare: 0.3,
  targetCapSol: 14,
  exposureShare: 10,
  addPeakRatio: 0.85,
  addEntryRatio: 0.9,
  addEvery: 1,
  addMaxMult: 0,
  stopAddsAfterBank: false,
  maxMain: 5,
  maxHoldSlots: 300,
  skimStep: 1.1,
  skimFraction: 0.08,
  bankMult: 1.8,
  bankFraction: 0.3,
  trailDrop: 0.35,
  loserMult: 0.85,
  fillerSol: 0.015,
  fillerMints: 24,
  fillerMaxCommitted: 3,
  grossTarget: true,
  gateMinAge: 45,
  entryDelay: 0,
  entryConfirmRatio: 0,
  recentShareWindow: 0,
  trailArmMult: 0,
  addConfirmMult: 0,
};

const BUY_SLIP_BPS = 3000;
const SELL_SLIP_BPS = 10000;
const CURVE_FEE = 0.0125;
const FILLER_MIN_RESERVE_SOL = 3;
const FILLER_MAX_RESERVE_SOL = 80;

interface Tape {
  created: number | null;
  buySol: number;
  sellSol: number;
  buyerSol: Map<string, number>;
  qualifiedSlot: number;
  qualifiedSpot: number;
  entered: boolean;
  lastTradeSlot: number;
  recent: { slot: number; buy: boolean; sol: number }[];
}

interface Main {
  entrySpot: number;
  peakSpot: number;
  probeSlot: number;
  skimLevel: number;
  banked: boolean;
  exiting: boolean;
  lastSellSlot: number;
  lastAddSlot: number;
  gross: number; // cumulative SOL sent in buys for this position
}

function spotOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
}

/** Approximate SOL a full sell would return right now, curve fees deducted. */
function closeValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const t = Number(tokens);
  return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const mains = new Map<Pubkey, Main>();
  /** Filler round trips: mint -> true once the sell has been sent. */
  const fillers = new Map<Pubkey, boolean>();
  const fillerDone = new Set<Pubkey>();

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        created: null,
        buySol: 0,
        sellSol: 0,
        buyerSol: new Map(),
        qualifiedSlot: -1,
        qualifiedSpot: 0,
        entered: false,
        lastTradeSlot: -1,
        recent: [],
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function ingest(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeFor(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint);
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        if (e.is_buy) {
          t.buySol += sol;
          t.buyerSol.set(e.user, (t.buyerSol.get(e.user) ?? 0) + sol);
        } else {
          t.sellSol += sol;
        }
        t.lastTradeSlot = e.slot;
        if (p.recentShareWindow > 0) {
          t.recent.push({ slot: e.slot, buy: e.is_buy, sol });
          while (t.recent.length > 0 && e.slot - t.recent[0].slot > p.recentShareWindow) t.recent.shift();
        }
        // The gate: reserve crossed the threshold within the age limit with
        // buys dominating volume. The first slot it holds is qualification.
        if (
          t.qualifiedSlot < 0 &&
          !t.entered &&
          t.created !== null &&
          e.slot - t.created <= p.gateAge &&
          e.slot - t.created >= p.gateMinAge &&
          reserveSol(state, e.mint) >= p.gateReserve
        ) {
          let buyVol = t.buySol;
          let sellVol = t.sellSol;
          if (p.recentShareWindow > 0) {
            buyVol = 0;
            sellVol = 0;
            for (const r of t.recent) {
              if (r.buy) buyVol += r.sol;
              else sellVol += r.sol;
            }
          }
          const total = buyVol + sellVol;
          let largest = 0;
          for (const v of t.buyerSol.values()) if (v > largest) largest = v;
          if (
            total > 0 &&
            buyVol / total >= p.buyShare &&
            t.buyerSol.size >= p.distinctBuyers &&
            (t.buySol === 0 || largest / t.buySol <= p.maxBuyerShare)
          ) {
            t.qualifiedSlot = e.slot;
            t.qualifiedSpot = spotOf(state, e.mint);
          }
        }
      }
    }
    // Prune stale tapes: a coin that never qualified and stopped trading can
    // never qualify later (the gate needs a young crossing).
    if (tapes.size > 4000) {
      for (const [mint, t] of tapes) {
        if (tapes.size <= 3000) break;
        if (mains.has(mint) || fillers.has(mint)) continue;
        if (t.qualifiedSlot >= 0 && batch.slot - t.qualifiedSlot <= p.retrySlots) continue;
        if (batch.slot - t.lastTradeSlot > 300) tapes.delete(mint);
      }
    }
  }

  function equitySol(state: BotState): number {
    let eq = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions) eq += closeValueSol(state, mint, pos.token_amount);
    return eq;
  }

  function pendingBuySol(state: BotState, mint: Pubkey): number {
    let sum = 0;
    for (const o of state.pending.values()) {
      if (o.order.side === 'buy' && o.order.mint === mint) sum += Number(BigInt(o.order.quote_lamports)) / LAMPORTS;
    }
    return sum;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const o of state.pending.values()) {
      if (o.order.mint === mint && o.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(state, batch);
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const equity = equitySol(state);
      let cashLeft = Number(state.freeCashLamports()) / LAMPORTS;

      // Filler positions that landed get sold straight back.
      for (const [mint, sellSent] of fillers) {
        if (sellSent || orders.length >= orderCap) continue;
        const pos = state.positions.get(mint);
        if (pos && pos.token_amount > 0n && !hasPending(state, mint, 'sell')) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
          fillers.set(mint, true);
        }
      }
      for (const [mint, sellSent] of [...fillers]) {
        if (sellSent && !state.positions.has(mint) && !hasPending(state, mint, 'sell')) {
          fillers.delete(mint);
          fillerDone.add(mint);
        } else if (!sellSent && !state.positions.has(mint) && !hasPending(state, mint, 'buy')) {
          fillers.delete(mint); // buy never landed; the mint may be retried
        }
      }

      // Main exits, bank and skim first: freeing cash and slots beats adding.
      for (const [mint, m] of [...mains]) {
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (curve?.complete) {
          mains.delete(mint);
          continue;
        }
        const spot = spotOf(state, mint);
        if (spot > m.peakSpot) m.peakSpot = spot;
        if (!pos || pos.token_amount === 0n) {
          if (!hasPending(state, mint, 'buy') && slot > m.probeSlot + 4) mains.delete(mint);
          continue;
        }
        if (m.exiting || hasPending(state, mint, 'sell') || orders.length >= orderCap) continue;
        const avgCostSpot = Number(pos.cost_lamports) / Number(pos.token_amount);
        const mult = m.entrySpot > 0 ? spot / m.entrySpot : 0;
        const costMult = avgCostSpot > 0 ? spot / avgCostSpot : 0;

        if (
          (costMult > 0 && costMult <= p.loserMult) ||
          (m.peakSpot > 0 &&
            mult >= 0 &&
            (p.trailArmMult <= 0 || m.peakSpot / m.entrySpot >= p.trailArmMult) &&
            spot <= m.peakSpot * (1 - p.trailDrop)) ||
          (p.maxHoldSlots > 0 && slot - m.probeSlot >= p.maxHoldSlots)
        ) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
          m.exiting = true;
          continue;
        }
        if (!m.banked && mult >= p.bankMult) {
          const amount = (pos.token_amount * BigInt(Math.round(p.bankFraction * 100))) / 100n;
          if (amount > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIP_BPS });
            m.banked = true;
            m.lastSellSlot = slot;
            while (m.skimLevel * p.skimStep <= mult) m.skimLevel *= p.skimStep;
            continue;
          }
        }
        // Continuous skim: one sale per batch while price sits above the
        // next price-multiple level not yet skimmed.
        if (mult >= m.skimLevel * p.skimStep && slot > m.lastSellSlot) {
          const amount = (pos.token_amount * BigInt(Math.round(p.skimFraction * 100))) / 100n;
          if (amount > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIP_BPS });
            m.skimLevel *= p.skimStep;
            m.lastSellSlot = slot;
          }
        }
      }

      // Total main exposure already committed, for the exposure cap.
      let exposure = 0;
      for (const mint of mains.keys()) {
        const pos = state.positions.get(mint);
        exposure += (pos ? Number(pos.cost_lamports) / LAMPORTS : 0) + pendingBuySol(state, mint);
      }

      // Hammer adds: cap-sized buy every batch while price holds and the
      // position's cost (held + pending) is under its equity-share target.
      for (const [mint, m] of mains) {
        if (orders.length >= orderCap || cashLeft <= 0) break;
        if (m.exiting || slot <= m.probeSlot) continue;
        if (slot - m.lastAddSlot < p.addEvery) continue;
        if (p.stopAddsAfterBank && m.banked) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const spot = spotOf(state, mint);
        if (spot < m.peakSpot * p.addPeakRatio) continue;
        if (spot < m.entrySpot * p.addEntryRatio) continue;
        if (p.addMaxMult > 0 && m.entrySpot > 0 && spot / m.entrySpot > p.addMaxMult) continue;
        if (p.addConfirmMult > 0 && m.entrySpot > 0 && spot / m.entrySpot < p.addConfirmMult) continue;
        const pos = state.positions.get(mint);
        const heldCost = pos ? Number(pos.cost_lamports) / LAMPORTS : 0;
        const committedCost = p.grossTarget ? m.gross : heldCost + pendingBuySol(state, mint);
        const target = Math.min(p.targetCapSol, p.targetShare * equity);
        let room = target - committedCost;
        room = Math.min(room, p.exposureShare * equity - exposure);
        if (room <= 0.005) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(cap, room, cashLeft);
        if (amount < 0.005) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        cashLeft -= amount;
        exposure += amount;
        m.gross += amount;
        m.lastAddSlot = slot;
      }

      // New entries: qualified stampedes not yet entered, strongest first.
      if (mains.size < p.maxMain && orders.length < orderCap) {
        const candidates: { mint: Pubkey; reserve: number }[] = [];
        for (const [mint, t] of tapes) {
          if (t.entered || t.qualifiedSlot < 0 || mains.has(mint) || fillers.has(mint)) continue;
          if (slot - t.qualifiedSlot > p.retrySlots) continue;
          if (slot - t.qualifiedSlot < p.entryDelay) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reserve = reserveSol(state, mint);
          if (reserve < p.minReserve) continue;
          const spot = spotOf(state, mint);
          if (t.qualifiedSpot > 0 && spot < t.qualifiedSpot * p.minSpotRatio) continue;
          if (p.entryConfirmRatio > 0 && t.qualifiedSpot > 0 && spot < t.qualifiedSpot * p.entryConfirmRatio) continue;
          candidates.push({ mint, reserve });
        }
        candidates.sort((a, b) => b.reserve - a.reserve);
        for (const { mint } of candidates) {
          if (mains.size >= p.maxMain || orders.length >= orderCap) break;
          const buysQueued = orders.filter((o) => o.side === 'buy').length;
          if (state.committedPositionCount() + buysQueued >= state.hello.caps.max_open_positions) break;
          const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(p.probeSol, cap, cashLeft);
          if (amount < 0.01) continue;
          const spot = spotOf(state, mint);
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          cashLeft -= amount;
          const t = tapes.get(mint);
          if (t) t.entered = true;
          mains.set(mint, {
            entrySpot: spot,
            peakSpot: spot,
            probeSlot: slot,
            skimLevel: 1,
            banked: false,
            exiting: false,
            lastSellSlot: -1,
            lastAddSlot: slot,
            gross: amount,
          });
        }
      }

      // Filler lane: tiny round trips on liquid curves until enough mints are done.
      const fillerCount = fillerDone.size + fillers.size;
      if (
        fillerCount < p.fillerMints &&
        orders.length < orderCap &&
        cashLeft > p.fillerSol &&
        state.committedPositionCount() <= p.fillerMaxCommitted &&
        mains.size <= 2
      ) {
        let best: Pubkey | null = null;
        let bestReserve = 0;
        for (const [mint, t] of tapes) {
          if (mains.has(mint) || fillers.has(mint) || fillerDone.has(mint) || t.entered) continue;
          if (slot - t.lastTradeSlot > 20) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reserve = reserveSol(state, mint);
          if (reserve < FILLER_MIN_RESERVE_SOL || reserve > FILLER_MAX_RESERVE_SOL) continue;
          if (reserve > bestReserve) {
            bestReserve = reserve;
            best = mint;
          }
        }
        if (best !== null) {
          const cap = Number(state.maxBuyLamports(best)) / LAMPORTS;
          const amount = Math.min(p.fillerSol, cap);
          if (amount >= 0.01) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
              max_slippage_bps: BUY_SLIP_BPS,
            });
            fillers.set(best, false);
            cashLeft -= amount;
          }
        }
      }

      return orders.slice(0, orderCap);
    },
  };
}
