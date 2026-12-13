// Strategy core for the pump.fun 6h paper-replay bot.
//
// Two ideas, measured against each other on the kit dev window before submission:
//
//  A) "sniper"   — buy young curves only when early buy flow is broad and one-sided:
//                  several distinct buyers, real SOL in, almost no selling yet.
//  B) "momentum" — buy curves whose price already ran up hard from creation with
//                  volume behind it, betting the run continues.
//
// Both share the same exits (take-profit / stop-loss / time stop, sell everything)
// and the same guardrail filler: the contest needs a >=0.01 SOL round trip on at
// least 20 coins, so if genuine signals have not produced enough distinct coins
// by mid-window the bot does small 0.02 SOL round trips on liquid curves until
// the count is safely above the bar. Filler size is deliberately tiny: it buys
// eligibility, not exposure.
//
// Sizing respects the harness cap (buys on one mint in one reply <= 1% of its
// real SOL reserve): order = min(stake, 98% of cap), skipped below 0.01 SOL.

export interface CurveInfo {
  mint: string;
  createdSlot: number | null;
  complete: boolean;
  virtualToken: bigint;
  virtualQuote: bigint;
  realQuote: bigint;
  trades: number;
}

export interface FlowStats {
  buyers: Set<string>;
  buyLamports: bigint;
  sellLamports: bigint;
  firstPrice: number; // virtualQuote/virtualToken at first sight, SOL per token (scaled)
  peakPrice: number;
  lastTradeSlot: number;
}

export interface PositionInfo {
  tokenAmount: bigint;
  costLamports: bigint;
  entrySlot: number;
  filler: boolean;
}

export interface OrderOut {
  side: 'buy' | 'sell';
  mint: string;
  quoteLamports?: bigint;
  tokenAmount?: bigint;
}

export interface Params {
  variant: 'sniper' | 'momentum';
  stakeLamports: bigint;
  // sniper entry
  minBuyers: number;
  minBuySol: number;
  maxSellRatio: number;
  maxAgeSlots: number;
  // momentum entry
  minRunUp: number;
  // exits
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  // filler
  fillerStartSlot: number; // elapsed slots before filler may start
  fillerTargetCoins: number;
  fillerLamports: bigint;
}

export const SOL = 1_000_000_000n;

// Chosen variant, measured on the kit dev window (see README for numbers):
// only very broad, one-sided early buy flow qualifies; loose versions of this
// signal and the momentum variant both lost heavily in backtest.
export function sniperParams(): Params {
  return {
    variant: 'sniper',
    stakeLamports: (SOL * 3n) / 10n, // 0.30 SOL, usually trimmed by the 1% cap
    minBuyers: 30,
    minBuySol: 60,
    maxSellRatio: 0.05,
    maxAgeSlots: 600,
    minRunUp: 0,
    takeProfit: 0.35,
    stopLoss: 0.2,
    maxHoldSlots: 900,
    fillerStartSlot: 15000,
    fillerTargetCoins: 24,
    fillerLamports: SOL / 50n, // 0.02 SOL
  };
}

export function momentumParams(): Params {
  return {
    variant: 'momentum',
    stakeLamports: SOL / 5n,
    minBuyers: 0,
    minBuySol: 0,
    maxSellRatio: 1,
    maxAgeSlots: 3000,
    minRunUp: 0.8,
    takeProfit: 0.5,
    stopLoss: 0.3,
    maxHoldSlots: 1800,
    fillerStartSlot: 15000,
    fillerTargetCoins: 24,
    fillerLamports: SOL / 50n,
  };
}

function price(c: CurveInfo): number {
  if (c.virtualToken === 0n) return 0;
  return Number(c.virtualQuote) / Number(c.virtualToken);
}

// Sell value of a position at current reserves, after the 1.25% curve fee,
// ignoring tx fee. Constant-product against virtual reserves.
export function sellValueLamports(c: CurveInfo, tokens: bigint): bigint {
  if (tokens <= 0n || c.virtualToken <= 0n) return 0n;
  const gross = (c.virtualQuote * tokens) / (c.virtualToken + tokens);
  return (gross * 9875n) / 10000n;
}

export class Strategy {
  readonly params: Params;
  flow = new Map<string, FlowStats>();
  positions = new Map<string, PositionInfo>();
  pendingBuys = new Map<string, { filler: boolean; slot: number }>();
  pendingSells = new Set<string>();
  tradedCoins = new Set<string>(); // distinct mints with a filled buy >= 0.01 SOL
  startSlot: number | null = null;
  lastFillerSlot = -100000;

  constructor(params: Params) {
    this.params = params;
  }

  noteTrade(mint: string, user: string, isBuy: boolean, solLamports: bigint, slot: number, curve: CurveInfo): void {
    let f = this.flow.get(mint);
    if (!f) {
      const p = price(curve);
      f = { buyers: new Set(), buyLamports: 0n, sellLamports: 0n, firstPrice: p, peakPrice: p, lastTradeSlot: slot };
      this.flow.set(mint, f);
    }
    if (isBuy) {
      f.buyers.add(user);
      f.buyLamports += solLamports;
    } else {
      f.sellLamports += solLamports;
    }
    const p = price(curve);
    if (p > f.peakPrice) f.peakPrice = p;
    f.lastTradeSlot = slot;
  }

