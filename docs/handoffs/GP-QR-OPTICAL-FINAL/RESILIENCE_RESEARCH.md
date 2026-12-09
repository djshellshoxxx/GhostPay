# RESILIENCE_RESEARCH (GP-QR-OPTICAL-FINAL, lane B)

Source base `origin/main` `1366f40c`. Scope: the EXISTING GPQ1 wire protocol only. No protocol change is proposed or implemented here. Everything below is a seeded simulation (plus a few measurements of the real `Assembler`); no camera, display, phone or real optics were measured. Pre-audit, not audited, testnet-only project.

Reproduce: `QR_PROTO_FULL=1 npx vitest run src/protocol-resilience.test.ts --coverage=false` in `packages/qr-exchange` (about 15 s). Raw numbers: `evidence/protocol/resilience-results.json` (seed 32337, 10000 trials per cell, periodic cells 400 trials).

## 1. Model

- n frames (the real encoder gives n = 4 for 1100 B, 16 for 4800 B, 55 for 16 KiB, 64 for 32 KiB at the default 400 chars; checked by a test).
- Time is divided into slots; in each slot the sender displays one frame, the receiver either sees it or loses it. The receiver joins at a uniformly random position of the display schedule. A trial ends when all n distinct frames were seen (the same event on which the real `Assembler` completes; a test replays 5 x 4 trials per n into the real `Assembler` and checks it completes exactly on the last distinct frame and returns the payload).
- Loss models: i.i.d. with p in {0, 0.1, 0.3, 0.5}; Gilbert-Elliott bursts (mean burst 4 slots, same average p); deterministic periodic loss (every k-th slot lost, k in {2,3,4,5}), the aliasing case where a decoder or camera samples the display with a fixed cadence.
- Schedules (all expressible with the existing frames; see `STRATEGY_NOTES` in `protocol-resilience.testutil.ts`):
  - `loop`: 0..n-1 repeated. `loopRandomOffset`: numeric order inside a cycle, a fresh random start frame each cycle. `shuffleCycle`: a fresh random permutation each cycle. `dwell2`: every frame shown twice in a row. `randomWithReplacement`: a random frame every slot (coupon-collector baseline). `loopRotate`: loop shifted by one frame each cycle (kept as a negative result). `missingFirst`: after the first pass only still-missing frames are shown; needs a human or UI back channel from the receiver, so it is an upper bound on what `missing()` can buy, not something a one-way display can do.

## 2. Closed forms used as checks (tests assert the simulation against them)

- Any schedule: E[slots] >= n/(1-p) (n successful receptions at rate 1-p).
- Loop or shuffle under i.i.d. loss: each frame needs a geometric number of cycles, P(done within C cycles) = (1 - p^C)^n, so E[C] = sum_{c>=0} (1 - (1 - p^c)^n) and n(E[C]-1)+1 <= E[slots] <= n E[C]. Loop with a random join point has exactly the distribution of a join at slot 0 (cyclic relabeling).
- Random display with replacement: E[slots] = n H_n / (1-p) exactly (coupon collector at rate 1-p).

Measured (10,000 trials per cell) against these: all loop means lie inside [lo, hi]; random display matches n H_n/(1-p) within 5 standard errors in every one of the 16 (n, p) cells (e.g. n=64, p=0.5: theory 607.2, measured 607.7).

## 3. Results

### 3.1 Mean slots to complete, i.i.d. loss (10,000 trials per cell)

