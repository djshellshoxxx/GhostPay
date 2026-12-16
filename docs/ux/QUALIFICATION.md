# UX qualification: Home, shell and backup checklist (lab evidence)

Date: 2026-12-16. Branch `nodata/admiring-gates-20nxnd`, base `main` `d428dffc`. Lean build profile
(`GHOSTPAY_LOCAL_BUILD_PROFILE=lean`), `vite preview`, local Chromium (Playwright 1.64.1).

All numbers here are **lab** measurements on one Linux container. They are not field data: the app collects no
telemetry and none was added. No human participants took part; nothing here is a usability score. The planned study is
in `USABILITY_TEST_PROTOCOL.md`.

## 1. What was checked and how

| Check | Tool | Where |
|---|---|---|
| Token contrast, light and dark | Unit test, WCAG relative luminance | `apps/web/src/styles/tokens.contrast.test.ts` (58 cases) |
| Custody states only from evidence | Unit tests | `apps/web/src/views/Home.test.tsx` (21), `components/BackupChecklist.test.tsx` (10) |
| Reflow, target size, nav rows, heading position at 320, 375, 390, 768, 1024, 1440, 1920 px, light and dark | Playwright | `apps/web/e2e/ux-home-layout.spec.ts` |
| axe-core (WCAG 2.2 A/AA rules) on Home: no keys, backup required, disclosures open, at 320 and 1440 px | Playwright + axe-core 4.14 | same spec |
| Keyboard order, visible focus, Enter activates and moves focus | Playwright | same spec |
| Reduced motion | Playwright `reducedMotion: 'reduce'` | same spec |
| LCP, CLS, longest interaction | Playwright + PerformanceObserver | `apps/web/e2e/ux-lab-performance.spec.ts` |

A production-build defect was found and fixed during qualification: the CSS minifier rewrote `light-dark()` in bundled
CSS into a polyfill that resolved to nothing, so in built pages the new scheme colours (hover fills, the test badge,
card edges, the current-nav tint) were transparent. axe caught it as a colour-contrast failure on a hovered primary
button in Scan. The values now live in the unbundled `public/appearance.css`; a unit test keeps `light-dark()` out of
bundled CSS and the layout spec checks two built colours. Screenshots and numbers below are from the fixed build.

An earlier version of the layout spec (before the profile-aware and built-colour checks) was checked against the old stylesheet: with `main`'s `app.css` it fails 15 of 16 layout and focus tests
(the reduced-motion test passes either way), so it detects the regressions it is meant to catch.

## 2. Layout (Home, dark theme; light theme gives the same geometry)

| Width (px) | Header height before → after | First heading top before → after | Page height before → after | Horizontal scroll |
|---|---|---|---|---|
| 320 | 512 → 472 | 552 → 496 | 4497 → 3777 | none before or after |
| 375 | 416 → 427 | 456 → 451 | 3901 → 3351 | none |
| 390 | 416 → 421 | 456 → 445 | 3829 → 3272 | none |
| 768 | 249 → 294 | 289 → 318 | 2441 → 2301 | none |
| 1024 | 249 → 246 | 289 → 270 | 2138 → 2134 | none |
| 1440 | 249 → 246 | 289 → 270 | 2138 → 2134 | none |
| 1920 | 249 → 246 | 289 → 270 | 2138 → 2134 | none |

At 768 px the nine navigation entries take two rows, so the header is 45 px taller than before (the old nav used
smaller buttons). Below 640 px the nav is a three-column grid. From 1024 px it is one row with the Inter system font
used here and two rows with DejaVu Sans (CI runners): the first heading then starts at 318 px instead of 270 px, still
inside the 340 px budget. The spec allows at most two rows.

Controls smaller than 24 px on any of the seven main views: before, the 13 × 13 px privacy-mode checkbox; after, the
same checkbox at 22 × 22 px. It sits in a 44 px-high `<label>` that also toggles it, and no other target is within 24 px
of it in the screenshots (judged visually, not measured by a test), so it should meet WCAG 2.5.8 through the spacing
exception. Every other control on Home is 44 px or more.

Screenshots: `screenshots/before-*.png` and `screenshots/after-*.png` (1× scale, colour-quantised for size).

## 3. Contrast (computed from the tokens; the unit test enforces the floors)

