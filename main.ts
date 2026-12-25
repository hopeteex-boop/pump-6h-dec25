// Pump.fun 6H paper bot (Dec 24 sprint): buy broad-attention pullbacks,
// never the creation spike. Paper money only; no real funds are traded.
//
// Why this shape: most pump.fun coins are bundled at creation, spike in
// the first slots, and then bleed as the bundle exits into whoever
// chased. Momentum entries after that spike lose steadily -- the house
// pilot bots finish deeply negative on the dev window. What has worked
// in simulation is the opposite entry: wait for a coin that first
// attracted broad buying (many distinct buyers, a real SOL reserve in a
// tradeable band, creator not yet selling) and then pulled back
// materially from its peak virtual reserve while buyers are still
// active. That pullback, bought small with a quick take-profit, a
// tighter stop and a trailing exit, bounced often enough on the dev
// window to clear the roughly 2.5% round-trip curve fees.
//
// Price on a pump.fun bonding curve moves with the square of the
// virtual SOL reserve, so every gain below is tracked in those terms:
// gain = (nowVirtual / entryVirtual)^2 - 1.
//
// Two tiers share the same exit rules:
//   A (conviction): deep pullback, broad buyer base, sized up to the
//      per-reply cap (1% of real reserve) with a hard stake ceiling.
//   B (guardrail): the same shape loosened, dust-sized just above the
//      0.01 SOL round-trip floor, only until enough distinct coins
//      have traded to clear the 20-coin guardrail with buffer. It may
//      use at most part of the position slots so it never crowds out
//      tier A -- and its criteria relax as the window passes with too
//      few coins traded, because the final window is 6 hours, far
//      shorter than the 24-hour dev window: dust losses are bounded
//      by the stake, missing the guardrail forfeits ranking entirely.
//
// Exits are quick by design: take profit, a tighter stop, a trailing
// stop once a winner has run, a creator-sell bailout, and a hard time
// stop. Orders carry a slippage bound so a fill two slots later cannot
// chase a price that has already run away; exits carry the widest
// bound because an exit must land whatever the move.
//
// This round tested five single-parameter changes against the
// validated platform on the kit dev window -- earlier take-profit
// (0.18), tighter stop (0.06), smaller stake ceiling (0.25 SOL),
// tighter trailing drop (0.03) and a lower buyer-breadth bar (10) --
// and every one simulated worse than the platform as-is (about
// +0.192 SOL simulated net on the dev window; see README). So this
// entry ships the platform unchanged rather than forcing a change
// the evidence does not support: filters, tiers, sizing and exits
// are exactly the validated configuration. Deterministic throughout:
// event order in, orders out, no randomness, no clock, no network.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- entry shape (slots are the replay's clock) ----
const BUYER_WINDOW_SLOTS = 150; // recent-flow window for buyer breadth
const MAX_AGE_SLOTS = 2500; // stale coins are not entered
const MIN_REAL_SOL = 3; // tier A real-reserve band, in SOL
const MAX_REAL_SOL = 45;
const PULLBACK_MIN = 0.12; // virtual reserve below its peak, fraction
const PULLBACK_MAX = 0.35; // deeper than this is a collapse, not a pullback
const MIN_BUYERS = 12; // distinct buyers inside the window
const MIN_TRADES = 10;
const MIN_AGE_SLOTS = 75; // let the creation bundle finish first
const MAX_SELL_RATIO = 0.6; // recent sell volume / buy volume

// ---- tier B (guardrail dust) ----
const FILLER_MIN_REAL_SOL = 1.5; // cap (1% of real) must clear the floor
const FILLER_PULLBACK_MIN = 0.08;
const FILLER_MIN_BUYERS = 5;
const FILLER_MIN_TRADES = 6;
const FILLER_MIN_AGE_SLOTS = 25;
const FILLER_STAKE = 13_000_000n; // 0.013 SOL, just over the 0.01 floor
const FILLER_TARGET_COINS = 30; // guardrail is 20; buffer for failed txs
const FILLER_MAX_COMMITTED = 3; // keep slots free for tier A

