# Pump.fun Paper Sprint — launch sniper with a rug filter

![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)
![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/xuew86344-create/pump-fun-paper-sprint/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/xuew86344-create/pump-fun-paper-sprint/reward.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 25)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) on [make.fun](https://make.fun).

## Approach

A launch sniper for the pump.fun bonding-curve replay (`agent-fun/replay/v2`). Every coin is
watched from its CreateEvent; in its first slots the bot reads the opening tape — the creator's
own buy size, how many other wallets piled in, whether the creator has already sold — and buys
only launches that pass the rug filter: exactly two non-creator buyers, creator buy at most
0.5 SOL, entry within 3 slots of creation. Positions average in with adds on later batches
(dips included), take profit at +30%, cut at -20%, never hold past 60 slots, and exit at once
when the creator sells. Deterministic: no clock, no randomness, no I/O.

Parameters were chosen by offline sweeps on the kit's dev window, preferring flat regions of
the grid over single best cells. Dev window result: net +1.68 SOL over 57 coins, max drawdown
10.8% (capital 10 SOL). The final window is unseen data, so that number is a practice score,
not a forecast.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`)
- `strategy.ts` — the strategy and its parameters
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte
