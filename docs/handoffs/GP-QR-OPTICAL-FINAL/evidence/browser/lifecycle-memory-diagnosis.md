# Lifecycle memory diagnosis (Lane C, check `j1-lifecycle-loop`)

Why this file exists: the first full run (`lifecycle-first-run-retain.json`) FAILED `j1-lifecycle-loop` on Chromium (+434 MiB) and WebKit (+604 MiB in 200 cycles) under the original criterion "browser process-tree PSS grows at most 400 MiB from the first sample to the end". JS heap, DOM nodes, listeners, live tracks and `<video>` elements were flat or zero in the same run, so the growth was native browser memory. The runs below were made to find out whether the library or the harness causes it. Nothing here was changed in `packages/qr-exchange/src`.

All numbers are Linux process-tree PSS (`/proc/<pid>/smaps_rollup`) of the whole browser (plus the Playwright driver) in MiB, desktop headless engines with virtual cameras, Chromium 158.0.8127.88 / Firefox 157.0 / WebKit 27.2 (Playwright WPE build). Loop variants (`--lifecycle-variant`): `library` = real `startCamera` + `createDefaultReader` + `scanFromVideo` + stop, ended tracks dropped from the page-side registry between cycles; `library-retain` = same but the harness keeps every ended track in an array (what the first run did); `raw` = control loop with no `@ghostpay/qr-exchange` code (getUserMedia -> `<video>` -> stop tracks). Cycle 0 is the idle page before the first cycle. Chromium readings marked "forced GC" follow `HeapProfiler.collectGarbage`; WebKit and Firefox offer no GC hook, so their numbers include whatever garbage the engine has not collected yet.

## Findings

1. **The harness itself caused the WebKit growth.** WebKit `library-retain` ramps linearly (+4.06 MiB per cycle, 600 -> 1629 MiB in 300 cycles); WebKit `library` (ended tracks dropped) is flat after warm-up (521 -> 551 MiB over 700 cycles, tail slope -0.002 MiB/cycle). The runner now drops ended tracks between cycles (`LIFE.created` counts them), so it no longer keeps native track objects alive.
2. **Chromium's growth is bounded and is not the library.** After a 50-cycle warm-up the Chromium renderer ramps about 1.18 MiB per cycle (one 640x480 RGBA frame), then stops at a fixed ceiling around cycle 400 and stays flat (post-GC total PSS 795, 797, 796, 795, 797 at cycles 400, 450, 500, 550, 600; 1000-cycle final run tail slope 0.000 MiB/cycle over cycles 600-1000). `library` and `library-retain` behave the same, JS heap stays 2.2 -> 2.3 MiB, DOM nodes 22 -> 22, listeners 15 -> 15, live tracks 0.
3. **The control without library code (`raw`) is flat on Chromium (+2 MiB in 500 cycles) and the ramp comes from `drawImage(<video>)`.** `chromium-drawimage-memory.txt` (script `native-browser/chromium-drawimage-memory.mjs`, a bare page, no `@ghostpay` code): repeated `drawImage(video from Chromium's fake capture device) + getImageData` grows the renderer by about 0.19 MiB per call, linearly from 78 to 533 MiB over about 2,450 calls and then stops dead at 535 +/- 1 MiB for the remaining 550 calls; the same loop without `drawImage` stays at 83 MiB. Reading frames through a canvas is exactly what `createCanvasGrabber` must do, so this is a Chromium (headless, fake device) cache, not a leak in the library. It could still differ with real cameras and GPU-backed canvas; that is item L5 in `PHYSICAL_DEVICE_CHECKLIST.md`.
4. **WebKit's `raw` control (no library code) grows too** (+1.67 MiB/cycle over 300 cycles) while the `library` loop does not. WebKit cannot be forced to GC here, so its figure depends on GC pacing: the library loop allocates more JavaScript and gets collected sooner. Treat WebKit PSS as a coarse indicator only; it shows no unbounded growth attributable to the library, it does not prove memory is released.
5. **Firefox is flat** in the `raw` control (483 -> 472 MiB) and bounded in the `library` loop (+105 MiB warm-up, tail slope -0.113 MiB/cycle in the final run).

## What changed in the runner because of this

- PSS is read after the forced GC (Chromium) and a 300 ms settle, and the pre-GC reading is kept as `rssKiBPreGc`; each sample also carries `pssMiBByProcess` (renderer, gpu, utility, WebKit/Firefox processes, driver).
- The criterion is no longer "total growth since the first sample" (it fails any warm-up). It is **the least-squares slope over the last 40 % of the cycles (at least the last 3 samples) <= 0.25 MiB/cycle**. A leak that retains one 640x480 frame per cycle (1.17 MiB) exceeds that by a factor of 4.7 once warm-up is over. Negative control `M12` injects exactly such a leak and requires `j1-lifecycle-loop` to fail (see `negative-controls.md`).
- The default cycle counts are 1000 (Chromium) and 400 (Firefox, WebKit) so the tail window lies beyond warm-up on every engine. A shorter run can show a high tail slope that is only unfinished warm-up and will FAIL conservatively; compare `--lifecycle-variant raw`.
- The original failing run is kept as evidence (`lifecycle-first-run-retain.json`, and its row in the table below). It is a FAIL under the criterion that was written first; the criterion was changed after the diagnosis above, not to hide a result, and the cause is documented.

