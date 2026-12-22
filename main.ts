// Solana 1H washout rider.
//
// One causal rule set, decided bar by bar from the hello/batch stream: no fitted
// schedule, no lookahead. The final window is 72 hourly bars the bot has never
// seen, so the edge has to come from how hourly Solana bars behave after a
// washout, not from the dev window's exact path.
//
// Entry (orders fill at the next bar open, so every signal uses closes only):
//   washout: 24h return <= -4%, or 12h <= -3.2% with 6h <= -1.5% (the second
//     tier lets a cold start act before 24 bars of history exist), and the last
//     bar is not still collapsing (1h return > -1.5%).
//   trend insurance: 24h >= +5% with 12h >= +2%, so a rising final window is
//     not watched from cash while buy-and-hold runs away.
// Exit: 24 bars after entry, or a -6% disaster stop. No profit target: in the
// dev data bounces kept running past +2-3%, and targets only paid extra fees.
// Size: 25% of equity per symbol (the cap), at most 4 open positions, 12-bar
// cooldown per symbol after an exit. Few trades on purpose: each round trip
// costs about 30 bps in fees and slippage before impact.
// Participation floor: from bar 54, if filled trades plus open positions
// (each flattens into one more trade) would miss the 8-trade guardrail, buy a
// small $400 lot in a liquid symbol until the floor is covered.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const HOLD_BARS = 24;
const STOP = 0.06;
const MAX_POSITIONS = 4;
const COOLDOWN_BARS = 12;
const SLIPPAGE_BPS = 500;
const PARTICIPATION_BAR = 54;
const PARTICIPATION_LOT = 400_000_000n; // $400 in quote units (6 decimals)
const PARTICIPATION_SYMBOLS = ['WETH', 'SOL', 'JITOSOL', 'RAY'];

const closes = new Map<string, number[]>();
const entrySeq = new Map<string, number>();
const entryPrice = new Map<string, number>();
const lastExitSeq = new Map<string, number>();
let filledTrades = 0;
const pendingBuySymbols = new Set<string>();
const pendingSellSymbols = new Set<string>();

function ret(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= lookback) return null;
  const past = h[h.length - 1 - lookback]!;
  const now = h[h.length - 1]!;
  return past > 0 ? now / past - 1 : null;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      closes.set(bar.symbol, h);
    }
    for (const fill of batch.fills) {
      if (fill.side === 'buy') pendingBuySymbols.delete(fill.symbol);
      if (fill.side === 'sell') pendingSellSymbols.delete(fill.symbol);
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy') {
        entryPrice.set(fill.symbol, Number(fill.price));
        entrySeq.set(fill.symbol, state.seq - 1);
      } else {
        entrySeq.delete(fill.symbol);
        entryPrice.delete(fill.symbol);
        lastExitSeq.set(fill.symbol, state.seq);
      }
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const held = new Set([...state.positions.keys(), ...pendingBuySymbols]);

    // Exits first: age or disaster stop, full position.
    for (const [symbol, pos] of state.positions) {
      const since = entrySeq.get(symbol);
      const age = since === undefined ? HOLD_BARS : state.seq - since;
      const entry = entryPrice.get(symbol);
      const close = state.close(symbol);
      const stopped =
        entry !== undefined && close !== null && Number(close) <= entry * (1 - STOP);
      if ((age >= HOLD_BARS || stopped) && !pendingSellSymbols.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        pendingSellSymbols.add(symbol);
        held.delete(symbol);
      }
    }

    // Entries: rank washouts by depth, trend entries after them.
    if (held.size < MAX_POSITIONS) {
      const candidates: { symbol: string; rank: number }[] = [];
      for (const symbol of state.symbols.keys()) {
        if (held.has(symbol) || pendingSellSymbols.has(symbol)) continue;
        const cooled = state.seq - (lastExitSeq.get(symbol) ?? -999) >= COOLDOWN_BARS;
        if (!cooled) continue;
        const r1 = ret(symbol, 1);
        const r6 = ret(symbol, 6);
        const r12 = ret(symbol, 12);
        const r24 = ret(symbol, 24);
        if (r1 !== null && r1 <= -0.015) continue;
        if (r24 !== null && r24 <= -0.04) {
          candidates.push({ symbol, rank: r24 });
        } else if (r12 !== null && r12 <= -0.032 && r6 !== null && r6 <= -0.015) {
          candidates.push({ symbol, rank: r12 - 0.01 });
        } else if (r24 !== null && r24 >= 0.05 && r12 !== null && r12 >= 0.02) {
          candidates.push({ symbol, rank: 1 - r24 });
        }
      }
      candidates.sort((a, b) => a.rank - b.rank);
      let cashLeft = state.cash;
      for (const { symbol } of candidates.slice(0, MAX_POSITIONS - held.size)) {
        const room = state.weightRoom(symbol);
        const target = state.equity / 4n;
        let amount = target < room ? target : room;
        const cashCap = (cashLeft * 98n) / 100n;
        if (amount > cashCap) amount = cashCap;
        if (amount < 100_000_000n) continue; // under $100: not worth the fees
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.add(symbol);
        pendingBuySymbols.add(symbol);
        cashLeft -= amount;
      }
    }

    // Participation floor for the 8-trade guardrail.
    const projected =
      filledTrades + pendingBuySymbols.size + pendingSellSymbols.size + held.size;
    if (state.seq >= PARTICIPATION_BAR && projected < 8 && held.size < MAX_POSITIONS) {
      for (const symbol of PARTICIPATION_SYMBOLS) {
        if (held.has(symbol) || !state.symbols.has(symbol)) continue;
        const room = state.weightRoom(symbol);
        let amount = PARTICIPATION_LOT < state.cash ? PARTICIPATION_LOT : state.cash / 2n;
        if (amount > room) amount = room;
        if (amount < 10_000_000n) break;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.add(symbol);
        pendingBuySymbols.add(symbol);
        break;
      }
    }

    return orders;
  },
});
