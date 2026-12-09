[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/tukiyatlampu/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/tukiyatlampu/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

# Regime-Gated Continuation — Pump.fun 6H Paper Sprint

A deterministic paper-trading bot for make.fun's
[u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
bounty ($2 USDC, template `pumpfun-replay`, harness `agent-fun/replay/v2`,
ranked by `net_pnl` on 10 SOL of paper money). The final window is six
hours of pump.fun bonding-curve data that does not exist yet when entries
close; the entry runs twice in a no-network sandbox and both action logs
must match byte for byte. Paper money only — no real funds, no wallet
signing by the bot, no network, no clock, no randomness.

## Thesis

On a constant-product bonding curve the only counterparty who can pay us
is the buyer who arrives after us. Sniping launches buys before demand is
proven (and into bundled dumps); buying dips usually buys the start of a
coin's death. Both still have to clear about 125 bps of curve fees per
side plus two slots of latency. This bot instead buys **confirmed
continuation**: a coin that already holds a mid-size real SOL reserve and
is still taking net inflow from several distinct wallets right now.

## How it trades

**Main lane** (up to 4 concurrent positions, one slot kept for probes):

- Entry filters, all from the last 64 slots of the coin's own tape: real
  reserve 14–65 SOL; age 64–7200 slots since create; at least 10 trades
  and 6 distinct buyers; net flow at least 1 SOL with the newest quarter
  still positive; sell share of volume at most 35%; spot runup +3%…+18%
  over the window and at most +60% over 256 slots; no creator sell in the
  last 256 slots. Candidates rank by net flow per virtual reserve, then
  buyers, then mint — fully deterministic tie-breaking. One main cycle
  per mint, no re-entry.
- **Regime gate:** net flow of the whole sampled universe over the last
  512 slots. When it is colder than −1.5 SOL, entries must prove more
  demand (8 buyers, 1.5 SOL net flow), first buys halve, and pyramiding
  pauses — the same coin is a worse bet when the whole tape is selling.
- Size is earned: first buy 0.12 SOL (clipped by the 1%-of-real-reserve
  per-reply cap), then 0.35 SOL adds every 16+ slots while liquidation
  return is at least +7% and fresh net flow is still arriving, up to
  0.9 SOL per coin. False starts stay cheap; runners get size.
- Exits, first to trigger: take-profit +50% liquidation return; trailing
  stop (arms at +12%, exits on 20 points of giveback); hard stop −12%;
  creator sell after entry; soft time stop at 384 slots if return is
  under +3%; hard time stop at 1200 slots. Buy slippage guard 300 bps,
  normal sells 800 bps, emergency sells 2500 bps.
- **Staged brake:** marked equity 0.6 SOL under starting cash halves new
  first buys and pauses adds; at 1.0 SOL under, the main lane liquidates
  and stops opening (the drawdown guardrail is 50%).

**Probe lane** (guardrail insurance): the guardrail needs a round trip of
at least 0.01 SOL on at least 20 distinct coins. A separate lane buys
0.02 SOL of a liquid coin (reserve 5–65 SOL, at least 2 buyers and
non-negative net flow over 32 slots) and sells on the first batch after
the fill, one at a time, until 26 distinct round trips are banked. It
keeps running even when the main lane is braked.

## Layout

- `main.ts` — entrypoint; wires the kit SDK shim to the strategy.
- `strategy.ts` — the strategy (all trading logic, no I/O).
- `vendor/makefun-bot.ts` — the kit's official SDK shim, byte for byte.
- `TEST_RESULTS.md` — real local grading numbers and honest caveats.
- `LICENSE` — MIT (SPDX-License-Identifier: MIT).

## Quick test

With the competition kit unpacked next to this repo:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process --worktree
```

Dev result at submission time: net PnL +1.364 SOL, 128 fills over 45
coins, 49 round trips, max drawdown 3.04%, guardrails met, action log
reproduced byte for byte on regrade. See `TEST_RESULTS.md` for the full
report and why dev numbers are evidence about behaviour, not a forecast
of the fresh 6-hour final window.
