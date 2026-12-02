// Highwater — a tokenized-stock trend bot for agent-fun/bars-replay/v1.
//
// Idea: on-chain pool prices for xStocks move in steps and trend intraday,
// most of all around the US session. Highwater buys strength early: a
// 5-minute thrust while the asset sits at its trailing-800-minute high, in
// an uptrend (close above EMA120, 240-minute return positive) and ranked
// top-2 of the four names by 240-minute momentum. Winners ride behind a
// volatility-scaled trailing stop; losers are cut by the same stop, by a
// 240-minute trend break, or by a time stop on dead positions. Position
// size scales inversely with 1-minute volatility so each name risks a
// similar amount per bar. A two-level activity floor late in the window
// adds small trend-aligned trades only when the filled-trade pace would
// otherwise miss the 20-trade guardrail.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const TOTAL_BARS = 1440;

// entry
const THRUST_K = 5;
const THRUST_BPS = 26;
const HI_W = 800;
const HI_GAP_BPS = 12;
const R240_MIN = 10;
const TOPK = 2;
const EMA_SLOW = 120;
// exits
const TRAIL_MIN_BPS = 100;
const TRAIL_VOL = 7.5;
const TREND_EXIT_BPS = -15;
const TIME_STOP = 300;
const TIME_GAIN_BPS = 20;
const COOLDOWN = 70;
// sizing
const BASE_SIZE_USDC = 640;
const VOL_REF_BPS = 4.0;
const MAX_POS = 4;
const MIN_BUY_USDC = 10;
// an exceptional thrust is a stronger stale-price catch-up: bet bigger on it
const SIZEUP_BPS = 45;
const SIZEUP_MULT = 1.3;
// once a position is up this much, tighten the trail to lock in spike gains
const TIGHTEN_GAIN_BPS = 200;
const TIGHTEN_MIN_BPS = 60;
const TIGHTEN_VOL = 5.0;
// activity floor
const FLOOR_TARGET = 25;
const FLOOR_L1_BARS = 55;
const FLOOR_L2_BARS = 26;
const F1_THRUST_BPS = 10;
const F1_GAP_BPS = 70;
const F1_R240_MIN = -5;
const F1_SIZE_USDC = 60;
const F2_THRUST_BPS = 2;
const F2_R240_MIN = -80;
const F2_SIZE_USDC = 40;
const F2_TRAIL_BPS = 50;
const F2_HOLD = 35;
// slippage guards (bps from latest close)
const BUY_SLIP_BPS = 200;
const SELL_SLIP_BPS = 800;

interface SymState {
  closes: number[];
  ema: number | null;
  peak: number;
  entrySeq: number;
  floorLvl: number; // 0 = main position, 1/2 = floor position
  cdUntil: number;
  exitPeak: number;
  pendingBuy: boolean;
  pendingSell: boolean;
  hasBar: boolean;
}

const syms = new Map<string, SymState>();
let tradesFilled = 0;
let quoteScale = 6;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [], ema: null, peak: 0, entrySeq: -1, floorLvl: 0,
      cdUntil: -1, exitPeak: 0, pendingBuy: false, pendingSell: false, hasBar: false,
    };
    syms.set(symbol, s);
  }
  return s;
}

function retBps(cs: number[], k: number): number {
  if (cs.length <= k) return 0;
  return (cs[cs.length - 1] / cs[cs.length - 1 - k] - 1) * 10000;
}

function rmsBps(cs: number[], k = 120): number {
  if (cs.length <= 2) return 5;
  const from = Math.max(1, cs.length - k);
  let sum = 0;
  let n = 0;
  for (let i = from; i < cs.length; i++) {
    const r = Math.log(cs[i] / cs[i - 1]) * 10000;
    sum += r * r;
    n++;
  }
  return n > 0 ? Math.sqrt(sum / n) : 5;
}

function gapBps(cs: number[], w: number): number {
  const c = cs[cs.length - 1];
  const from = Math.max(0, cs.length - 1 - w);
  let hi = 0;
  for (let i = from; i < cs.length - 1; i++) if (cs[i] > hi) hi = cs[i];
  if (hi <= 0) return 0;
  return (c / hi - 1) * 10000;
}

