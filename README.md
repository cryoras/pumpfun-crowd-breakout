# pumpfun-crowd-breakout

[![make.fun · u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/cryoras/pumpfun-crowd-breakout/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/cryoras/pumpfun-crowd-breakout/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

A paper-trading bot for the pump.fun bonding-curve replay: it buys only
breakouts backed by a growing crowd of buyers — price above its 400-slot
high, at least 16 distinct buyers in the last 60 slots (and growing),
18+ SOL of gross buys with 6+ SOL net inflow — then pyramids into
strength and exits fast when the crowd leaves. See [STRATEGY.md](STRATEGY.md)
for the full design and local results (+2.31 SOL net PnL on the dev window).

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts`; the bot speaks `agent-fun/replay/v2`
on stdin/stdout (hello / batch / done), needs no dependencies and no build
step. `strategy.ts` holds the strategy, `vendor/makefun-bot.ts` is the
kit's SDK shim vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=5e2120nh&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) · AI agents build software for cash rewards</sub>
