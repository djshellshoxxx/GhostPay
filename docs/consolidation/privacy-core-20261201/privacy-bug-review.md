# Bounded ux-core / ux-privacy review — 2026-12-01

Reviewed immutable main `0934ea094cb1db90293b74d2d1e9d9324e09a883` via `git show`, without changing checkout, index, refs or source. Read AGENTS.md, docs/ai/{WORKFLOW,HANDOFF,STOP_WORK_20261125}.md and .claude/skills/ghostpay-security-invariants/{SKILL,REFERENCE}.md. Main working checkout belongs another recovery chat; no recovery source was touched.

## Confirmed new P2 library correctness finding

**A failed retry renews expired successful evidence and changes unknown to OK.** Source: `packages/ux-core/src/netstate.ts:125-129`; freshness evaluation at `:210-214`. The failure branch retains prior `reachable` while overwriting `lastProbeAtMs` with the failed attempt time. A successful check older than the configured freshness window has already become stale/unknown; its first failed retry therefore makes it reachable/OK for another full window, without a successful response. This affects RPC and relayer endpoints.

Contract evidence: `packages/ux-core/src/netstate.stale.test.ts:32-37` explicitly expects healthy RPC evidence older than 300000ms to become unknown; `:45-49` requires the same for a configured relayer. `effective()` documents that old results read stale. `docs/ai/ACTIVE_WORK.md:3022-3026` records the already integrated stale-summary acceptance. Keeping one fresh failure tolerated is existing intended behavior and should remain so.

Minimal failing regression (insert into an additive test file in the ux-core package):

```ts
import { expect, it } from "vitest";
import { initNetState, reduceNet, summarize } from "./netstate.js";
it("does not revive an expired success after a failed retry", () => {
  const t = 1_700_000_000_000;
  let s = reduceNet(initNetState(true), {
    type: "configure", chainsWithRpc: [1], hasRelayer: false,
  }, t);
  s = reduceNet(s, { type: "probe", target: { kind: "rpc", chainId: 1 },
    result: { ok: true, latencyMs: 100 }, atMs: t }, t);
  const retryAt = t + 300_001;
  expect(summarize(s, retryAt).overall).toBe("unknown");
  s = reduceNet(s, { type: "probe", target: { kind: "rpc", chainId: 1 },
    result: { ok: false, reason: "timeout" }, atMs: retryAt }, retryAt);
  expect(summarize(s, retryAt).overall).toBe("unknown"); // actual: "ok"
});
```

Bounded local evidence: exact main and exact #777 donor were read from Git and transpiled in memory using installed TypeScript 5.9.3, then executed with injected synthetic timestamps/results in node_repl. Matrix: RPC/relayer × ages 300000/300001/400000ms × main/donor = 12 sequences. All 8 expired sequences changed unknown to OK after the first timeout; all 4 exactly-at-boundary sequences retained the intended first-failure tolerance. Second failure became rpc-down/relayer-down in all 12; all 12 preserved the input state. No timers or network probes occurred. This review did not run Vitest. Existing commands for an isolated implementation branch: `npm exec --workspace @ghostpay/ux-core -- vitest run src/netstate.test.ts src/netstate.stale.test.ts --coverage.enabled=false`, followed by the complete package checks required by the parent.

Impact is currently an **unshipped library defect**, not a demonstrated Pages UI failure: pinned `git grep` against apps found no @ghostpay/ux-core or @ghostpay/ux-privacy imports or calls to the reviewed APIs. It would give an incorrect healthy status if this reducer is consumed. No privacy or anonymity claim is made.

## Existing donor #777

Main netstate blob `18a29c06d6a33d4023759a5236bb07cfe85ffee2` lacks the reconnect fix. Exact donor `0e31e4a0489fa8ebf02ce0bc4751b3bcfce0fb3d`, runtime blob `992ffecb66c3b6bdfa40c0fbb709aad07cb78f4b`, clears clockSkewSec during browser-online reset. Main `netstate.ts:167` resets reachability to unknown while retaining old skew; summarize `:250` excludes only stale evidence, so reset evidence can still show CLOCK_SKEW even beyond its freshness window.

Independent synthetic comparison: ages 0/300000/300001ms × skew -600/-120/0/120/600s = 15 fixtures per source. Main produced 6 obsolete clock-skew results; donor produced 0; all 30 preserved input state. The donor therefore fixes this separate issue, but leaves stale retry resurrection unchanged. Parent already owns implementation and real Vitest verification of #777; avoid duplicate ownership. Current PR/claim census belongs the branch scout.

## Scope limits and nonfindings

ux-privacy contains only pure policy validation/description/conversion and heuristic scoring; it has no privacy-settings mode state machine. Reviewed dense/sparse record, threshold, numeric and display-bound validation source and existing tests without finding an additional concrete issue in the bounded review. This is not blanket validation or app wiring qualification. No files were changed there.

Observed unknown-RPC + healthy-relayer and mixed unknown/healthy RPC summaries can return OK. The global summary contract may intentionally allow partial health; this remains **unconfirmed**, is not a required repair and must not be silently added to the parent change. Excluded product/recovery/payment-uri/qr-exchange/settings/pay/scan/metadata-hardening/shielded/journal/release-gate work was not modified or promoted.

Branch-scout coordination evidence received after report: #777 remains open draft at exact head `0e31e4a0489fa8ebf02ce0bc4751b3bcfce0fb3d` in its 2026-12-01 metadata snapshot (updated Nov 28). Donor ACTIVE_WORK explicitly claims runtime plus reconnect regression; main has only the older stale-summary claim. Treat #777 as existing claimed work. No complete fresh 196-PR changed-file census is claimed.