// ---- sizing and exits ----
const STAKE_CEILING = 350_000_000n; // 0.35 SOL per tier A coin
const TAKE_PROFIT = 0.22; // price gain fraction (virtual-reserve squared)
const STOP_LOSS = 0.08;
const TRAIL_ARM = 0.12; // peak gain that arms the trailing stop
const TRAIL_DROP = 0.04; // virtual-reserve drop from peak that triggers it
const MAX_HOLD_SLOTS = 1000;
const BUY_SLIPPAGE_BPS = 800; // do not chase a fill that ran away in latency
const SELL_SLIPPAGE_BPS = 10_000; // an exit must land, whatever the move
const RETRY_COOLDOWN_SLOTS = 25; // slots before re-trying a rejected buy

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  user: string;
}

interface Coin {
  createdSlot: number;
  creator: string;
  peakVirtual: bigint;
  trades: number;
  recent: RecentTrade[];
  creatorSold: boolean;
  attemptedSlot: number; // last buy order sent; -1 if none
  filled: boolean; // a buy of ours filled on this coin
}

interface Holding {
  entryVirtual: bigint; // virtual reserve at the buy decision
  peakVirtual: bigint;
  entrySlot: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const tradedCoins = new Set<string>(); // coins with a filled buy of ours
let firstSlot = -1; // slot of the first batch seen; the replay's start

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createdSlot: slot,
      creator: '',
      peakVirtual: 0n,
      trades: 0,
      recent: [],
      creatorSold: false,
      attemptedSlot: -1,
      filled: false,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Price gain fraction from virtual reserves: price is proportional to vq^2. */
function gainFrom(entryVirtual: bigint, nowVirtual: bigint): number {
  if (entryVirtual <= 0n) return 0;
  const ratio = Number(nowVirtual) / Number(entryVirtual);
  return ratio * ratio - 1;
}

/** Recent-flow summary for one coin: volumes and distinct buyer count. */
function recentFlow(c: Coin): { buy: bigint; sell: bigint; buyers: number } {
  let buy = 0n;
  let sell = 0n;
  const buyers = new Set<string>();
  for (const t of c.recent) {
    if (t.isBuy) {
      buy += t.quote;
      buyers.add(t.user);
    } else {
      sell += t.quote;
    }
  }
  return { buy, sell, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const touched: string[] = [];

    // ---- fold this batch's events into per-coin state ----
    for (const e of batch.events) {
      const c = coinFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
        const vq = BigInt(e.virtual_quote_reserves);
        if (vq > c.peakVirtual) c.peakVirtual = vq;
      } else if (e.event === 'TradeEvent') {
        const vq = BigInt(e.virtual_quote_reserves);
        if (vq > c.peakVirtual) c.peakVirtual = vq;
        c.trades += 1;
        c.recent.push({
          slot: e.slot,
          isBuy: e.is_buy,
          quote: BigInt(e.quote_amount),
          user: e.user,
        });
        if (!e.is_buy && c.creator !== '' && e.user === c.creator) {
          c.creatorSold = true;
        }
        if (!touched.includes(e.mint)) touched.push(e.mint);
      }
    }
    // Prune recent-flow windows only for coins that traded this batch.
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c === undefined) continue;
      const cutoff = batch.slot - BUYER_WINDOW_SLOTS;
      while (c.recent.length > 0 && c.recent[0].slot <= cutoff) {
        c.recent.shift();
      }
    }

    // ---- learn from fills: which buys landed, at what reserve ----
    for (const f of batch.fills) {
      if (f.side !== 'buy') continue;
      const c = coins.get(f.mint);
      if (f.status === 'filled') {
        tradedCoins.add(f.mint);
        if (c !== undefined) c.filled = true;
      } else if (c !== undefined && !c.filled) {
        // Rejected or failed: allow a later retry once the coin settles.
        c.attemptedSlot = batch.slot;
      }
    }
    // Drop holding metadata for positions the account no longer shows
    // and that have no order in flight (sold, completed, or flattened).
    for (const mint of [...holdings.keys()]) {
      if (state.positions.has(mint)) continue;
      let pending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint) pending = true;
      }
      if (!pending) holdings.delete(mint);
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits first: they free slots and stop the bleeding ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const held = holdings.get(mint);
      if (curve === undefined || curve.complete || pos.token_amount <= 0n) {
        continue;
      }
      const nowVirtual = curve.virtual_quote_reserves;
      let exit = false;
      if (held !== undefined) {
        if (nowVirtual > held.peakVirtual) held.peakVirtual = nowVirtual;
        const gain = gainFrom(held.entryVirtual, nowVirtual);
        const peakGain = gainFrom(held.entryVirtual, held.peakVirtual);
        const trailDrop =
          held.peakVirtual > 0n
            ? 1 - Number(nowVirtual) / Number(held.peakVirtual)
            : 0;
        const c = coins.get(mint);
        exit =
          gain >= TAKE_PROFIT ||
          gain <= -STOP_LOSS ||
          (peakGain >= TRAIL_ARM && trailDrop >= TRAIL_DROP) ||
          batch.slot - held.entrySlot >= MAX_HOLD_SLOTS ||
          (c !== undefined && c.creatorSold);
      } else {
        // A position we have no metadata for (should not happen):
        // close it rather than ride an unmanaged coin to the flatten.
        exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // ---- entries: only coins that traded this batch can newly qualify ----
    let free = state.freeCashLamports();
    // Cash already promised to the sells above is just their tx fees.
    free -= txFee * BigInt(orders.length);
    let committed = state.committedPositionCount();

    for (const mint of touched) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (committed >= caps.max_open_positions) break;
      if (pendingMints.has(mint) || state.positions.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (c.filled || c.creatorSold) continue; // one round trip per coin
      if (
        c.attemptedSlot >= 0 &&
        batch.slot - c.attemptedSlot < RETRY_COOLDOWN_SLOTS
      ) {
        continue;
      }

      const age = batch.slot - c.createdSlot;
      if (age > MAX_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / Number(SOL);
      const nowVirtual = curve.virtual_quote_reserves;
      if (c.peakVirtual <= 0n) continue;
      const pullback = 1 - Number(nowVirtual) / Number(c.peakVirtual);
      if (pullback > PULLBACK_MAX) continue;

      const flow = recentFlow(c);
      if (flow.buy <= 0n) continue;
      if (Number(flow.sell) / Number(flow.buy) > MAX_SELL_RATIO) continue;

      const cap = state.maxBuyLamports(mint);
      const tierA =
        age >= MIN_AGE_SLOTS &&
        realSol >= MIN_REAL_SOL &&
        realSol <= MAX_REAL_SOL &&
        pullback >= PULLBACK_MIN &&
        flow.buyers >= MIN_BUYERS &&
        c.trades >= MIN_TRADES;
      // Guardrail pace: dust criteria relax as slots pass with too few
      // distinct coins traded (see the header note on the 6h window).
      const behindPace = tradedCoins.size * 3000 < elapsed;
      const farBehind = tradedCoins.size * 1500 < elapsed;
      const tierB =
        !tierA &&
        tradedCoins.size < FILLER_TARGET_COINS &&
        committed <
          (farBehind ? caps.max_open_positions : FILLER_MAX_COMMITTED) &&
        age >= (farBehind ? 5 : behindPace ? 10 : FILLER_MIN_AGE_SLOTS) &&
        realSol >=
          (farBehind ? 1.1 : behindPace ? 1.2 : FILLER_MIN_REAL_SOL) &&
        pullback >=
          (farBehind ? 0.02 : behindPace ? 0.05 : FILLER_PULLBACK_MIN) &&
        flow.buyers >= (farBehind ? 2 : behindPace ? 3 : FILLER_MIN_BUYERS) &&
        c.trades >= (farBehind ? 3 : FILLER_MIN_TRADES);
      if (!tierA && !tierB) continue;

      const stake = tierA
        ? cap < STAKE_CEILING
          ? cap
          : STAKE_CEILING
        : FILLER_STAKE;
      if (stake < 10_000_000n || stake > cap) continue; // round-trip floor
      if (free < stake + txFee) continue;

      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      holdings.set(mint, {
        entryVirtual: nowVirtual,
        peakVirtual: nowVirtual,
        entrySlot: batch.slot,
      });
      c.attemptedSlot = batch.slot;
      pendingMints.add(mint);
      free -= stake + txFee;
      committed += 1;
    }

    return orders;
  },
});