| n | p | floor n/(1-p) | loop bounds lo..hi | loop | loop+rand offset | shuffle/cycle | dwell x2 | random | ideal feedback |
|---|---|---|---|---|---|---|---|---|---|
| 4 | 0 | 4.0 | 1.0..4.0 | 4.0 | 4.9 | 4.9 | 7.0 | 8.4 | 4.0 |
| 4 | 0.1 | 4.4 | 2.5..5.5 | 5.1 | 5.8 | 5.8 | 7.3 | 9.2 | 4.6 |
| 4 | 0.3 | 5.7 | 5.9..8.9 | 7.9 | 8.4 | 8.4 | 9.2 | 11.9 | 6.1 |
| 4 | 0.5 | 8.0 | 11.0..14.0 | 12.8 | 13.1 | 13.2 | 13.5 | 16.4 | 8.5 |
| 16 | 0 | 16.0 | 1.0..16.0 | 16.0 | 20.8 | 22.0 | 31.0 | 54.3 | 16.0 |
| 16 | 0.1 | 17.8 | 16.7..31.7 | 26.9 | 29.4 | 30.0 | 33.8 | 60.1 | 18.3 |
| 16 | 0.3 | 22.9 | 37.9..52.9 | 47.0 | 48.5 | 48.9 | 51.0 | 77.4 | 23.7 |
| 16 | 0.5 | 32.0 | 71.0..86.0 | 79.8 | 80.6 | 80.3 | 82.5 | 108.0 | 33.3 |
| 55 | 0 | 55.0 | 1.0..55.0 | 55.0 | 72.9 | 79.0 | 109.0 | 252.8 | 55.0 |
| 55 | 0.1 | 61.1 | 82.5..136.5 | 120.5 | 129.5 | 130.1 | 135.8 | 279.7 | 61.9 |
| 55 | 0.3 | 78.6 | 183.3..237.3 | 215.2 | 219.9 | 222.1 | 231.2 | 359.7 | 79.8 |
| 55 | 0.5 | 110.0 | 338.0..392.0 | 367.4 | 369.7 | 371.0 | 378.3 | 507.7 | 111.8 |
| 64 | 0 | 64.0 | 1.0..64.0 | 64.0 | 85.0 | 92.6 | 127.0 | 303.3 | 64.0 |
| 64 | 0.1 | 71.1 | 99.7..162.7 | 144.1 | 155.1 | 154.9 | 162.4 | 337.3 | 72.0 |
| 64 | 0.3 | 91.4 | 221.1..284.1 | 259.7 | 265.7 | 265.8 | 277.4 | 435.6 | 92.9 |
| 64 | 0.5 | 128.0 | 407.0..470.0 | 442.1 | 445.2 | 445.0 | 452.1 | 607.7 | 129.9 |

Time to complete is slots / frame rate. README assumes about 2 frames/s: the loop at p=0.3 needs about 23 s for n=16, 108 s for n=55 and 130 s for n=64 on average (p99: 50 s, 194 s, 234 s); at p=0 it is exactly n/2 = 8, 27.5 and 32 s. Frame rate itself is unmeasured here.

### 3.2 99th percentile slots, i.i.d. loss

| n | p | loop | loop+rand offset | shuffle/cycle | dwell x2 | random | ideal feedback |
|---|---|---|---|---|---|---|---|
| 4 | 0 | 4 | 7 | 7 | 7 | 22 | 4 |
| 4 | 0.1 | 12 | 12 | 12 | 15 | 23 | 7 |
| 4 | 0.3 | 20 | 22 | 21 | 23 | 32 | 12 |
| 4 | 0.5 | 36 | 35 | 35 | 35 | 44 | 18 |
| 16 | 0 | 16 | 30 | 30 | 31 | 116 | 16 |
| 16 | 0.1 | 55 | 57 | 56 | 63 | 127 | 23 |
| 16 | 0.3 | 99 | 100 | 102 | 96 | 166 | 33 |
| 16 | 0.5 | 175 | 174 | 171 | 176 | 230 | 49 |
| 55 | 0 | 55 | 105 | 105 | 109 | 468 | 55 |
| 55 | 0.1 | 216 | 232 | 224 | 219 | 514 | 69 |
| 55 | 0.3 | 387 | 399 | 409 | 421 | 678 | 95 |
| 55 | 0.5 | 673 | 670 | 687 | 687 | 942 | 139 |
| 64 | 0 | 64 | 121 | 122 | 127 | 542 | 64 |
| 64 | 0.1 | 253 | 272 | 267 | 255 | 634 | 80 |
| 64 | 0.3 | 469 | 485 | 472 | 498 | 801 | 109 |
| 64 | 0.5 | 816 | 824 | 811 | 833 | 1115 | 160 |

### 3.3 Burst loss (mean burst 4 slots) against i.i.d. loss at the same average p, mean slots

| n | p | loop burst / iid | loop+rand offset burst / iid | shuffle burst / iid | dwell x2 burst / iid |
|---|---|---|---|---|---|
| 4 | 0.1 | 4.8 / 5.1 | 5.9 / 5.8 | 5.9 / 5.8 | 8.2 / 7.3 |
| 4 | 0.3 | 7.1 / 7.9 | 8.4 / 8.4 | 8.3 / 8.4 | 11.4 / 9.2 |
| 4 | 0.5 | 11.4 / 12.8 | 12.8 / 13.1 | 12.8 / 13.2 | 16.8 / 13.5 |
| 16 | 0.1 | 21.3 / 26.9 | 26.0 / 29.4 | 27.7 / 30.0 | 42.2 / 33.8 |
| 16 | 0.3 | 38.1 / 47.0 | 41.8 / 48.5 | 44.3 / 48.9 | 69.4 / 51.0 |
| 16 | 0.5 | 71.5 / 79.8 | 74.6 / 80.6 | 76.5 / 80.3 | 108.5 / 82.5 |
| 55 | 0.1 | 95.8 / 120.5 | 107.1 / 129.5 | 119.9 / 130.1 | 193.4 / 135.8 |
| 55 | 0.3 | 189.9 / 215.2 | 197.5 / 219.9 | 213.2 / 222.1 | 334.6 / 231.2 |
| 55 | 0.5 | 350.6 / 367.4 | 352.7 / 369.7 | 366.0 / 371.0 | 517.2 / 378.3 |
| 64 | 0.1 | 115.9 / 144.1 | 128.0 / 155.1 | 143.6 / 154.9 | 233.3 / 162.4 |
| 64 | 0.3 | 231.0 / 259.7 | 237.8 / 265.7 | 256.3 / 265.8 | 401.2 / 277.4 |
| 64 | 0.5 | 423.8 / 442.1 | 428.6 / 445.2 | 437.9 / 445.0 | 620.6 / 452.1 |

### 3.4 Deterministic periodic loss: completion rate within 60 cycles / mean cycles (400 trials per cell)

| n | loss period k | k divides n | loop | loop+rand offset | shuffle/cycle | dwell x2 | loopRotate |
|---|---|---|---|---|---|---|---|
| 4 | 2 | yes | 0% / 60.0 | 100% / 3.0 | 100% / 3.6 | 100% / 1.9 | 100% / 1.9 |
| 4 | 3 | no | 100% / 1.8 | 100% / 2.3 | 100% / 2.4 | 100% / 1.8 | 100% / 4.0 |
| 4 | 4 | yes | 0% / 60.0 | 100% / 2.0 | 100% / 2.0 | 100% / 1.8 | 100% / 1.6 |
| 4 | 5 | no | 100% / 1.5 | 100% / 1.8 | 100% / 1.8 | 100% / 1.8 | 100% / 1.5 |
| 16 | 2 | yes | 0% / 60.0 | 100% / 3.3 | 100% / 5.1 | 100% / 2.0 | 100% / 2.0 |
| 16 | 3 | no | 100% / 1.9 | 100% / 3.1 | 100% / 3.4 | 100% / 2.0 | 100% / 16.0 |
| 16 | 4 | yes | 0% / 60.0 | 100% / 2.5 | 100% / 2.8 | 100% / 2.0 | 100% / 1.9 |
| 16 | 5 | no | 100% / 1.9 | 100% / 2.4 | 100% / 2.5 | 100% / 1.9 | 100% / 15.0 |
| 55 | 2 | no | 100% / 2.0 | 100% / 4.8 | 100% / 6.8 | 100% / 2.0 | 100% / 55.5 |
| 55 | 3 | no | 100% / 2.0 | 100% / 3.3 | 100% / 4.4 | 100% / 2.0 | 100% / 55.0 |
| 55 | 4 | no | 100% / 2.0 | 100% / 2.8 | 100% / 3.6 | 100% / 2.0 | 100% / 2.0 |
| 55 | 5 | yes | 0% / 60.0 | 100% / 2.5 | 100% / 3.2 | 100% / 2.0 | 100% / 2.0 |
| 64 | 2 | yes | 0% / 60.0 | 100% / 3.3 | 100% / 7.0 | 100% / 2.0 | 100% / 2.0 |
| 64 | 3 | no | 100% / 2.0 | 100% / 3.4 | 100% / 4.5 | 100% / 2.0 | 0% / 60.0 |
| 64 | 4 | yes | 0% / 60.0 | 100% / 2.6 | 100% / 3.7 | 100% / 2.0 | 100% / 2.0 |
| 64 | 5 | no | 100% / 2.0 | 100% / 2.6 | 100% / 3.2 | 100% / 2.0 | 100% / 2.0 |

