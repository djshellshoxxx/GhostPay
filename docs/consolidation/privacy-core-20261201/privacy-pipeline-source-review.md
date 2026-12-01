# Privacy pipeline offline source review — 2026-12-01

This is a bounded OFFLINE SOURCE REVIEW, not a completed native/managed Deep Scan, exhaustive audit, or independent professional audit. No checkout, index, branch, permission profile, application wiring, deployed service or source file was changed. Only this report was written outside the checkout.

## Source and scope

Requested baseline: origin/main 0934ea094cb1db90293b74d2d1e9d9324e09a883.
Checkout: qa/recovery-cross-engine-20261201 at 81dde55244d2b6341f0cf4c0ffb9d784e89b270d.
Exact package tree at both revisions: 55a47afdb8470d8afefcb6ae70b3758af09b3c96.
Both initial and final scoped git diff/status were empty; final tree comparison matched.
Scope: ONLY packages/privacy-pipeline, emphasizing planner/validator/executor contracts, mutable input, reconciliation consent, cancellation, decimal amounts, imported privacy choices and reference-only persistence. Root AGENTS, stop-work directive and security-invariant instructions were read. No recovery or invoice-exchange feature review.

The package is a testnet-only proof of concept using injected drivers. Its README expressly states no real driver was run. No finding below establishes a shipped web entry point or real-funds exploitation.

## Native Deep Scan: launch blocked; separate outcome

Setup preview succeeded with defaults: maxDiscoveryRuns 40; maxTimeHours 96; stopAfterConsecutiveErrors 3; stopAfterNoNew 4; subagents 3; workers 4.

Exact launch diagnostic:
> Codex Security Deep Scan discovery did not start or rejoin.
> Deep Scan cannot safely start a read-only worker: the parent must provide a managed filesystem permission profile.

No native scan ID, report, canonical manifest, completed pass or no-findings result exists. No retry, replacement scan, broader permission profile, cancel or completion call was attempted. This offline source review was separately authorized afterward.

## Four reproduced defects

### PP-1 — Direct reconciliation bypasses CP-5 outside resume
Candidate severity: medium. Confidence: high.
Locations: src/executor.ts:300, :379, :452, :583-591, :605-610, :621-627.

README EX-4 promises that reconciliation follows the verification layer and a direct read asks first. CP-5 exists only in resume. start enters the processing loop and directly reconciles a submitted step; advance does likewise; abort calls reconcileAll without consent. The immediate recovery path after a thrown submit also directly reconciles. A future real driver can consequently reveal addresses before direct-read consent, including during cancellation.

Synthetic repro: existing fake seller recv.stealth -> hygiene.sweep, layers.verification='direct', chain.autoConfirm=false; wrap reconcile to count calls.
- after start: reconciles=1, CP-5 count=0
- after advance: reconciles=2, CP-5 count=0
- after abort: reconciles=3, CP-5 count=0, then E_ABORT_IN_FLIGHT

Abort correctly refuses to mark a pending effect aborted; it nevertheless performs the unconsented read first.
Related preflight control: with tor-socks transports, start ran three self-tests. After every probe purpose was set to failing, advance increased reconciliation reads from one to two without another test. This demonstrates skipped preflight, not actual fallback by a real adapter.

Existing test executor.test.ts:519 tests CP-5 only through resume, after start has already read. Pending-abort tests assert E_ABORT_IN_FLIGHT but not prior consent.
Remedy: centralize guarded reconciliation and use it at EVERY reconcile call site; preserve in-flight state on refusal/failure, never resubmit without not-started, never silently switch transport. Test start/advance/resume/abort and thrown-submit recovery, with zero reads when consent is declined.

### PP-2 — Caller mutation across CP-1 changes executing/stored plan
Candidate severity: medium. Confidence: high; real chain-selection impact depends on adapter integration.
Locations: src/executor.ts:122-135, :543-558; immutable-plan/layer contract at src/machine.ts:210-214.

createRun retains caller-owned pipeline and quotes by reference. start borrows this run, derives nodes, checks planHash once, then awaits CP-1 without an owned immutable snapshot. Shared editor/config objects can change during the prompt, leaving nodes, stored pipeline and approved hash inconsistent.

