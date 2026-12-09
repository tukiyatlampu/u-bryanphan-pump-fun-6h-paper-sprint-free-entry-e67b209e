// Regime-gated continuation strategy for the pump.fun bonding-curve
// replay (agent-fun/replay/v2). Paper money only; the harness owns fills.
//
// Core idea: on a constant-product curve, profit comes from buyers who
// arrive after us, so we only buy coins that already hold a meaningful
// real SOL reserve and are still absorbing net inflow from many distinct
// wallets. Launches are not sniped (demand unproven, bundled dumps) and
// dips are not bought (usually the start of a death spiral); both still
// have to clear roughly 125 bps of curve fees per side plus 2 slots of
// latency. Size is earned: a small first buy, then pyramiding only while
// the liquidation return is already positive and fresh net flow keeps
// arriving. A global flow regime gate tightens entries when the whole
// sampled universe is net-selling, and a staged equity brake first
// shrinks, then stops and liquidates the main lane. A separate tiny
// probe lane banks the guardrail's 20 distinct round trips of at least
// 0.01 SOL at a small known fee cost so the selective lane never has to
// overtrade to qualify.
//
// Deterministic: no clock, no randomness, no I/O, no environment reads.
// Map iteration follows the batch stream and ties break by mint string,
// so two executions of one window emit identical order logs.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const toSol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const toLamports = (solAmount: number): bigint =>
  BigInt(Math.round(solAmount * LAMPORTS));

// Entry window for the main lane.
const MIN_RESERVE_SOL = 14;
const MAX_RESERVE_SOL = 65;
const MIN_AGE_SLOTS = 64;
const MAX_AGE_SLOTS = 7200;
const TAPE_SLOTS = 64;
const MIN_TAPE_TRADES = 10;
const MIN_TAPE_BUYERS = 6;
const MIN_NET_FLOW_SOL = 1.0;
const MAX_SELL_SHARE = 0.35;
const MIN_RUNUP = 0.03;
const MAX_RUNUP = 0.18;
const MAX_RUNUP_256 = 0.6;
const CREATOR_SELL_VETO_SLOTS = 256;

// Sizing: small first, pyramid into strength, hard per-coin cap.
const FIRST_BUY_SOL = 0.12;
const ADD_BUY_SOL = 0.35;
const MAX_STAKE_SOL = 0.9;
const MAX_ADDS = 6;
const ADD_MIN_RETURN = 0.07;
const ADD_MIN_RECENT_FLOW_SOL = 0.15;
const ADD_COOLDOWN_SLOTS = 16;
const MAX_MAIN_POSITIONS = 4;

// Exits, measured on liquidation value after curve fees versus cost.
const TAKE_PROFIT = 0.5;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.2;
const SOFT_TIME_SLOTS = 384;
const SOFT_TIME_MIN_RETURN = 0.03;
const HARD_TIME_SLOTS = 1200;

// Slippage guards in bps: tight-ish buys, wider emergency exits.
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 800;
const EMERGENCY_SELL_SLIPPAGE_BPS = 2500;

// Guardrail probe lane.
const PROBE_TARGET_TRIPS = 26;
const PROBE_BUY_SOL = 0.02;
const PROBE_MIN_RESERVE_SOL = 5;
const PROBE_MAX_RESERVE_SOL = 65;
const PROBE_TAPE_SLOTS = 32;

// Account brake, staged: shrink at the soft line, stop at the hard line.
const BRAKE_SOFT_SOL = 0.6;
const BRAKE_HARD_SOL = 1.0;

// Regime gate: net flow of the whole sampled universe over this span.
const REGIME_SLOTS = 512;
const REGIME_COLD_NET_SOL = -1.5;

interface TapePrint {
  slot: number;
  buy: boolean;
  solAmount: number;
  user: string;
  price: number;
}

interface CoinWatch {
  creator: string | null;
  creatorSellSlot: number;
  tape: TapePrint[];
  mainTried: boolean;
}

interface PositionMeta {
  lane: 'main' | 'probe';
  openedSlot: number;
  peakReturn: number;
  adds: number;
  lastAddSlot: number;
  forceSell: boolean;
}

interface WindowStats {
  trades: number;
  buyers: number;
  netFlowSol: number;
  recentNetFlowSol: number;
  sellShare: number;
  runup: number | null;
  covered: boolean;
}