## 4. Findings

1. **On a clean channel a plain loop is optimal**: exactly n slots from any join point (sd 0 in the simulation), the same as the n/(1-p) floor. Any randomized order costs more when nothing is lost: n=64 needs 92.6 slots with a fresh random permutation per cycle (+45%) and 85.0 with a random start offset per cycle (+33%); n=16: +37% / +30%.
2. **Under i.i.d. or burst loss the schedule hardly matters once loss is real**: shuffling costs about +8% at p=0.1 (n=64) and +0.7% at p=0.5; bursts do not hurt a loop (they lose adjacent frames, which overlaps losses; the loop is slightly faster than under i.i.d. loss at the same p).
3. **Random-with-replacement display is the wrong baseline to copy**: at n=64 it needs 303 slots on a clean channel against 64 for a loop (n H_n, coupon collector; 4.7x), and 2.3x / 1.7x / 1.4x a loop at p = 0.1 / 0.3 / 0.5.
4. **Repeating every frame back to back (dwell x2) is not free**: it doubles the clean-channel time (2n-1 slots) and, under burst loss, is clearly worse than a plain loop (n=64, p=0.3: 401 against 231 slots) because one burst wipes both copies. It only helps against periodic aliasing with k>=2.
5. **A plain loop can livelock**: if the receiver loses slots at a fixed cadence k and k divides n, the same frames are lost every cycle. Simulated: loop completion 0% within 60 cycles for (n=4,k=2,4), (n=16,k=2,4), (n=55,k=5), (n=64,k=2,4); all of those complete with a fresh random start offset or permutation per cycle (every tested cell 100%; worst cell is k=2, i.e. half of all slots lost: mean <= 4.8 cycles for the offset variant and <= 7.0 for the full shuffle). A loop completes whenever k does not divide n (about 2 cycles). Whether any real camera/display pair shows such a cadence is UNVERIFIED; the mechanism needs a fixed relation between display period and decoder sampling.
6. **Negative result: rotating the loop by one frame per cycle is not a fix.** It cures k | n but introduces stalls of about n cycles for some coprime k (n=64,k=3: 0% completion within 60 cycles; n=55,k=2: 56 cycles; n=16,k=3: 16 cycles) because the lost slot index and the frame index drift in lockstep. No deterministic schedule tested is robust to every period.
7. **The receiver-side `missing()` list is worth far more than any display schedule, if it can reach the sender**: with ideal feedback (show only missing frames after the first pass) n=64 at p=0.5 needs 130 slots against 442 for the loop (3.4x faster, within 1% of the 128-slot floor); n=64, p=0.1: 72 against 144. Without a human or UI back channel this cannot happen on a one-way optical link.
8. **Randomizing the sender start offset once changes nothing** under any loss model tested (a receiver that joins at a random point sees a cyclic relabeling); randomization only helps when it is renewed every cycle (findings 1 and 5).

## 5. Scheduling recommendation that needs NO protocol change

Display-side only (apps/web `QrFrame` / `qrMultipart` owners decide; nothing is implemented in this lane):

1. Show frames as an endless loop (never a single pass), at least 2 passes worth of time before telling the user to retry.
2. Default to **numeric order with a fresh random start frame every cycle** (`loopRandomOffset`): it keeps the human-readable "frame k of n" progression, is +7% to +9% over a plain loop at p=0.1 (n >= 16), +2% to +3% at p=0.3 and about +1% at p=0.5, costs about +30% on a perfectly clean channel (n=64: 85 against 64 slots), and removes the fixed-cadence livelock (finding 5). A full per-cycle shuffle is equivalent in robustness but slightly slower in every cell (93 against 85 slots at n=64, p=0).
3. Do not repeat frames back to back and do not sample frames at random with replacement.
4. Receiver UI: show `Assembler.missing()` and the frame counter. If a "show frame k" or "show only these frames" control is ever added to the sender page, that is the single biggest win measured (finding 7); it needs UI work and a user, not a wire change, and is an owner decision.
5. Measure the real frame-loss rate p and any decoder cadence on devices before tuning further; none of the p values here are measured.