| Pair | Light | Dark | Floor |
|---|---|---|---|
| Text on page | 16.90 | 15.42 | 4.5 |
| Secondary text on surface | 7.87 | 8.02 | 4.5 |
| Primary button text on primary | 7.35 | 5.13 | 4.5 |
| Same, hover | 9.82 | 6.17 | 4.5 |
| Danger on surface | 7.75 | 6.96 | 4.5 |
| Success on surface | 6.56 | 8.57 | 4.5 |
| "Testnet only" badge | 9.21 | 10.87 | 4.5 |
| Current nav item text on its tint | 15.15 | 13.86 | 4.5 |
| Control border on surface | 4.67 | 3.70 | 3.0 |
| Focus ring on page | 6.91 | 18.91 | 3.0 |

`--border-subtle` (card edges) is decorative and is never the only cue, so it has no floor.

## 4. Performance (lab)

| Profile | LCP | CLS | Longest interaction (INP proxy) | Transferred |
|---|---|---|---|---|
| Desktop 1440 px, no throttling | 208 ms | 0 | 72 ms | 1366 KB |
| 390 px, about "Slow 4G" (150 ms latency, 1.6 Mbit/s down) and 4× CPU slowdown | **2884 ms** | 0 | 184 ms | 462 KB (compressed) |

Budgets: LCP ≤ 2.5 s, CLS ≤ 0.1, INP ≤ 200 ms. The desktop run is gated on all three. The throttled run is gated on CLS
only. The table above is the first measurement, before code splitting.

### 4.1 Code splitting (owner decision 2026-12-16)

Cause of the miss, from the build output: the entry script was 1,537,887 bytes (460,283 gzip) and held every view.
Change: Home stays in the entry script; the other eight core views load with same-origin `import()` right after start
(`src/shellViews.tsx`, `src/viewLoader.tsx`, DEVIATIONS item 27, DDR-09).

Method: lean builds before (this branch at `2a99261`) and after (the final code of this change), served by one local
static server with gzip (as GitHub Pages serves them) and `Cache-Control: no-store`, Chromium at 390 × 844 with the same
throttling as the spec (150 ms latency, 1.6 Mbit/s down, 4× CPU). The two builds alternate run by run on the same idle
machine, 7 runs each. Lab numbers only.

| Lean build | JS before Home can render | Home LCP, median (range) | Invoice link (Pay first) LCP, median (range) | CLS |
|---|---|---|---|---|
| Before | 1,540,016 B in 1 file (460,739 gzip) | 2,960 ms (2,904 to 3,004) | 2,952 ms (2,924 to 3,068) | 0 (Home), 0.0332 (Pay) |
| After | 1,008,240 B in 10 files (304,934 gzip) | 2,208 ms (2,196 to 2,276) | 2,844 ms (2,812 to 2,904) | 0 (Home), 0.0332 (Pay) |

The Pay CLS of 0.0332 exists before and after. Two rejected variants, measured the same way: requesting all views at
once made the invoice-link LCP worse than before (3,264 ms), because Pay shared the bandwidth; starting after React's
first render instead of when the entry script runs cost the invoice link about 150 ms.

Home now meets the 2.5 s LCP budget in this lab setup; an invoice link opening Pay still does not (about 2.8 s). What
remains before Home renders is React, the English catalogue, the session and lock code and their crypto; moving those is
outside this change (they are other workers' areas). `e2e/ux-code-splitting.spec.ts` gates the lean initial JS at
1,100,000 bytes and checks that Home and an invoice link request the same view files with Pay alone first.

Limits: Chromium only. Whether Firefox and WebKit fetch a failed view again on "Try again" was not tested (Chromium
does, after an error; after a stall it may join the stalled request instead). The in-app release check covers only the
entry script, which no longer contains the view code; its text now says so.

Independent review of this change (six agents: three reviewers, each followed by an adversarial verifier): seven findings
confirmed and fixed (endless loading on a stalled download, focus lost on "Try again", the release-check wording, a
failure sentence that could be false after a lock, an overstated privacy claim, a weak e2e assertion, opaque test-setup
errors); two refuted. One confirmed finding is not caused by this change: Home's release check fetches the entry script
with `cache: 'no-store'` each time Home opens, so the host can tell a Home visit from an invoice link. It is recorded
for the owner of the release check, not changed here.

## 5. Not done

- No screen-reader pass (NVDA, JAWS, VoiceOver, TalkBack). The axe checks do not replace one.
- No real phones or tablets; only Chromium emulation (the existing device projects run other specs).
- No field data, by design.
- No human usability testing. No SUS score exists.
- Views other than Home and the Seller keys checklist were measured for overflow and target size only; their heuristic
  issues are in `HEURISTIC_AUDIT_BASELINE.md`.