export function createStrategy() {
  const watch = new Map<string, CoinWatch>();
  const meta = new Map<string, PositionMeta>();
  const boughtSol = new Map<string, number>();
  const tripMints = new Set<string>();
  const regimeTape: { slot: number; signedSol: number }[] = [];
  let startCashSol: number | null = null;
  let brakeHard = false;

  const watchOf = (mint: string): CoinWatch => {
    let w = watch.get(mint);
    if (w === undefined) {
      w = { creator: null, creatorSellSlot: -1, tape: [], mainTried: false };
      watch.set(mint, w);
    }
    return w;
  };

  const spotOf = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0;
    return Number(curve.virtual_quote_reserves) /
      Number(curve.virtual_token_reserves);
  };

  // Constant-product sell quote for the whole holding, less curve fees.
  const liquidationSol = (
    state: BotState,
    mint: string,
    tokens: bigint,
  ): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const t = Number(tokens);
    if (vt <= 0 || vq <= 0 || t <= 0) return 0;
    return ((t * vq) / (vt + t) / LAMPORTS) * (1 - 0.0125);
  };

  function ingest(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const amount = Number(fill.quote_lamports) / LAMPORTS;
      if (fill.side === 'buy') {
        boughtSol.set(fill.mint, (boughtSol.get(fill.mint) ?? 0) + amount);
        if (!meta.has(fill.mint)) {
          meta.set(fill.mint, {
            lane: 'main',
            openedSlot: batch.slot,
            peakReturn: -1,
            adds: 0,
            lastAddSlot: -1_000_000,
            forceSell: false,
          });
        }
      } else {
        if ((boughtSol.get(fill.mint) ?? 0) >= 0.01) tripMints.add(fill.mint);
        if (!state.positions.has(fill.mint)) meta.delete(fill.mint);
      }
    }
    for (const event of batch.events) {
      const w = watchOf(event.mint);
      if (event.event === 'CreateEvent') {
        w.creator = event.creator;
      } else if (event.event === 'TradeEvent') {
        const amount = Number(event.quote_amount) / LAMPORTS;
        w.tape.push({
          slot: event.slot,
          buy: event.is_buy,
          solAmount: amount,
          user: event.user,
          price: spotOf(state, event.mint),
        });
        regimeTape.push({
          slot: event.slot,
          signedSol: event.is_buy ? amount : -amount,
        });
        if (w.creator !== null && event.user === w.creator && !event.is_buy) {
          w.creatorSellSlot = event.slot;
          const m = meta.get(event.mint);
          if (m !== undefined && m.lane === 'main') m.forceSell = true;
        }
        const cutoff = event.slot - 900;
        let drop = 0;
        while (drop < w.tape.length && w.tape[drop].slot < cutoff) drop += 1;
        if (drop > 0) w.tape.splice(0, drop);
        if (w.tape.length > 4000) w.tape.splice(0, w.tape.length - 4000);
      }
    }
    const regimeCutoff = batch.slot - REGIME_SLOTS;
    let drop = 0;
    while (drop < regimeTape.length && regimeTape[drop].slot < regimeCutoff) {
      drop += 1;
    }
    if (drop > 0) regimeTape.splice(0, drop);
  }

  function windowStats(
    w: CoinWatch,
    now: number,
    span: number,
    spot: number,
  ): WindowStats {
    const from = now - span;
    let trades = 0;
    let buySol = 0;
    let sellSol = 0;
    let recentNet = 0;
    let anchor: number | null = null;
    const buyers = new Set<string>();
    for (const print of w.tape) {
      if (print.slot <= from) {
        if (print.price > 0) anchor = print.price;
        continue;
      }
      if (print.slot > now) continue;
      trades += 1;
      if (print.buy) {
        buySol += print.solAmount;
        if (print.user !== '') buyers.add(print.user);
      } else {
        sellSol += print.solAmount;
      }
      if (print.slot > now - span / 4) {
        recentNet += print.buy ? print.solAmount : -print.solAmount;
      }
    }
    const volume = buySol + sellSol;
    return {
      trades,
      buyers: buyers.size,
      netFlowSol: buySol - sellSol,
      recentNetFlowSol: recentNet,
      sellShare: volume > 0 ? sellSol / volume : 1,
      runup: anchor !== null && anchor > 0 && spot > 0
        ? spot / anchor - 1
        : null,
      covered: anchor !== null,
    };
  }

  function regimeNetSol(): number {
    let net = 0;
    for (const print of regimeTape) net += print.signedSol;
    return net;
  }

  function qualifies(
    state: BotState,
    mint: string,
    coldRegime: boolean,
  ): { ok: boolean; score: number; buyers: number } {
    const no = { ok: false, score: 0, buyers: 0 };
    const curve = state.curves.get(mint);
    const w = watch.get(mint);
    if (curve === undefined || w === undefined || curve.complete) return no;
    if (w.mainTried) return no;
    const reserve = toSol(curve.real_quote_reserves);
    if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) return no;
    if (curve.created_slot === null) return no;
    const age = state.slot - curve.created_slot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return no;
    if (
      w.creatorSellSlot >= 0 &&
      state.slot - w.creatorSellSlot <= CREATOR_SELL_VETO_SLOTS
    ) {
      return no;
    }
    const spot = spotOf(state, mint);
    const stats = windowStats(w, state.slot, TAPE_SLOTS, spot);
    if (!stats.covered) return no;
    // In a cold regime the same coin must prove more demand to qualify.
    const minBuyers = coldRegime ? MIN_TAPE_BUYERS + 2 : MIN_TAPE_BUYERS;
    const minFlow = coldRegime ? MIN_NET_FLOW_SOL * 1.5 : MIN_NET_FLOW_SOL;
    if (stats.trades < MIN_TAPE_TRADES || stats.buyers < minBuyers) return no;
    if (stats.netFlowSol < minFlow || stats.recentNetFlowSol <= 0) return no;
    if (stats.sellShare > MAX_SELL_SHARE) return no;
    if (
      stats.runup === null || stats.runup < MIN_RUNUP ||
      stats.runup > MAX_RUNUP
    ) {
      return no;
    }
    const longStats = windowStats(w, state.slot, 256, spot);
    if (longStats.runup !== null && longStats.runup > MAX_RUNUP_256) return no;
    const virtualReserve = toSol(curve.virtual_quote_reserves);
    const score = virtualReserve > 0 ? stats.netFlowSol / virtualReserve : 0;
    return { ok: true, score, buyers: stats.buyers };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startCashSol === null) startCashSol = toSol(state.cash);
    ingest(state, batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
      else pendingSells.add(pending.order.mint);
    }

    // Marked equity drives the staged brake.
    let equity = toSol(state.cash);
    for (const [mint, holding] of state.positions) {
      equity += liquidationSol(state, mint, holding.token_amount);
    }
    const drawdown = startCashSol === null ? 0 : startCashSol - equity;
    if (drawdown >= BRAKE_HARD_SOL) brakeHard = true;
    const brakeSoft = drawdown >= BRAKE_SOFT_SOL;
    const coldRegime = regimeNetSol() < REGIME_COLD_NET_SOL;

    // Exits first: freeing a slot matters more than opening a new one.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let m = meta.get(mint);
      if (m === undefined) {
        m = {
          lane: 'main',
          openedSlot: state.slot,
          peakReturn: -1,
          adds: 0,
          lastAddSlot: -1_000_000,
          forceSell: false,
        };
        meta.set(mint, m);
      }
      const cost = toSol(holding.cost_lamports);
      const ret = cost > 0
        ? liquidationSol(state, mint, holding.token_amount) / cost - 1
        : 0;
      if (ret > m.peakReturn) m.peakReturn = ret;
      const heldSlots = state.slot - m.openedSlot;
      let sell = false;
      let emergency = false;
      if (m.lane === 'probe') {
        sell = true; // probes leave on the first batch after the fill
      } else if (m.forceSell || brakeHard) {
        sell = true;
        emergency = true;
      } else if (ret <= STOP_LOSS) {
        sell = true;
        emergency = true;
      } else if (ret >= TAKE_PROFIT) {
        sell = true;
      } else if (
        m.peakReturn >= TRAIL_ARM && ret <= m.peakReturn - TRAIL_GIVEBACK
      ) {
        sell = true;
      } else if (heldSlots >= HARD_TIME_SLOTS) {
        sell = true;
      } else if (heldSlots >= SOFT_TIME_SLOTS && ret < SOFT_TIME_MIN_RETURN) {
        sell = true;
      }
      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: emergency
            ? EMERGENCY_SELL_SLIPPAGE_BPS
            : SELL_SLIPPAGE_BPS,
        });
        pendingSells.add(mint);
        free -= txFee;
      }
    }

    // Pyramid only into confirmed strength, never in a cold regime or
    // past the soft brake line.
    if (!brakeHard && !brakeSoft && !coldRegime) {
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        const m = meta.get(mint);
        if (m === undefined || m.lane !== 'main' || m.forceSell) continue;
        if (m.adds >= MAX_ADDS) continue;
        if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
        if (state.slot - m.openedSlot < ADD_COOLDOWN_SLOTS) continue;
        if (state.slot - m.lastAddSlot < ADD_COOLDOWN_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const cost = toSol(holding.cost_lamports);
        if (cost >= MAX_STAKE_SOL) continue;
        const ret = cost > 0
          ? liquidationSol(state, mint, holding.token_amount) / cost - 1
          : 0;
        if (ret < ADD_MIN_RETURN) continue;
        const w = watch.get(mint);
        if (w === undefined) continue;
        const stats = windowStats(w, state.slot, TAPE_SLOTS, spotOf(state, mint));
        if (
          stats.netFlowSol <= 0 ||
          stats.recentNetFlowSol < ADD_MIN_RECENT_FLOW_SOL
        ) {
          continue;
        }
        const target = toLamports(Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - cost));
        const cap = state.maxBuyLamports(mint);
        const amount = target < cap ? target : cap;
        if (amount < toLamports(0.01) || free < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuys.add(mint);
        free -= amount + txFee;
        m.adds += 1;
        m.lastAddSlot = state.slot;
        m.peakReturn = -1; // trailing peak restarts on the blended cost
      }
    }

    // New main entries, best flow-per-reserve first.
    let mainOpen = 0;
    for (const m of meta.values()) if (m.lane === 'main') mainOpen += 1;
    const room = state.hello.caps.max_open_positions -
      state.committedPositionCount() -
      orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint))
        .length;
    if (!brakeHard && mainOpen < MAX_MAIN_POSITIONS && room > 0) {
      const candidates: { mint: string; score: number; buyers: number }[] = [];
      const seen = new Set<string>();
      for (const event of batch.events) {
        if (event.event !== 'TradeEvent' || seen.has(event.mint)) continue;
        seen.add(event.mint);
        if (state.positions.has(event.mint) || pendingBuys.has(event.mint)) {
          continue;
        }
        const q = qualifies(state, event.mint, coldRegime);
        if (q.ok) {
          candidates.push({ mint: event.mint, score: q.score, buyers: q.buyers });
        }
      }
      candidates.sort((a, b) =>
        b.score !== a.score
          ? b.score - a.score
          : b.buyers !== a.buyers
            ? b.buyers - a.buyers
            : a.mint < b.mint
              ? -1
              : 1
      );
      let slotsLeft = Math.min(MAX_MAIN_POSITIONS - mainOpen, room);
      const firstBuy = brakeSoft || coldRegime
        ? FIRST_BUY_SOL / 2
        : FIRST_BUY_SOL;
      for (const candidate of candidates) {
        if (slotsLeft <= 0 || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(candidate.mint);
        const target = toLamports(firstBuy);
        const amount = target < cap ? target : cap;
        if (amount < toLamports(0.01) || free < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuys.add(candidate.mint);
        free -= amount + txFee;
        slotsLeft -= 1;
        mainOpen += 1;
        watchOf(candidate.mint).mainTried = true;
        meta.set(candidate.mint, {
          lane: 'main',
          openedSlot: state.slot,
          peakReturn: -1,
          adds: 0,
          lastAddSlot: -1_000_000,
          forceSell: false,
        });
      }
    }

    // Guardrail probe lane: one tiny round trip at a time until the
    // distinct-coin quota is banked with margin. Probes keep running
    // even when the main lane is braked; qualifying is not optional.
    let probeInFlight = 0;
    for (const [mint, m] of meta) {
      if (m.lane === 'probe' && (state.positions.has(mint) || pendingBuys.has(mint))) {
        probeInFlight += 1;
      }
    }
    const committedNow = state.committedPositionCount() +
      orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint))
        .length;
    if (
      tripMints.size + probeInFlight < PROBE_TARGET_TRIPS &&
      committedNow < state.hello.caps.max_open_positions &&
      orders.length < maxOrders
    ) {
      const seen = new Set<string>();
      for (const event of batch.events) {
        if (event.event !== 'TradeEvent' || seen.has(event.mint)) continue;
        seen.add(event.mint);
        const mint = event.mint;
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        if (tripMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const w = watch.get(mint);
        if (curve === undefined || w === undefined || curve.complete) continue;
        const reserve = toSol(curve.real_quote_reserves);
        if (reserve < PROBE_MIN_RESERVE_SOL || reserve > PROBE_MAX_RESERVE_SOL) {
          continue;
        }
        // A probe still has to exit next batch: skip coins whose creator
        // just sold or whose tape is sell-dominated, since those probes
        // are the ones that bleed fees and can fail to round-trip at all,
        // wasting the slot the guardrail pace depends on.
        if (
          w.creatorSellSlot >= 0 &&
          state.slot - w.creatorSellSlot <= 64
        ) {
          continue;
        }
        const stats = windowStats(w, state.slot, PROBE_TAPE_SLOTS, spotOf(state, mint));
        if (stats.buyers < 2 || stats.netFlowSol < 0) continue;
        if (stats.sellShare > 0.65) continue;
        const cap = state.maxBuyLamports(mint);
        const target = toLamports(PROBE_BUY_SOL);
        const amount = target < cap ? target : cap;
        if (amount < toLamports(0.015) || free < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        meta.set(mint, {
          lane: 'probe',
          openedSlot: state.slot,
          peakReturn: -1,
          adds: MAX_ADDS,
          lastAddSlot: -1_000_000,
          forceSell: false,
        });
        break; // one probe at a time; it frees its slot next batch
      }
    }

    return orders;
  }

  return { onBatch };
}
