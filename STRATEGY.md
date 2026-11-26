# Crowd-breakout — strategy notes

Paper bot for the make.fun pump.fun replay (`agent-fun/replay/v2`).
Entry point: `main.ts` (Node 22+, no dependencies, no build step).
The SDK shim in `vendor/makefun-bot.ts` is the kit's `sdk/ts/makefun-bot.ts`,
vendored byte for byte; the strategy in `strategy.ts` is original work.

## Idea

Most pump.fun coins die quietly; the ones that pay are the ones a growing
crowd is piling into while the price breaks out. The bot buys only that
combination:

1. **Breakout** — the price just printed above the high of the last 400
   slots. A coin drifting sideways or bouncing off a low is not a breakout.
2. **Crowd growth** — at least 16 distinct buyers in the last 60 slots,
   and at least 1.25x the distinct buyers of the 60 slots before that.
   One wallet buying a lot is a whale, not a crowd; the crowd has to be
   arriving.
3. **Volume** — at least 18 SOL of gross buys and 6 SOL of net inflow in
   the last 60 slots, and no single buyer took more than 40% of the buy
   SOL. This is the filter that separates runners from noise: on the dev
   window the winning entries showed 13–36 SOL of buys in the window,
   the losing ones 5–9 SOL.
4. **Liquidity + age** — the curve holds 3–70 real SOL and is at least 200
   slots old, so instant launch dumps are skipped.

## Sizing

Staged: a first buy of 0.15 SOL, then adds of up to 0.8 SOL on later
batches while the breakout still holds and the price stepped up from the
last add, up to 2.5 SOL per coin. Every buy is capped by the harness's
1%-of-real-reserve per-reply cap (with a 3% safety margin), so a position
is built over several batches. Total exposure is capped at 6 SOL at cost.

## Exits

- **Creator sell**: the curve's creator sells while we hold → exit at once.
- **Hard stop**: liquidation value below cost × 0.80.
- **Crowd exit**: net SOL over the last 40 slots below −1.0 SOL (the crowd
  is leaving). This is the exit that fires most often, and it fires fast:
  losing trips last ~22 slots on average and lose ~0.002 SOL each.
- **Partial profit**: at +60% the bot sells half and trails the rest 30%
  below its best value since the partial.
- **Stale**: held longer than 3600 slots without the partial having fired.

## Guardrail pacing

The run must end with a round trip of at least 0.01 SOL on each of at
least 20 coins. When the bot's own fills or coins lag a pace set in block
time (25 coins / 240 fills over 4 hours), it opens tiny 0.02 SOL probe
round trips on the most liquid curve that traded and sells the probe as
soon as the buy lands. Probes are a backstop only.

## Local results (dev window, kit's own engine port)

`node cli/makefun.mjs grade-local` is the authoritative check; the numbers
below are from the kit's local simulator on the dev window (128,058 events,
1,222 mints), mean over 4 failed-tx draws:

- Net PnL **+2.31 SOL** (+23% on 10 SOL), worst draw +2.09 SOL
- Net PnL without the single best trip: **+1.12 SOL**; without the best
  two: **+0.44 SOL**
- 302 fills, 50 distinct coins, 133 round trips, 14 wins
- Win avg +0.19 SOL, loss avg −0.002 SOL; max drawdown 0.065
- Guardrails: 50 coins ≥ 20, max drawdown 0.065 ≤ 0.50

For comparison on the same window and simulator: the kit's momentum pilot
scores −9.49 SOL and its sniper pilot −0.48 SOL.

Parameters were chosen from the middle of a flat region of the sweep
(minGrossBuySol 16–20, minNetSol 6–8, minBuyers 14–20, stakeSol 2.5,
addSol 0.5–0.8 all score +0.6…+2.3 SOL), not from a single best cell.
The final window is a different 24 hours of coins, so no dev-window
number is a forecast — but the shape (many tiny losses, few larger wins,
fast crowd exits) is structural, not tuned to one coin.

## Determinism

No clock, no environment, no randomness; iteration is over
insertion-ordered maps fed by the batch stream. The two graded executions
produce byte-identical action logs.