function usdcToUnits(usdc: number): bigint {
  return BigInt(Math.floor(usdc * 10 ** quoteScale));
}

await runBars({
  onHello(state: BarsState) {
    quoteScale = state.hello.capital.quote_scale;
    for (const s of state.hello.symbols) symState(s.symbol);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = state.seq;
    // 1) record closes, update EMA
    for (const s of syms.values()) s.hasBar = false;
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const st = symState(bar.symbol);
      const c = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      st.closes.push(c);
      st.hasBar = true;
      st.ema = st.ema === null ? c : st.ema + (2 / (EMA_SLOW + 1)) * (c - st.ema);
    }
    // 2) resolve last bar's orders from fills
    for (const fill of batch.fills) {
      const st = symState(fill.symbol);
      if (fill.status === 'filled') {
        tradesFilled++;
        if (fill.side === 'buy') {
          st.pendingBuy = false;
          st.entrySeq = seq;
          const c = st.closes[st.closes.length - 1] ?? 0;
          if (c > st.peak) st.peak = c;
        } else {
          st.pendingSell = false;
          if (st.floorLvl === 0) {
            st.exitPeak = st.peak;
            st.cdUntil = seq + COOLDOWN;
          }
          st.peak = 0;
          st.entrySeq = -1;
          st.floorLvl = 0;
        }
      } else {
        if (fill.side === 'buy') {
          st.pendingBuy = false;
          st.peak = 0;
          st.entrySeq = -1;
          st.floorLvl = 0;
          st.cdUntil = Math.max(st.cdUntil, seq + 3);
        } else {
          st.pendingSell = false;
        }
      }
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const r240 = new Map<string, number>();
    for (const s of symbols) r240.set(s, retBps(symState(s).closes, 240));
    const ranked = [...symbols].sort((a, b) => (r240.get(b) ?? 0) - (r240.get(a) ?? 0));
    const rank = new Map<string, number>();
    ranked.forEach((s, i) => rank.set(s, i));

    const orders: OrderInput[] = [];
    let cashAvail = state.cash;

    const heldNow = (s: string): boolean => state.positions.has(s) || symState(s).pendingBuy;
    const closeOf = (s: string): number => {
      const cs = symState(s).closes;
      return cs.length > 0 ? cs[cs.length - 1] : 0;
    };
    const mainSizeUsdc = (s: string): number => {
      const cs = symState(s).closes;
      let size = BASE_SIZE_USDC * Math.sqrt(VOL_REF_BPS / Math.max(rmsBps(cs), 1));
      if (retBps(cs, THRUST_K) > SIZEUP_BPS) size *= SIZEUP_MULT;
      return size;
    };
    const mainSignal = (s: string): boolean => {
      const st = symState(s);
      const cs = st.closes;
      if (cs.length <= 240 || !st.hasBar || st.ema === null) return false;
      const c = cs[cs.length - 1];
      if (seq < st.cdUntil && c <= st.exitPeak) return false;
      return (
        retBps(cs, THRUST_K) > THRUST_BPS &&
        gapBps(cs, HI_W) > -HI_GAP_BPS &&
        c > st.ema &&
        (r240.get(s) ?? 0) > R240_MIN &&
        (rank.get(s) ?? 99) < TOPK
      );
    };
    const sendBuy = (s: string, usdc: number, lvl: number): boolean => {
      const room = (state.weightRoom(s) * 97n) / 100n;
      let units = usdcToUnits(usdc);
      if (units > room) units = room;
      if (units > cashAvail) units = cashAvail;
      if (units < usdcToUnits(MIN_BUY_USDC)) return false;
      orders.push({ side: 'buy', symbol: s, notional_quote_units: units, max_slippage_bps: BUY_SLIP_BPS });
      cashAvail -= units;
      const st = symState(s);
      st.pendingBuy = true;
      st.floorLvl = lvl;
      const c = closeOf(s);
      if (c > st.peak) st.peak = c;
      return true;
    };

    // 3) exits
    for (const s of symbols) {
      const pos = state.positions.get(s);
      if (pos === undefined) continue;
      const st = symState(s);
      if (st.pendingSell) continue;
      const c = closeOf(s);
      if (c <= 0) continue;
      if (c > st.peak) st.peak = c;
      const age = st.entrySeq >= 0 ? seq - st.entrySeq : 0;
      const avgCost = pos.qty > 0n ? Number(pos.cost) / Number(pos.qty) : 0;
      // avg cost is in quote units per raw qty unit; compare via value instead:
      const posValue = state.value(s, pos.qty);
      const gainBps = pos.cost > 0n ? (Number(posValue) / Number(pos.cost) - 1) * 10000 : 0;
      void avgCost;
      let exitNow = false;
      if (st.floorLvl === 2) {
        exitNow = (st.peak > 0 && (c / st.peak - 1) * 10000 < -F2_TRAIL_BPS) || age >= F2_HOLD;
      } else {
        let stop = Math.max(TRAIL_MIN_BPS, TRAIL_VOL * rmsBps(st.closes));
        if (gainBps > TIGHTEN_GAIN_BPS) {
          stop = Math.max(TIGHTEN_MIN_BPS, TIGHTEN_VOL * rmsBps(st.closes));
        }
        exitNow =
          (st.peak > 0 && (c / st.peak - 1) * 10000 < -stop) ||
          (r240.get(s) ?? 0) < TREND_EXIT_BPS ||
          (age >= TIME_STOP && gainBps < TIME_GAIN_BPS);
      }
      if (exitNow) {
        orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
        st.pendingSell = true;
      }
    }

    // 4) main entries and floor-position upgrades
    let nHeld = symbols.filter((s) => heldNow(s) && !symState(s).pendingSell).length;
    for (const s of symbols) {
      const st = symState(s);
      if (heldNow(s)) {
        if (st.floorLvl > 0 && !st.pendingSell && mainSignal(s)) {
          const pos = state.positions.get(s);
          const curValUsdc = pos === undefined ? 0 : Number(state.value(s, pos.qty)) / 10 ** quoteScale;
          const want = mainSizeUsdc(s) - curValUsdc;
          if (want >= MIN_BUY_USDC && sendBuy(s, want, 0)) {
            // upgraded to a main position
          }
        }
        continue;
      }
      if (nHeld >= MAX_POS) continue;
      if (mainSignal(s) && sendBuy(s, mainSizeUsdc(s), 0)) nHeld++;
    }

    // 5) activity floor: keep the filled-trade pace on track for the guardrail
    const tradesSoFar = tradesFilled + orders.length;
    const need = FLOOR_TARGET - tradesSoFar;
    const barsLeft = TOTAL_BARS - seq;
    let level = 0;
    if (need > 0 && seq >= 720 && barsLeft < need * FLOOR_L1_BARS) level = 1;
    if (need > 0 && seq >= 1000 && barsLeft < need * FLOOR_L2_BARS) level = 2;
    if (level > 0) {
      for (const s of symbols) {
        if (heldNow(s) || nHeld >= MAX_POS) continue;
        const st = symState(s);
        const cs = st.closes;
        if (cs.length <= 240 || !st.hasBar || st.ema === null) continue;
        const c = cs[cs.length - 1];
        const thrust = retBps(cs, THRUST_K);
        let ok = false;
        let size = 0;
        if (level === 1) {
          ok = thrust > F1_THRUST_BPS && gapBps(cs, HI_W) > -F1_GAP_BPS && (r240.get(s) ?? 0) > F1_R240_MIN && c > st.ema;
          size = F1_SIZE_USDC;
        } else {
          ok = thrust > F2_THRUST_BPS && (r240.get(s) ?? 0) > F2_R240_MIN;
          size = F2_SIZE_USDC;
        }
        if (ok && sendBuy(s, size, level)) nHeld++;
      }
    }

    return orders;
  },
});