## 6. Fountain / erasure coding (future design option only)

NOT implemented, NOT proposed for this change set, and it requires a protocol change (a new frame type or `GPQ2`, new parser, new decoder state, new tests, specification and ADR updates) and **explicit OWNER APPROVAL** before any work starts. Why it is on the table: with a rateless or MDS-style erasure code the receiver needs about n(1+eps) distinct frames in any order, so the expected slots approach the floor n/(1-p). Against the loop measured above that is at most a factor of 3.5 at p=0.5 (n=64: 442 vs 128 slots), 2.8 at p=0.3 and 2.0 at p=0.1; at p=0 a loop is already optimal. Costs and risks that this lane did not quantify (all UNVERIFIED): decoder CPU and memory (Gaussian elimination or peeling over up to 64+ frames in a browser), the epsilon overhead of a concrete code at n<=64, a forged or corrupted frame poisons every combination it participates in (today a bad frame poisons one index, see `evidence/protocol/spec-probes.out.txt` P7), the per-frame CRC and the final 64-bit session hash would need to be redesigned, and the current "any order, any subset, repeat freely" mental model and README capacity table would change.

## 7. Decoder resource usage and cancellation responsiveness (measured only where stated)

Measured in the full stress run (`evidence/protocol/stress-results.json`, 22130 lifecycle operations, 1013796 frames, node v22.23.5, shared machine with other lanes running, so latencies are upper-biased):

- `Assembler.add` latency over 115040 timed adds of valid frames: p50 0.004 ms, p95 0.015 ms, p99 0.566 ms, max 5.36 ms. The completing add (base64url decode + SHA-256 of up to 32 KiB; 4200 timed, all sizes 1 B to 32 KiB) p50 0.046 ms, p95 1.75 ms, p99 2.42 ms, max 21.81 ms.
- `add` is synchronous and has no timers, promises or listeners (read from `assembler.ts`; expiry is evaluated lazily on the next frame), so there is nothing to cancel and no work outlives a call; the longest single call measured (5.4 ms) is therefore the protocol layer's worst-case latency before a caller can act on an abort between two frames.
- Hostile input: 1 MiB, 10 MiB and 16 MiB strings, 10^6 slashes, 200k magic repeats, a 100k-digit index and 100k astral characters are all rejected with `BAD_CHUNK` in about 3 microseconds (the text-length check precedes any regex; `evidence/protocol/hostile-timing.out.txt`), leaving the session and `missing()` unchanged.
- Memory held per transfer is at most 64 chunks x 700 chars plus one 32 KiB payload copy (about 80 KB). Retained JS heap after a forced gc, sampled every 1000 operations over 22130 operations: 10.4 MB at the first sample, a peak of 12.6 MB, 12.2 MB at the last sample; the second half of the run is flat (12.1 to 12.6 MB, no monotone growth) while RSS moved from 185 to 192 MB. This is a trend of the JS heap and RSS only: no claim is made that secrets are erased from memory (DEVIATIONS.md item 7 still applies).

UNVERIFIED (not measured by this lane): camera frame rate and decode latency (jsQR / `BarcodeDetector`), abort latency of `scanFromVideo` and `startCamera`, CPU use of the QR decoders, real frame-loss rates, display refresh beating, and phone-side memory. Those belong to the optical/camera lanes.

## 8. Limits of this study

- Slots are idealized: a lost slot is lost for the whole slot, a received slot is decoded perfectly, display and camera clocks are not modelled except through the periodic-loss pattern.
- The i.i.d., burst and periodic loss models are assumptions, not device measurements.
- Only completion of the distinct-frame set is modelled; the `Assembler` side of that event is checked against the real implementation, the optical side is not.
