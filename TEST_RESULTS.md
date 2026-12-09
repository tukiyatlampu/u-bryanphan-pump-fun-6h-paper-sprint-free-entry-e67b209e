# Test results

All numbers are from real local runs on 2026-12-10 (WIB) against the
official competition kit for
`u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e` (dev phase,
dataset `src-calib`, 128,058 events, 24 h window, sampled 1/16 of mints:
1,222 coins, 35 completions). The final phase runs on a fresh 6 h forward
window that does not exist yet, so dev numbers are evidence about
behaviour, not a forecast.

## Official kit grader (`grade-local`, process driver, worktree)

```
kit ... dev: verified 38 files
dataset src-calib: 128058 events
grading: two executions
status    finished
net PnL   1.364384142 SOL  (return 0.136438414, 90% interval 0.014548976 .. 2.982747258 SOL)
top coins 3 coins made 72% of the gains; without them net PnL is -0.02 SOL
trading   128 fills over 45 coins, 49 round trips, win rate 0.163265306,
          max drawdown 0.030442539, 6 rejected, 2 failed
fees      0.273462866 SOL curve + 0.013650000 SOL tx;
          at 2x fees net PnL 1.063916966 SOL
guardrails met (coins ok: 45 hold a round trip of at least 0.010000000 SOL,
          over 49 such round trips, drawdown ok)
action_log_sha256 6261db1e8df5ad24dffa70b0c50fe226f2c00fe231dd411a34c113cb5bda4d9c
result_sha256     4a8a67600404387cf7e76526bbfb251383eca79cf9472496091cf8d12b4b1e65
L1 regrade        reproduced byte for byte
```

Determinism: the grader executes the entry twice and the L1 regrade
reproduced the action log byte for byte. The strategy reads no clock, no
randomness, no environment and no files. Local Node is v24.22.1 while the
server sandbox pins Node 22.23.4, so `result_sha256` will differ on the
server for that reason alone; the process driver runs unisolated and
records no image digest.

## Baselines on the same dev window

- Hold cash: net PnL exactly 0 by construction; a prize needs net PnL
  above 0 after every fee.
- Equal weight (kit baseline, graded the same way): net PnL
  −0.019283154 SOL, 5 fills over 5 coins, guardrails NOT met (only 1 coin
  holds a round trip of at least 0.01 SOL).
- This entry: +1.364 SOL with guardrails met and 3.04% max drawdown
  against a 50% guardrail limit.

## Design checks behind the parameters

- Every buy is hard-clamped to `state.maxBuyLamports(mint)` (the 1% of
  real reserve per-reply cap) and to free cash including the tx fee, so
  sizing never relies on a rejection to stay legal; the 6 rejected and 2
  failed orders in the dev run are slippage/latency outcomes, not size
  violations.
- The probe lane counts distinct mints with a completed round trip
  (`tripMints`) plus probes in flight, targeting 26 against the 20-coin
  guardrail, and runs even when the main lane is braked. On the 24 h dev
  window the bot banked 45 qualifying coins; a 6 h final window has
  roughly a quarter of the coins, which is exactly why the probe lane
  starts immediately instead of pacing itself.
- The regime gate (512-slot universe net flow) and the staged brake
  (0.6 / 1.0 SOL) exist for the fresh final window, not for dev: they
  trade a little dev upside for not blowing up when the whole tape is
  selling. An earlier iteration of this design without the regime gate
  scored +0.919 SOL on the same dev window with 9.1% drawdown.

## Known risks

- Concentration: the top 3 coins made 72% of the gains; without them the
  dev run is −0.02 SOL. A 6 h final window will likely hinge on one or
  two runners, and the 90% interval's low end (+0.015 SOL) says the edge
  over hold-cash is real but thin.
- Win rate is 16.3%: this is a many-small-losses, few-big-wins profile.
  The staged brake bounds a bad regime; it does not prevent one.
- Guardrail pace in 6 h is inferred, not proven: dev proves the probe
  mechanism, not its speed on a quarter-size window.

## Revision (2026-12-10, after first kit check)

Probe-lane hardening in `strategy.ts`: a probe must exit on the next
batch, so the lane now skips coins whose creator sold within the last
64 slots and coins whose 32-slot tape is sell-dominated
(`sellShare > 0.65`). Those were the probes most likely to bleed fees
or fail to round-trip, wasting the slot the 6 h guardrail pace depends
on. No main-lane parameters changed.

Re-graded with the same official kit command (`grade-local`, process
driver, worktree) on the same dev window:

```
status    finished
net PnL   1.366105333 SOL  (was 1.364384142, +0.001721191)
top coins 3 coins made 72% of the gains; without them net PnL is -0.01 SOL
trading   128 fills over 45 coins, 49 round trips, win rate 0.163265306,
          max drawdown 0.030437879 (was 0.030442539), 7 rejected, 2 failed
fees      0.273484654 SOL curve + 0.013650000 SOL tx;
          at 2x fees net PnL 1.065595656 SOL
guardrails met (coins ok: 45, over 49 round trips, drawdown ok)
action_log_sha256 17efe840c3c60c0c904936a27b6c2c00f2f248a54f759d778d98384672ff8259
result_sha256     8ac612135f44b88ba77dacbbeadfd3127fdbb395dbd4c46fabac3d2f453877c4
L1 regrade        reproduced byte for byte
```

Net PnL and drawdown both improved marginally; one extra order was
rejected (7 vs 6, a slippage/latency outcome). Concentration risk is
unchanged (top 3 coins still 72% of gains).
