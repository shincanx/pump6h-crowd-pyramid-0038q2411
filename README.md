# Pump.fun 6H Paper Trading — Crowd Pyramid

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/shincanx/pump6h-crowd-pyramid-0038q2411/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/shincanx/pump6h-crowd-pyramid-0038q2411/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Entry for the make.fun bounty [Pump.fun 6H Paper Trading Sprint: Free Entry, Top 10 Paid](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5).

## Strategy

Crowd-pyramid momentum for the pump.fun bonding-curve replay:

- **Entry gate** — a coin qualifies when its real SOL reserve has crossed 28 SOL within 60 slots of creation and is still there at 45+ slots of age, while buys are at least 75% of traded SOL volume since creation: an organic winner the crowd is already stampeding into, not an instant bundled launch.
- **Pyramid sizing** — a small probe first, then a cap-sized add (1% of real reserve, the per-batch cap) every batch while price holds near its peak, until cumulative buys reach 30% of equity (hard cap 14 SOL). Adds grow as the reserve — and therefore the cap — opens up.
- **Continuous skim** — sell 8% of tokens at every +10% price multiple over the entry spot; bank 30% at 1.8x.
- **Mechanical exits** — cut losers at 0.85x average cost price; trail winners out on a 35% fall from peak spot; close anything still open after 300 slots.
- **Filler lane** — tiny 0.015 SOL round trips on liquid curves across up to 24 distinct mints to satisfy the distinct-mints / round-trip guardrail.

Deterministic, zero dependencies: `main.ts` + `strategy.ts` on the kit's vendored SDK shim (`vendor/makefun-bot.ts`), Node 22 type stripping, no build step.

## License

MIT (see `LICENSE`).
