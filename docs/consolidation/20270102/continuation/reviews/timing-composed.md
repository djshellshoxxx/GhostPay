# GP-0102B-REV-B6 · Settings retry timing

**Independent AI review** — No blocking issue found in the test change. Keep the dispatch clock and the independent route and timer checks. The controlled runs reproduce a way the prior check could fail and demonstrate that an early retry still fails. The historical failure's exact cause remains unverified.

| Object | Pin |
| --- | --- |
| Base | `854a48c6aaa64f5a532252accbb04260eb69c4df` |
| Head | `a0cd8df42c2b4a73768e7a79a3b59cb03ef974a4` |
| Head tree | `44fa67bf2c0e48817e9b33d781611d0efaa46e52` |

From `review/0102b-review-b`, I checked Git objects and existing local evidence without switching branches, running the test scripts or accessing the network. The intermediate commit `7187924738a91c057806797859b7ca4ced53a310` adds five claim lines. The final commit changes only `apps/web/e2e/tor-settings.spec.ts` with 16 additions and six removals. The base-to-head whitespace check passed. Product code, configurations and thresholds are unchanged.

## Clock and test signal

- `apps/web/src/views/Scan.tsx` lines 584–605 pass the scan controller signal and timing preference to both Settings clients. `apps/web/src/lib/scanPrivacy.ts` lines 18, 44–48 and 928–944 select the guarded fetch transport, a 30,000 ms timeout, three retries and 500 ms base delay.
- `packages/chain-adapters/src/rpc.ts` lines 273–302 arm a timeout then call global fetch with the abort signal. Lines 415–418, 528–535, 605–609 and 644–648 explain the 250, 500 and 1,000 ms waits for the existing fixed jitter sample. The test fixes that sample only after key generation.
- The spec at lines 144–170 records page-local monotonic timestamps immediately before forwarding the selected URL to the original fetch with its unchanged receiver and arguments. This measures application calls within one clock domain. It makes no claim about on-wire times. The separate route handler still verifies actual intercepted requests. Lines 173–191 require four selected requests, the original endpoint order, error state, ordered timer subsequence and one timestamp per selected request. The three elapsed windows remain [30,175, 32,250), [425, 2,500) and [925, 3,000) ms.
- Remaining variability includes a long scheduling pause between timeout registration and the first fetch, or slow response delivery before a later retry. A requested delay and a dispatch interval measure different things. The ordered timer check can admit unrelated timers, and the elapsed interval can include other work. Retaining both checks and the route assertions is appropriate.

## Controlled evidence

I compared `clocktest.py`, `clock_candidate.py` and their three local instrumented specimens with the pinned sources. The delay is inserted **inside** the first selected route handler before recording its trace time. That request is already meant to remain unanswered. The diagnostic's route-entry sample is taken before the injected wait. Both diagnostic runs reported four zero values for Playwright request start time at interception.

| Local log | Injected observation delay | Browser dispatch gaps in ms | First recorded callback gap in ms | Outcome |
| --- | ---: | --- | ---: | --- |
| `clock-diagnostic-0.log` | 0 | 30,278.3 / 551.9 / 1,051.4 | 30,275 | Prior check passed |
| `clock-diagnostic-225.log` | 225 | 30,256.2 / 539.6 / 1,040.5 | 30,032 | Prior check failed below 30,175 |
| `clock-candidate-new.log` | 225 | 30,255.7 / 560.3 / 1,021.8 | 30,035 | Candidate passed through cancellation |
| `clock-candidate-early.log` | 0 | 30,008.8 / 517.8 / 1,042.8 | 30,005 | Candidate rejected early dispatch |

In the delayed diagnostic, the first route-entry gap was 30,263.5 ms. The artificially late observation alone made the recorded gap too short. The early specimen changes a requested 250 ms delay to 5 ms after the original value is recorded. The timer-order check completed before the first elapsed assertion failed at `early.spec.ts` line 195. This demonstrates sensitivity to an actual shortened wait despite a nominally correct requested schedule.

## Routing, cancellation and limits

The unchanged handler at spec lines 110–132 lets only allowlisted local static GETs continue, handles the two synthetic RPC endpoints locally and records unexpected traffic, including WebSockets. The trace attachment at lines 203–206 contains only endpoint index, relative callback time and RPC method. No new request payload, key, URL or header is attached. The test expects only `eth_chainId` calls. The second scan exercises the original Cancel action while a request is pending, checks the cancelled UI, returns a late 503 and watches another 750 ms for further requests. That covers the next 250 ms retry slot. It does not establish indefinite silence or independently inspect the native abort event.

These four experiments cover the second Settings RPC only on desktop Chromium, with service workers blocked and synthetic routes. They use the full local bundle associated with `606c4b132d3eb5ffce38b4a84c7b614acf1fa69b`. The probe checks its manifest, which records an unknown embedded commit. The scan view, privacy routing, RPC transport, baseline spec and imported test helpers match the base by Git comparison. The bundle has separate checkout changes. Treat uninstrumented runs of the pinned candidate on both Settings endpoints as separate qualification evidence. No Tor network, physical device, mainline CI or human approval is established here.

## GP-0102B-REV-B6a · Revised candidate

**Independent static AI review** — No new blocker identified. This revision supersedes the earlier candidate for integration. The table of controlled runs above belongs to the earlier review.

| Object | Pin |
| --- | --- |
| Base | `854a48c6aaa64f5a532252accbb04260eb69c4df` |
| Revised head | `b2e25a29b385aef72bccd88b89382de542bf5950` |
| Revised head tree | `d7a85ca77ab6701e80258bd71324526c4801b0a9` |

The revised head is a direct child of `a0cd8df42c2b4a73768e7a79a3b59cb03ef974a4`. Its sole difference is the proxy target at `apps/web/e2e/tor-settings.spec.ts` line 156. The bound function now invokes the native browser fetch with `window` as its receiver regardless of the receiver supplied to the proxy. The app invokes global fetch in this same page. The URL, options and abort signal pass through unchanged, and the timestamp still precedes the call. The proxy does not alter the returned promise. Routing, retry thresholds, test assertions, cancellation checks and attachment contents are unchanged. Both the incremental and base-to-head whitespace checks passed. There are no product changes.

I compared the regenerated `timeprobe/new.spec.ts` with the revised Git blob. It changes import locations, inserts the optional observation delay and logs the two sets of intervals. The early specimen adds only the 250-to-5 ms timer substitution. The initial revised-head attempt recorded in `clock-b2e25a29b385-preview-lock.log` stopped at a Vite preview lock before browser execution. It supplies no pass or failure for this test. Revised-head runtime qualification is tracked separately by the integration owner.