## Data

| Engine | Loop | Cycles | GC | PSS MiB at cycle 50 | final | tail slope MiB/cycle (last 40 %) |
|---|---|---|---|---|---|---|
| chromium | first full run (harness retained every ended track, pre-GC reading) | 1000 | forced GC after the reading | 613 | 1047 | 0.048 |
| firefox | first full run (harness retained every ended track, pre-GC reading) | 200 | none available | 933 | 1039 | 0.586 |
| webkit | first full run (harness retained every ended track, pre-GC reading) | 200 | none available | 635 | 1239 | 4.034 |
| chromium | library loop, tracks pruned, pre-GC reading | 500 | forced GC after the reading | 438 | 813 | 0.361 |
| chromium | library loop, tracks retained, pre-GC reading | 500 | forced GC after the reading | 432 | 830 | 0.423 |
| chromium | CONTROL: raw getUserMedia -> <video> -> stop, no @ghostpay code, pre-GC | 500 | forced GC after the reading | 343 | 345 | -0.014 |
| chromium | library loop, tracks pruned, post-GC reading | 600 | forced GC, 300 ms settle, then reading | 405 | 797 | 0.004 |
| webkit | library loop, tracks pruned | 700 | none available | 521 | 551 | -0.002 |
| webkit | library loop, tracks retained | 300 | none available | 600 | 1629 | 4.058 |
| webkit | CONTROL: raw getUserMedia -> <video> -> stop, no @ghostpay code | 300 | none available | 404 | 695 | 1.671 |
| firefox | CONTROL: raw getUserMedia -> <video> -> stop, no @ghostpay code | 300 | none available | 483 | 472 | -0.015 |

Series (cycle:MiB, process-tree PSS, cycle 0 is the page before the first cycle):

- chromium, first full run (harness retained every ended track, pre-GC reading): `0:515 50:613 100:688 150:744 200:813 250:866 300:924 350:992 400:1023 450:1021 500:1031 550:1030 600:1037 650:1033 700:1032 750:1038 800:1038 850:1042 900:1061 950:1049 1000:1047`
- firefox, first full run (harness retained every ended track, pre-GC reading): `0:806 50:933 100:980 150:1038 200:1039`
- webkit, first full run (harness retained every ended track, pre-GC reading): `0:330 50:635 100:836 150:1059 200:1239`
- chromium, library loop, tracks pruned, pre-GC reading: `0:331 50:438 100:483 150:560 200:607 250:661 300:737 350:780 400:835 450:809 500:813`
- chromium, library loop, tracks retained, pre-GC reading: `0:323 50:432 100:503 150:564 200:623 250:681 300:745 350:800 400:848 450:840 500:830`
- chromium, CONTROL: raw getUserMedia -> <video> -> stop, no @ghostpay code, pre-GC: `0:325 50:343 100:344 150:345 200:346 250:347 300:348 350:347 400:346 450:345 500:345`
- chromium, library loop, tracks pruned, post-GC reading: `0:327 50:405 100:464 150:523 200:583 250:645 300:701 350:760 400:795 450:797 500:796 550:795 600:797`
- webkit, library loop, tracks pruned: `0:299 50:521 100:529 150:535 200:539 250:548 300:546 350:549 400:545 450:547 500:555 550:543 600:548 650:545 700:551`
- webkit, library loop, tracks retained: `0:299 50:600 100:812 150:1014 200:1223 250:1428 300:1629`
- webkit, CONTROL: raw getUserMedia -> <video> -> stop, no @ghostpay code: `0:298 50:404 100:451 150:469 200:528 250:611 300:695`
- firefox, CONTROL: raw getUserMedia -> <video> -> stop, no @ghostpay code: `0:455 50:483 100:480 150:474 200:474 250:473 300:472`

Raw per-run JSON of the diagnostic runs was written to the session scratchpad and is not committed; the committed `browser-matrix.json` carries the final run's samples (`lifecycle.<engine>.samples`, with `pssMiBByProcess`). Reproduce any row with `node packages/qr-exchange/qualification/native-browser.mjs --engines <engine> --only j1 --skip-multipart --lifecycle <N> --lifecycle-variant <library|library-retain|raw> --out <dir>` (use `--lifecycle-other` for Firefox/WebKit).
