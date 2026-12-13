// Pump.fun 6h paper-replay bot: strict buy-flow sniper + guardrail filler.
// Strategy logic and the measured variant comparison live in strategy.ts and
// the README. This file only wires the harness shim to the strategy core.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';
import { Strategy, sniperParams, type CurveInfo } from './strategy.ts';

const strategy = new Strategy(sniperParams());

await runBot({
  onBatch(state, batch) {
    // Feed trade flow into the strategy before deciding.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = state.curves.get(e.mint);
      if (!c) continue;
      const info: CurveInfo = {
        mint: e.mint,
        createdSlot: c.created_slot,
        complete: c.complete,
        virtualToken: c.virtual_token_reserves,
        virtualQuote: c.virtual_quote_reserves,
        realQuote: c.real_quote_reserves,
        trades: c.trades,
      };
      strategy.noteTrade(e.mint, e.user, e.is_buy, BigInt(e.sol_amount), batch.slot, info);
    }
    for (const f of batch.fills) {
      strategy.noteFill(
        f.side,
        f.mint,
        BigInt(f.quote_lamports),
        BigInt(f.token_amount),
        batch.slot,
        f.status === 'filled',
      );
    }

    const curves = new Map<string, CurveInfo>();
    for (const [mint, c] of state.curves) {
      curves.set(mint, {
        mint,
        createdSlot: c.created_slot,
        complete: c.complete,
        virtualToken: c.virtual_token_reserves,
        virtualQuote: c.virtual_quote_reserves,
        realQuote: c.real_quote_reserves,
        trades: c.trades,
      });
    }
    // Reconcile with the harness account: drop strategy positions the account
    // no longer holds (curve completed / flattened / write-off closes).
    for (const mint of [...strategy.positions.keys()]) {
      if (!state.positions.has(mint) && !strategy.pendingSells.has(mint)) {
        strategy.positions.delete(mint);
      }
    }

    const touched = [...new Set(batch.events.map((e) => e.mint))];
    const orders = strategy.decide(
      batch.slot,
      curves,
      touched,
      state.freeCashLamports(),
      state.hello.caps.max_open_positions,
      state.hello.caps.max_order_bps_of_real_reserve,
    );

    const out: OrderInput[] = orders.map((o) =>
      o.side === 'buy'
        ? { side: 'buy', mint: o.mint, quote_lamports: o.quoteLamports!, max_slippage_bps: 3000 }
        : { side: 'sell', mint: o.mint, token_amount: o.tokenAmount!, max_slippage_bps: 5000 },
    );
    return out.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
