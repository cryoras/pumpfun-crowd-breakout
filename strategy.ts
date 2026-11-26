// Crowd-breakout paper bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea: most pump.fun coins die quietly; the ones that pay are the ones a
// growing crowd is piling into while the price breaks out. This bot buys
// only that combination, and nothing else:
//
//   1. BREAKOUT — the price just printed above the high of the last
//      `hiWindow` slots. A coin drifting sideways or bouncing off a low is
//      not a breakout, however loud its tape looks.
//   2. CROWD GROWTH — the number of distinct buyers in the recent window
//      is at least `minBuyers` AND at least `buyerGrowth` times the distinct
//      buyers in the window before it. One wallet buying a lot is a whale,
//      not a crowd; the crowd has to be arriving.
//   3. INFLOW — at least `minGrossBuySol` gross buy SOL and `minNetSol` net
//      SOL (buys minus sells) over the recent window, and no single buyer
//      took more than `maxBuyerShare` of the window's buy SOL.
//   4. LIQUIDITY + AGE — the curve holds `minRqSol..maxRqSol` real SOL and
//      is at least `minAge` slots old, so instant launch dumps are skipped.
//
// Sizing is staged: a first buy of `firstSol`, then adds of `addSol` on
// later batches while the breakout still holds and the price stepped up
// from the last add, up to `stakeSol` per coin. Every buy is capped by the
// harness's 1%-of-real-reserve per-reply cap (with a 3% safety margin),
// so a position is built over several batches, never in one shove.
//
// Exits, in order of urgency:
//   - creator sell: the curve's creator sells while we hold -> exit at once.
//   - hard stop: liquidation value below cost * (1 - stopLoss).
//   - crowd exit: net SOL over the last `flowExitWindow` slots below
//     -flowExitSol (the crowd is leaving).
//   - partial profit: at +partialTp the bot sells `partialPart` of the
//     position and lets the rest ride under a trailing stop (`trail` below
//     the best value seen since the partial).
//   - stale: held longer than `maxHold` slots without the partial having
//     fired -> exit.
//
// Guardrail pacing: the run must end with a round trip of at least 0.01 SOL
// on each of at least 20 coins. When the bot's own fills or coins lag a
// pace set in block time, it opens tiny probe round trips (`probeSol`) on
// the most liquid curve that traded this slot and sells the probe as soon
// as the buy lands. Probes are a backstop only; the main strategy is
// expected to clear the guardrail on its own.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration is over insertion-ordered maps fed by the batch stream, and
// every decision is a pure function of the hello and the batches seen.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) whose high the price must break above. */
  hiWindow: number;
  /** Recent window (slots) for crowd / flow measurements. */
  flowWindow: number;
  /** Distinct buyers in the recent window, at least. */
  minBuyers: number;
  /** Recent distinct buyers must be at least this multiple of the prior window's. */
  buyerGrowth: number;
  /** Net SOL (buys minus sells) over the recent window, at least. */
  minNetSol: number;
  /** Gross buy SOL over the recent window, at least. */
  minGrossBuySol: number;
  /** Largest single buyer's share of the window's buy SOL, at most. */
  maxBuyerShare: number;
  /** Real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL per position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  firstSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Hard stop: exit when liquidation value < cost * (1 - stopLoss). */
  stopLoss: number;
  /** Partial profit: sell partialPart once value >= cost * (1 + partialTp). */
  partialTp: number;
  partialPart: number;
  /** After the partial, exit the rest when value < peak * (1 - trail). */
  trail: number;
  /** Net SOL over flowExitWindow below -flowExitSol -> exit. */
  flowExitWindow: number;
  flowExitSol: number;
  /** Exit after this many slots held (unless the partial already fired). */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most main positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  hiWindow: 400,
  flowWindow: 60,
  minBuyers: 16,
  buyerGrowth: 1.25,
  minNetSol: 6,
  minGrossBuySol: 18,
  maxBuyerShare: 0.4,
  minRqSol: 3,
  maxRqSol: 70,
  minAge: 200,
  stakeSol: 2.5,
  firstSol: 0.15,
  addSol: 0.8,
  addStep: 0.02,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.2,
  partialTp: 0.6,
  partialPart: 0.5,
  trail: 0.3,
  flowExitWindow: 40,
  flowExitSol: 1.0,
  maxHold: 3600,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 6,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  /** Best liquidation value seen since the partial sale (0 until it fires). */
  peakAfterPartial: number;
  partialTaken: boolean;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.hiWindow, p.flowWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Liquidation value of `tokens` against the latest known reserves (SOL). */
  const liquidationValue = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const t = Number(tokens);
    if (vt + t === 0) return 0;
    const out = (t * vq) / (vt + t);
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    return out * (1 - CURVE_FEE) - tx;
  };

  /** Net SOL (buys minus sells) over the last `w` slots of the tape. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal: breakout + growing crowd + inflow + no dominant buyer. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    // Breakout: latest price above every price in the lookback (excluding the latest trade itself).
    let high = 0;
    let last = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - p.hiWindow) break;
      if (i === t.trades.length - 1) {
        last = tr.price;
        continue;
      }
      if (tr.price > high) high = tr.price;
    }
    if (last <= 0 || high <= 0 || last <= high) return false;
    // Crowd: distinct buyers in the recent window vs the window before it.
    const recent = new Map<string, number>();
    const prior = new Set<string>();
    let buySol = 0;
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - 2 * p.flowWindow) break;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot > now - p.flowWindow) {
        net += signed;
        if (tr.buy) {
          buySol += tr.sol;
          recent.set(tr.user, (recent.get(tr.user) ?? 0) + tr.sol);
        }
      } else if (tr.buy) {
        prior.add(tr.user);
      }
    }
    if (recent.size < p.minBuyers) return false;
    if (recent.size < p.buyerGrowth * Math.max(1, prior.size)) return false;
    if (net < p.minNetSol) return false;
    if (buySol < p.minGrossBuySol) return false;
    let top = 0;
    for (const v of recent.values()) if (v > top) top = v;
    if (buySol <= 0 || top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const devSold = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) devSold.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      const sellPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // 1. Exits first: creator sell, hard stop, crowd exit, trail, stale.
      //    Partial profit sells half and arms the trailing stop on the rest.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = liquidationValue(state, mint, pos.token_amount);
        let exit = false;
        if (devSold.has(mint)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.flowExitWindow) < -p.flowExitSol) exit = true;
        if (!exit && h.partialTaken) {
          if (value > h.peakAfterPartial) h.peakAfterPartial = value;
          if (value < h.peakAfterPartial * (1 - p.trail)) exit = true;
        }
        if (!exit && !h.partialTaken && now - h.opened > p.maxHold) exit = true;
        if (exit) {
          if (sellPending(mint) || orders.length >= cap) continue;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          h.exiting = true;
          continue;
        }
        // Partial profit: sell half once, then trail the rest.
        if (!h.partialTaken && value >= cost * (1 + p.partialTp)) {
          if (sellPending(mint) || orders.length >= cap) continue;
          const half = pos.token_amount / 2n;
          if (half > 0n) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            h.partialTaken = true;
            h.peakAfterPartial = value / 2;
          }
        }
      }

      // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3. Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.firstSol, p.stakeSol);
        } else {
          // Add into strength only: still breaking out, price stepped up from
          // the last add, and the crowd still flowing in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.flowWindow) < p.minNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            invested: amount,
            peakAfterPartial: 0,
            partialTaken: false,
            exiting: false,
            filled: false,
            lastAddPrice: price,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
