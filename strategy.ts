// Launch sniper with a rug filter for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun launches are bundled by the creator's own wallets and dumped within
// slots. The opening tape gives it away. This bot watches every coin from its CreateEvent and
// only buys launches whose first slots look organic: exactly two non-creator buyers, the
// creator's own buy no bigger than 0.5 SOL, and the creator has not sold. Entry must happen
// within 3 slots of creation. After entry it averages in with adds on later batches (dips
// included, down to -20% from the last add), takes profit at +30% over cost, cuts at -20%,
// never holds past 60 slots, and exits immediately if the creator sells.
//
// Parameters came from offline sweeps on the kit's dev window, preferring flat regions of the
// grid over single best cells. Dev window: net about +1.4 SOL on 10 SOL capital, 57 coins,
// max drawdown about 11%. The final window is unseen data; that is a practice score, not a
// forecast. Deterministic by construction: no clock, no randomness, no I/O, iteration only
// over insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** First buy may be decided at most this many slots after creation. */
  maxAge: number;
  /** Lamports aimed at the first buy (the 1%-of-real-reserve cap usually binds first). */
  stakeLamports: number;
  /** Smallest buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Add-on buys after the first, each on a later batch while the coin still qualifies. */
  maxAdds: number;
  /** Lamports per add (again capped at 1% of real reserve). */
  addLamports: number;
  /** Slots to wait between adds. */
  addDelay: number;
  /** Add only if price is at most this far below the last add's decision price (bps, negative). */
  addStepBps: number;
  /** Creator's create-slot buy must not exceed this (lamports). */
  maxDevBuy: number;
  /** Distinct non-creator buyers required in the opening tape: exactly this many. */
  buyersWanted: number;
  /** Real SOL reserve at entry must not exceed this (lamports). */
  maxRealSol: number;
  /** Exit at this gain over cost (bps). */
  tpBps: number;
  /** Exit at this loss under cost (bps). */
  slBps: number;
  /** Exit after holding this many slots, whatever the price. */
  maxHold: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  stakeLamports: 200_000_000,
  minBuyLamports: 5_000_000,
  maxAdds: 40,
  addLamports: 200_000_000,
  addDelay: 2,
  addStepBps: -2_000,
  maxDevBuy: 500_000_000,
  buyersWanted: 2,
  maxRealSol: 30_000_000_000,
  tpBps: 3_000,
  slBps: 2_000,
  maxHold: 60,
};

interface Coin {
  mint: Pubkey;
  bornSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  buysSent: number;
  lastBuySlot: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  dead: boolean;
}

interface Position {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30

/** SOL a sell of `tokens` would return against reserves (vq, vt), curve fees deducted. */
function exitValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Position>();
  const selling = new Set<Pubkey>();
  const stake = BigInt(p.stakeLamports);
  const addSize = BigInt(p.addLamports);
  const minBuy = BigInt(p.minBuyLamports);

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          bornSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          buyers: new Set(),
          devSold: false,
          buysSent: 0,
          lastBuySlot: -1,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          dead: false,
        });
        continue;
      }
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      if (e.event === 'CompleteEvent') {
        c.dead = true;
        continue;
      }
      // TradeEvent
      const sol = BigInt(e.sol_amount);
      if (e.is_buy) {
        if (e.user === c.creator) {
          if (e.slot === c.bornSlot) c.devBuy += sol;
        } else {
          c.buyers.add(e.user);
        }
      } else if (e.user === c.creator) {
        c.devSold = true;
      }
    }
  }

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) if (!pendingSide(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !pendingSide(state, mint, 'buy')) {
          held.delete(mint);
        }
      }

      // Exits first: take profit, stop loss, time limit, creator dump.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve?.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve?.virtual_token_reserves;
        if (vq === undefined || vt === undefined) continue;
        const value = exitValue(pos.token_amount, vq, vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = state.slot - h.openedSlot >= p.maxHold;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(p.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(p.slBps))) exit = true;
        }
        if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.dead = true;
      }

      // Entries and adds.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.dead) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const isAdd = c.buysSent > 0;
        if (c.devSold) {
          if (!isAdd) c.dead = true;
          continue;
        }
        let want: bigint;
        if (isAdd) {
          if (c.buysSent > p.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint)) continue;
          if (pendingSide(state, c.mint, 'buy')) continue;
          if (state.slot - c.lastBuySlot < p.addDelay) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          // Price may dip at most |addStepBps| under the last add before we refuse to add.
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + p.addStepBps)) continue;
          want = addSize;
        } else {
          if (state.slot - c.bornSlot > p.maxAge) {
            c.dead = true;
            continue;
          }
          if (open >= state.hello.caps.max_open_positions) continue;
          if (c.buyers.size !== p.buyersWanted) continue;
          if (c.devBuy > BigInt(p.maxDevBuy)) continue;
          if (curve.real_quote_reserves > BigInt(p.maxRealSol)) continue;
          want = stake;
        }
        const capBuy = state.maxBuyLamports(c.mint);
        const amount = want < capBuy ? want : capBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        free -= amount + tx;
        c.buysSent += 1;
        c.lastBuySlot = state.slot;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        if (!isAdd) open += 1;
      }
      return orders;
    },
  };
}