Repro: create a valid Sepolia seller pipeline with its own chain object. The confirmer changes original pipeline.chain.chainId from 11155111 to 1 during CP-1 and returns {ok:true,planHash:c.planHash}.
Observed: completed status; two fake submits; stored chainId=1; original hash retained; sanitizeRun(savedBody) returned null. No mainnet call or real driver was used. The demonstrated effects are unapproved mutable state and an unrestorable persisted run, not proven on-chain mainnet execution.

Existing executor.test.ts:260-273 rejects a wrong hash/chain supplied before start but does not mutate across awaits.
Remedy: deep-copy/normalize and own the execution plan/quotes before any await; derive validation, nodes, consent and persistence from that immutable snapshot. Test mutation during probe, store and confirmation callbacks and after createRun returns.

### PP-3 — Decimal spelling bypasses exact-wrap equality
Candidate severity: medium. Confidence: high.
Locations: src/chainRules.ts:78 and :319-325.

C-15-eq blocks wrapping an amount equal to invoiceGross, but evalPred compares strings. Both inputs accept leading zeros.
Repro: payer src.wallet -> ct.wrap -> pay.submit; invoiceGross='100'.
- ct.wrap amount='100': ok=false, C-15-eq wrapEqualsInvoice
- amount='0100': ok=true, no blocking issue
- amount='000100': ok=true, no blocking issue

These spellings represent the same base-unit amount and preserve the exact amount correlation the rule intends to block.
Inspected normalization tests reject non-digits and excess length, not equivalent decimal spellings.
Remedy: canonical decimal input or equality of bounded validated integers, without Number conversion. Regressions should pad either operand and cover malformed input, zero and limits.

### PP-4 — Import sanitizer silently lowers unsupported privacy choices
Candidate severity: medium. Confidence: high; applies at standalone sanitizer -> new run boundary.
Locations: src/serialize.ts:91-110; defaults src/build.ts:18-25.

sanitizeLayers drops unsupported transport values and substitutes single/range for unsupported modes, with no downgrade metadata.
Repro raw payer src.wallet -> pay.submit:
transport.rpc='tor-socks-future'; rpcMode='quorum-v2'; scanMode='pir-v3'.
validate(raw) rejects all three choices.
sanitizePipeline(raw) yields transport={}, rpcMode='single', scanMode='range', verification='address-free', isolation='per-step'.
validate(sanitized) returns ok=true and warnings=[]; createRun succeeds.

Existing serialize.test.ts:223-242 and :265-266 explicitly expect fallback. This is a privacy-contract conflict: AGENTS requires qualified settings and no silent downgrades, and README says unsupported choices fail closed.
Counterevidence: sanitizeRun verifies planHash, so merely altering an existing stored run without updating its hash is rejected. This reproduction concerns standalone pipeline import followed by creation of a new run.
Remedy: reject supplied unknown security-relevant fields, or require an explicit revised selection and acknowledged downgrade. Separate any necessary migrations from executable import.

## Conditional persistence hardening, not a proven real secret exploit

finishOutputs (executor.ts:313-318) checks count/ref syntax then stores whole output objects; serializeRun copies outputs directly. A fake adapter adding privateKey='SYNTHETIC_PRIVATE_KEY_SENTINEL' and holding.seed='SYNTHETIC_SEED_SENTINEL' caused both sentinels to enter persisted run data. sanitizeRun later removed them. This demonstrates a reference-only allowlist gap if an adapter accidentally returns a richer object. No real secret origin, exfiltration or malicious-driver boundary was proven: adapters are app-supplied, storage sealing belongs to the app, and real adapters are absent here. Optional remedy: field-by-field copy/sanitize before persistence rather than only on load. Existing EX-2 test executor.test.ts:203-219 uses fakes without secret fields or real signing.

## Validation and limits

Node 26.13.1; installed TypeScript 5.9.3 transpileModule compiled 17 package source/test-utility modules into an in-memory CommonJS module cache. Existing installed noble dependency was used. No built dist files were used. FakeStore, FakeChain, FakeProbe, FakeConfirmer and FixedDelay supplied deterministic in-memory effects. No network calls, deployed tests or third-party service tests.