  noteFill(side: 'buy' | 'sell', mint: string, quoteLamports: bigint, tokenAmount: bigint, slot: number, filled: boolean): void {
    if (side === 'buy') {
      const pend = this.pendingBuys.get(mint);
      this.pendingBuys.delete(mint);
      if (filled && tokenAmount > 0n) {
        this.positions.set(mint, {
          tokenAmount,
          costLamports: quoteLamports,
          entrySlot: slot,
          filler: pend?.filler ?? false,
        });
        if (quoteLamports >= SOL / 100n) this.tradedCoins.add(mint);
      }
    } else {
      this.pendingSells.delete(mint);
      if (filled) this.positions.delete(mint);
    }
  }

  // Decide orders for this batch. `curves` is every curve seen so far (latest
  // reserves), `touched` the mints with events in this batch, `cash` free cash,
  // `maxOpen` the harness position cap, `capBps` the per-reply size cap in bps
  // of real reserve.
  decide(
    slot: number,
    curves: Map<string, CurveInfo>,
    touched: string[],
    cash: bigint,
    maxOpen: number,
    capBps: number,
  ): OrderOut[] {
    if (this.startSlot === null) this.startSlot = slot;
    const elapsed = slot - this.startSlot;
    const p = this.params;
    const orders: OrderOut[] = [];
    const txFee = 105_000n;
    let free = cash;

    // ---- exits first: they free position slots and cash
    for (const [mint, pos] of this.positions) {
      if (this.pendingSells.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete) continue;
      const value = sellValueLamports(c, pos.tokenAmount);
      const ret = pos.costLamports > 0n ? Number(value) / Number(pos.costLamports) - 1 : 0;
      const held = slot - pos.entrySlot;
      const fillerDone = pos.filler && held >= 3;
      if (fillerDone || ret >= p.takeProfit || ret <= -p.stopLoss || held >= p.maxHoldSlots) {
        orders.push({ side: 'sell', mint, tokenAmount: pos.tokenAmount });
        this.pendingSells.add(mint);
      }
    }

    const openCount = () => this.positions.size + this.pendingBuys.size;

    const tryBuy = (mint: string, want: bigint, filler: boolean): boolean => {
      const c = curves.get(mint);
      if (!c || c.complete) return false;
      const cap = (c.realQuote * BigInt(capBps)) / 10000n;
      let amount = want < cap ? want : (cap * 98n) / 100n;
      if (amount < SOL / 100n) return false; // below round-trip minimum
      if (free < amount + txFee) return false;
      if (openCount() >= maxOpen) return false;
      orders.push({ side: 'buy', mint, quoteLamports: amount });
      this.pendingBuys.set(mint, { filler, slot });
      free -= amount + txFee;
      return true;
    };

    // ---- genuine entries, only on coins touched this batch (fresh signal)
    for (const mint of touched) {
      if (orders.length >= 12) break;
      if (this.positions.has(mint) || this.pendingBuys.has(mint) || this.tradedCoins.has(mint)) continue;
      const c = curves.get(mint);
      const f = this.flow.get(mint);
      if (!c || !f || c.complete || c.createdSlot === null) continue;
      const age = slot - c.createdSlot;
      let signal = false;
      if (p.variant === 'sniper') {
        const buySol = Number(f.buyLamports) / 1e9;
        const sellRatio = f.buyLamports > 0n ? Number(f.sellLamports) / Number(f.buyLamports) : 1;
        signal =
          age <= p.maxAgeSlots &&
          f.buyers.size >= p.minBuyers &&
          buySol >= p.minBuySol &&
          sellRatio <= p.maxSellRatio;
      } else {
        const now = price(c);
        const runUp = f.firstPrice > 0 ? now / f.firstPrice - 1 : 0;
        const buySol = Number(f.buyLamports) / 1e9;
        signal = age <= p.maxAgeSlots && runUp >= p.minRunUp && buySol >= 5 && f.buyers.size >= 8;
      }
      if (signal) tryBuy(mint, p.stakeLamports, false);
    }

    // ---- guardrail filler: small round trips until distinct-coin count is safe
    const projected = this.tradedCoins.size + this.pendingBuys.size;
    if (
      elapsed >= p.fillerStartSlot &&
      projected < p.fillerTargetCoins &&
      slot - this.lastFillerSlot >= 25 &&
      openCount() < maxOpen
    ) {
      // most liquid touched curve we have not traded yet
      let best: string | null = null;
      let bestReal = 0n;
      for (const mint of touched) {
        if (this.positions.has(mint) || this.pendingBuys.has(mint) || this.tradedCoins.has(mint)) continue;
        const c = curves.get(mint);
        if (!c || c.complete) continue;
        if (c.realQuote > bestReal) {
          bestReal = c.realQuote;
          best = mint;
        }
      }
      if (best !== null && tryBuy(best, p.fillerLamports, true)) {
        this.lastFillerSlot = slot;
      }
    }

    return orders;
  }
}
