# Solana Hourly Bars Sprint — Cold-Start Momentum Rotation

[![make.fun bounty](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/auliazqva/solana-hourly-bars-sprint/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/auliazqva/solana-hourly-bars-sprint/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic trading bot for the make.fun `solana-bars-1h` replay: 72 hourly bars
over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, long-only, 25% max weight per
symbol, 10 bps fee + 5 bps slippage per side. Nothing is traded for real. To earn a
placement the bot must finish with higher net PnL than the house buy-and-hold baseline
(equal weight in all seven symbols from the first bar).

## Strategy

The final window starts cold — no warm-up history — so the bot learns from the window
itself and is built around three ideas:

1. **Cash when cold.** Buy-and-hold is fully exposed from bar 1. This bot holds cash
   until momentum confirms, so a falling window is mostly sat out instead of ridden down.
2. **Concentrate in the leaders.** Every 12 bars (first decision after 3 bars of
   history) each symbol is scored `0.65 × 12-bar return + 0.70 × 3-bar return` from
   closes seen so far. The top four scoring above +0.2% are held at 25% each — fully
   invested in a broad rally, but in its leaders rather than diluted by laggards.
   Raw returns are ranked deliberately: high-beta names lead rallies, and those are
   exactly what an equal-weight basket dilutes. Fewer qualifiers simply means more cash.
3. **Cut reversals fast, re-enter fast.** A position falling 2.5% from its peak close
   since entry is sold on that bar, not at the next rebalance. While mostly in cash,
   leaders are re-checked every 2 bars, so a V-shaped recovery is re-entered within
   hours instead of up to 12 bars later.

Rebalance trades under 3% of equity are skipped (churn costs 15 bps a side), orders
refuse fills more than 1% past the decision close, and a small late-window backstop of
$150 SOL round trips guarantees the 8-trade guardrail minimum in a window so flat the
strategy itself never trades. No clock, no environment, no randomness: the same bars
always produce the same orders, as the harness requires (it runs every entry twice).

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, byte-identical
  to `sdk/makefun-bars.ts` in the competition kit.