Assertions for direct-read counts, mutation, decimal controls, sanitizer controls and skipped advance self-tests completed successfully. A final deliberately invalid pipeline control then threw E_NOT_VALID; that last expected rejection was not caught in that harness call. An earlier attempt to load each module via git show timed out and reset the Node kernel; the successful harness used the scoped working-tree sources whose tree equality and clean diff were verified before and after. Two shell source-display attempts failed Windows node -e quoting. These are harness diagnostics, not native scan or product test outcomes.

Existing package Vitest tests were inspected, not executed. No coverage, lint, full build, browser, deployment, real-provider or real-driver pass is claimed. Review is bounded, not exhaustive. No fixes or feature activation were performed.

## Minimal reproduction fragments

Use existing executor.test.ts:61-115 rig helper with a reconcile counter wrapper. No test file was added during this review.

~~~ts
// PP-1
const r = rig('seller', [s('recv.stealth'), s('hygiene.sweep')], {
  layers: { verification: 'direct' }
});
r.chain.autoConfirm = false;
await r.ex.start(r.run, r.acks); // one reconcile, zero CP-5
await r.ex.advance(r.run.id);   // another reconcile, zero CP-5
await r.ex.abort(r.run.id);     // another reconcile, then E_ABORT_IN_FLIGHT

// PP-2: use a dedicated chain object; configure confirmer before executor.
const confirmer = { confirm: async (c) => {
  if (c.kind === 'CP-1') pipeline.chain.chainId = 1;
  return { ok: true, planHash: c.planHash };
}};
const run = createRun(pipeline, fullCtx());
const ex = createExecutor(makePorts({ ...ports, confirmer }));
const completed = await ex.start(run, acks);
// completed; old hash retained; chainId=1; sanitizeRun(savedBody)===null

// PP-3
const p = pipe('payer', [s('src.wallet'), s('ct.wrap', { amount:'0100' }),
  s('pay.submit')], { invoiceGross:'100' });
validate(p, fullCtx()).ok; // true; '100' instead blocks C-15-eq

// PP-4: raw values deliberately violate TS enums as untrusted import.
const raw = pipe('payer', [s('src.wallet'), s('pay.submit')]);
raw.layers = { ...raw.layers, transport:{rpc:'tor-socks-future'},
  rpcMode:'quorum-v2', scanMode:'pir-v3' };
validate(raw, fullCtx()).ok; // false
const lowered = sanitizePipeline(raw);
validate(lowered, fullCtx()); // ok:true; warnings:[]
createRun(lowered, fullCtx()); // direct/single/range
~~~

## Captured synthetic results

~~~json
{
  "directRead": {
    "afterStart": {
      "reconciles": 1,
      "CP5": 0
    },
    "afterAdvance": {
      "reconciles": 2,
      "CP5": 0
    },
    "afterAbort": {
      "reconciles": 3,
      "CP5": 0,
      "error": "E_ABORT_IN_FLIGHT"
    }
  },
  "mutation": {
    "sharedPipeline": true,
    "status": "completed",
    "submits": 2,
    "chainId": 1,
    "oldHashRetained": true,
    "restorable": false
  },
  "amount": [
    {
      "amount": "100",
      "gross": "100",
      "ok": false,
      "blocking": [
        {
          "ruleId": "C-15-eq",
          "key": "privacy.err.chain.wrapEqualsInvoice"
        }
      ]
    },
    {
      "amount": "0100",
      "gross": "100",
      "ok": true,
      "blocking": []
    },
    {
      "amount": "000100",
      "gross": "100",
      "ok": true,
      "blocking": []
    },
    {
      "amount": "0",
      "gross": "100",
      "ok": true,
      "blocking": []
    },
    {
      "amount": "00",
      "gross": "0",
      "ok": true,
      "blocking": []
    }
  ],
  "sanitizer": {
    "beforeOk": false,
    "afterLayers": {
      "transport": {},
      "rpcMode": "single",
      "scanMode": "range",
      "verification": "address-free",
      "isolation": "per-step"
    },
    "afterOk": true,
    "warnings": 0
  },
  "selfTestAdvance": {
    "testsBefore": 3,
    "testsAfter": 3,
    "readsBefore": 1,
    "readsAfter": 2
  },
  "outputPersistence": {
    "privateKey": true,
    "seed": true
  }
}
~~~
