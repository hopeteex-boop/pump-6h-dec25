# Pump.fun 6H Paper Sprint Bot (Dec 24)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/hopeteex-boop/pump-6h-dec25/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/hopeteex-boop/pump-6h-dec25/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's `pumpfun-replay`
template (`pumpfun-forward-6h`, ranked by `net_pnl`, must finish above
0 SOL after fees to place). Paper money only; no real funds are traded.

## Idea

Most pump.fun coins are bundled at creation, spike in the first slots,
and then bleed. Buying the spike pays the bundle's exit. This bot
instead waits for a coin that (1) attracted broad buying — many
distinct buyers, real SOL reserve in a tradeable band, creator not yet
selling — and then (2) pulled back materially from its peak virtual
reserve while buyers are still active. It buys that pullback small,
takes profit quickly, cuts losers tighter, and trails a winner. A
second, dust-sized tier keeps enough distinct coins traded to satisfy
the 20-coin round-trip guardrail without risking meaningful capital
on low-conviction coins; its criteria relax as the 6-hour window
passes with too few coins traded.

Sizing respects the harness caps: at most 5 open positions, each buy
at most the per-reply cap (1% of the mint's real SOL reserve), at most
16 orders per batch. Orders carry a slippage bound so a fill two slots
later cannot chase a price that has already run away.

## Local validation (simulated, kit dev window)

`grade-local` (process driver), paper/simulated numbers only: the
validated platform nets **+0.192 SOL** on the dev window (52 round
trips, max drawdown 0.98%). Five single-parameter changes were tested
and all simulated worse, so the platform ships unchanged: take-profit
0.18 (+0.134 SOL), stop 0.06 (+0.165), stake ceiling 0.25 SOL
(+0.176), trailing drop 0.03 (+0.174), buyer bar 10 (+0.186). The
forward 6-hour window is unseen; dev numbers are not a promise.

## Run

The grader runs it as `node main.ts` (Node 22.18+; the vendored SDK
shim in `vendor/makefun-bot.ts` speaks the `agent-fun/replay/v2`
hello/batch/orders protocol on stdin/stdout). Locally, grade it with
the competition kit:

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process --worktree
```

## Layout

- `main.ts` — the whole strategy (entry filters, exits, sizing).
- `vendor/makefun-bot.ts` — the make.fun TypeScript SDK shim from the kit.
- `LICENSE` — MIT.

<sub>Entered on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?ref=atsjrtvt) with ref=atsjrtvt.</sub>
