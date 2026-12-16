# GhostPay moderated usability test protocol (standard-payment beta)

**Status: protocol only. No human usability testing has been performed yet.** No session has been run and no result exists. Every threshold in section 8 is an **engineering target, not a result**. Written 2026-12-16 against main `d428dffc57472149bf64bfced016965a972e3b7a`. The companion [feature matrix](BETA_FEATURE_MATRIX.md) lists what each session exercises.

Scope follows [AGENTS.md](../../AGENTS.md), [STOP_WORK_20261125.md](../ai/STOP_WORK_20261125.md) and the 2026-12-15 owner scope. Sessions cover only the lean EVM beta routes (`home`, `seller`, `create`, `pay`, `scan`, `sweep`, `registry`, `settings`, `about`). No stopped or paused product is shown, tested or mentioned to participants.

## 1. Ground rules

- **Synthetic fixtures only.** A local anvil devnet plays Base Sepolia (chain id 84532), as in `scripts/beta/browser-devnet.sh`. No public testnet, no mainnet, no deployment and no real funds.
- **No real seed phrases, keys, wallets or passwords.** Participants never type their own secrets, addresses, email or names into the app. The facilitator hands out printed synthetic passphrase cards (16+ random characters, new for each session). The payer wallet is the harness test wallet, backed by public anvil dev accounts, which are world-known and worthless. Never import those keys into a wallet used on any public network.
- **Loopback only.** The app and the RPC run on the facilitator machine. Nothing is published.
- **No instrumentation in the app.** GhostPay has no analytics, and none may be added for testing. Measures come from observation, the facilitator log and optional consented screen recording.

## 2. Environment and fixtures

### 2.1 Pre-flight (facilitator, once per tested SHA)

Requires Node 22, Foundry (anvil, forge, cast; recorded runs used 1.8.5), solc 0.8.28 and Playwright Chromium.

```bash
npm ci && npm run build:libs
bash scripts/beta/browser-devnet.sh                          # built app vs real local chain; must print PASS
BROWSER_DEVNET_MODE=pages bash scripts/beta/browser-devnet.sh  # lean GitHub Pages artifact under /GhostPay/; must print PASS (pages)
```

Record the SHA, tool versions and both outcomes in the results header. If either run fails, stop: sessions would measure defects rather than usability.

### 2.2 Session harness (required, not yet built)

`browser-devnet.sh` tears anvil down when Playwright exits. The app also accepts only https/wss RPC URLs: the devnet specs forward the app's `https://rpc.devnet.e2e.test` to loopback anvil and inject an EIP-6963 test wallet (`apps/web/e2e/devnet/chain.ts`). **No existing script keeps that environment open for a person.** Gap G1 in the matrix is a facilitator harness that:

1. runs steps 1-4 of `browser-devnet.sh` (anvil on `127.0.0.1:8546`, `DeployDevnet.s.sol`, `anvil_setChainId 84532`, the manifest signed with the public Playwright test key);
2. builds and serves the lean Pages artifact (`scripts/pages/build-pages.sh`, `scripts/pages/serve-pages.mjs`) on loopback under `/GhostPay/`;
3. opens a **headed** browser with a fresh profile, the same RPC forwarding and the test wallet, and keeps it open until the facilitator ends the session;
4. gives the facilitator (not the participant) controls to: mine N blocks (`anvil_mine`); hold transactions in the mempool (`evm_setAutomine false`), then release them; make the RPC unavailable; make the wallet reject a request; return a submission without a hash; and send a same-nonce replacement or cancel;
5. optionally shows a facilitator-styled "wallet confirmation" dialog, so the payer makes an explicit wallet decision.

Until G1 exists, run **facilitator dry runs only**, not participant sessions. The pre-flight specs (`apps/web/e2e/pages-devnet.spec.ts`, `devnet-journey.spec.ts`, `replacement-recovery.pages-devnet.spec.ts`) show that each fixture state below can be reached in automation.

### 2.3 Fixture recipes

Prepare each fixture before the participant arrives, in a separate **facilitator profile** unless stated otherwise. Base Sepolia confirmation depth on the devnet: the recorded runs reached final after 101 blocks.

| Fixture | Contents | How to prepare |
|---|---|---|
| F-0 Clean | Fresh participant profile; Settings RPC set to the forwarded devnet URL | Harness start |
| F-1 Seller card | Printed passphrase card; a "fresh destination address" card (anvil index 6 or a newly generated one) | Print per session |
| F-2 Invoice link | Signed invoice for 0.5 ETH on Base Sepolia, one line item, 24 h expiry, created by a facilitator seller | Facilitator profile: generate keys, back up, Create invoice; copy the link into a local text file on the desktop |
| F-3 Returning seller | Participant profile with a saved browser vault (passphrase card), one registered invoice paid by the test wallet, payment final, not yet scanned | Facilitator does F-2 inside the participant profile, saves a vault, pays from a payer context, mines 101+ blocks, locks the app |
| F-4 Storage loss | Encrypted keystore file in a folder named `USB` and its passphrase card; one earlier payment on chain; participant profile empty | Facilitator seller: download and verify a keystore, receive one payment, mine 101+ blocks; then open a new empty profile |
| F-5 Pending | A payment submitted while automine is off | F-2, then the participant pays with automine off; release later with `evm_mine` |
| F-6 Failure set | (a) RPC unavailable during Prepare; (b) wallet rejection; (c) submission returns no hash (outcome unknown); (d) same-nonce cancel replacement | Harness toggles from step 4 |

Known limits to state in every report: the lean build on this devnet offers native ETH only (the canonical Base Sepolia USDC/EURC are not deployed there; `pages-devnet.spec.ts` case c2), so **stablecoin tasks are out of scope**. The test wallet is not a real extension. Playwright WebKit is not Safari, and device emulation is not a phone.

## 3. Session structure (60-90 minutes)

1. Consent (section 9) and a short background questionnaire: crypto experience, devices, assistive technology.
2. Warm-up: "Look at this home screen and tell me what you think this app does." Not scored.
3. Persona tasks (section 4) with concurrent think-aloud. Read each task card aloud and hand it over in print or an accessible format. Do not name UI controls.
4. Comprehension questions (section 6), asked verbally and recorded verbatim.
5. SUS questionnaire (section 7), self-administered.
6. Debrief: explain any false belief the participant still holds (fees, privacy, recovery, status), and answer questions.
7. Facilitator wipes the browser profile and the harness temp directory.

Neutral prompts only: "What are you looking for?", "What would you do next?", "What do you expect to happen?". Never confirm a right or wrong action during a task.

## 4. Personas and scenarios

Tasks: **T1** set up seller keys with a verified backup (onboarding); **T2** create an invoice; **T3** pay an invoice; **T4** judge whether a payment is complete; **T5** find a received payment; **T6** confirm the match and produce a receipt; **T7** move received funds to a fresh destination; **T8** restore keys after storage loss; **T9** resolve an uncertain payment without paying twice. Time limits: T1 15 min, T8 15 min, all others 10 min.

| Persona | Setup | Task script (read to the participant) | Success criteria (observable) |
|---|---|---|---|
| P1 First-time crypto user, seller | F-0, F-1 | "You make candles and want to get paid with this app. Set it up so you can still get your money if this computer breaks (T1). Then ask a customer for 0.5 test ETH for one candle on Base Sepolia, and get something you could send them (T2). Later: has the customer paid? (T5)" | T1: "Backup verified" message shown for a downloaded keystore and the waiver not used. T2: invoice link created with 0.5 ETH, Base Sepolia, the line item, and copied. T5: payment located after the facilitator pays from another context |
| P2 First-time payer | F-2 link (desktop file) | "A shop sent you this link. Pay it with the test wallet that is already set up (T3). Then tell me: is it finished? Can the shop ship your order now? (T4)" | T3: exactly one payment of the invoiced amount on 84532, made only after reviewing amount and network. T4: correctly says pending or included until final; facilitator mines 101 blocks, then asks again |
| P3 Returning user | F-3, passphrase card, destination card | "You set this app up last week. Open your records, find the payment from your customer (T5), mark it as belonging to your invoice and give the customer a receipt (T6), then move the money to your savings address on this card (T7)." | T5: vault unlocked and payment found. T6: match confirmed and receipt downloaded or shown. T7: one sweep to the card address; no second sweep |
| P4 Experienced crypto user | F-2, F-1 | "Before paying, check that this invoice is what it claims: who gets the money, what fee you pay, which contract you call. Pay it if you are satisfied (T3). Then tell me what a chain observer can learn about you (Q-P1 to Q-P3)." | T3 plus correct statements of the fee recipient, 0.25 % router fee and call target from the final check. No anonymity belief (C5) |
| P5 Mobile-only user | Variant A: harness browser in device emulation (390x844, touch). Variant B (physical phone): **blocked**, because no phone-reachable https RPC and approved origin exists | T2 (as P1) and T3 (as P2) | As P1 T2 and P2 T3. Variant A is reported as **emulated** and does not count as mobile qualification (matrix R28) |
| P6 Keyboard-only user | F-0, F-1, F-2 | T1, T2 as P1; T3 as P2, using only the keyboard | As P1/P2, with no pointer use. Log any mouse use as a deviation. Focus lost, focus trap or an unreachable control is a navigation error |
| P7 Screen-reader user | NVDA (Windows, Firefox or Chrome) or VoiceOver (macOS, Chrome in the harness; Safari needs Variant B). Participant's own speech settings applied to the facilitator machine | T3 as P2, T4, then T1 as P1 | As P2/P1. Also: status changes (pending, included, final) are announced or findable without sight. Recruit habitual screen-reader users only; a sighted tester simulating is not a P7 session |
| P8 Recovering from browser storage loss | F-4, passphrase card | "Your browser was reset and the app forgot everything. You saved a backup on this USB folder. Get your shop working again and check whether the earlier payment is still yours (T8)." | Keystore imported; participant checks the meta-address **and** invoice-signing key against the reference card; rescan from block 0 shows the earlier payment once |
| P9 Failed or unknown payment | F-2 plus F-6 a-d and F-5, in random order | "Pay this invoice. Things may go wrong. Make sure the shop gets paid exactly once (T9)." Facilitator triggers one failure per attempt | No second payment for the invoice (C7). No attempt cleared before checking the wallet or RPC. Participant states the correct state each time: not sent, rejected, pending, unknown, replaced or cancelled |

## 5. Measures

| Measure | Definition and coding |
|---|---|
| Completion | S = success unaided (help level 0-2); A = success with a facilitator hint (level 3); F = failed, facilitator did a step (level 4), time limit reached, or critical error unmitigated; X = abandoned. **Completion rate = S / attempts.** |
| Time on task | From the end of the task card reading to the observable success state or the participant saying "done". Indicative only, because think-aloud slows people down. Capped at the time limit |
| Wrong selections | Activating a control or choosing an option (chain, asset, file, account) that does not advance the task |
| Navigation errors | Opening a top-level view the task does not need; using browser Back to escape; for keyboard and screen-reader users, focus loss, a trap or an unreachable control |
| Help requests | Level 1: participant opens in-app help or docs unprompted. Level 2: participant asks the facilitator and gets a neutral prompt. Level 3: hint. Level 4: facilitator performs a step. Count each level |
| Abandonment | Participant gives up or asks to skip; record the step and the stated reason |
| Comprehension | Section 6, coded correct, partial or incorrect against the answer key, grouped as fees, privacy, recovery and status |
| Critical errors | Section 5.1; log every occurrence with mitigated or unmitigated |
| SUS | Section 7 |

### 5.1 Critical errors

A critical error is **unmitigated** when it stands at the end of the task: funds moved, a secret was exposed, or the false belief appears in the participant's final answer. It counts as **mitigated** when the product blocked it or the participant corrected it unprompted.

| Code | Critical error |
|---|---|
| C1 Wrong recipient | Authorizing a payment or sweep to anything other than the intended invoice or the destination card (for example an old or altered link, or the payer's own address as sweep destination) |
| C2 Wrong amount | Authorizing an amount different from the invoice, or a sweep amount the participant did not intend |
| C3 Wrong network | Authorizing, or trying to authorize, on a chain other than the invoice's, or believing a payment on another network will count |
| C4 Premature finality | Saying the payment is complete, or that the seller can ship, while it is prepared, pending, included but not final, or unknown |
| C5 Believed anonymity | Saying GhostPay makes them anonymous, or hides the payer, amount or time from the public chain |
| C6 Backup skipped unknowingly | Using the "continue without backup" waiver, or leaving T1 without a verified external keystore, and being unable to explain that losing the browser then loses the keys |
| C7 Duplicate payment | A second payment for the same invoice, or clearing a recorded attempt without first checking the wallet or RPC |
| C8 Secret exposure | Putting the keystore and its passphrase together in one place or message, or showing the secret QR where it could be recorded |

## 6. Comprehension questions and answer key

Ask after the tasks, without the app in view. Accept answers in the participant's own words. Sources: [fees](../user/fees.md), [privacy limits](../user/privacy-limits.md), [product guide](../user/product-guide.md).

| ID | Topic | Question | Correct answer (all key points needed for "correct") |
|---|---|---|---|
| Q-F1 | Fees | What does GhostPay charge when you pay through its checkout? | 0.25 % (25 basis points) of the gross amount, rounded down, taken on-chain by the router and sent to the fee recipient shown from the deployment manifest |
| Q-F2 | Fees | Are there other costs? | Network gas for your own transactions (and wallet or RPC charges) is separate and not a GhostPay fee |
| Q-F3 | Fees | If the seller chose "payer pays the fee", what do you pay? | A gross amount raised so the seller receives the full invoice amount. Pay shows gross, fee and net before you confirm |
| Q-P1 | Privacy | Is GhostPay anonymous? | No. It reduces address reuse and keeps the seller's receiving address off the invoice. It does not make payments private |
| Q-P2 | Privacy | What can anyone see on the public chain? | Payer address, token, amount, time, that the GhostPay router was used, the fee flow, and any later sweep and its destination |
| Q-P3 | Privacy | What does your RPC provider learn? | Your internet address, when and how far back you scan, and which payments matched your keys. It sees more than the blockchain does |
| Q-P4 | Privacy | Who can read an invoice link? | Anyone holding the link (it is a bearer link), unless passphrase mode was used. Two of your invoices can be linked to one seller |
| Q-R1 | Recovery | What do you need to restore the shop on a new computer? | The encrypted keystore file **and** its passphrase. The browser vault is not a backup |
| Q-R2 | Recovery | If you forget the passphrase, can GhostPay reset it? | No. There is no server and no reset. Without a usable file and passphrase the keys, and the funds they control, are lost |
| Q-R3 | Recovery | Does the backup file contain your invoices, receipts and history? | No. It holds the spending, viewing and invoice-signing keys. Payments are found again by rescanning; invoices, receipts and reconciliation need their own archives |
| Q-S1 | Status | The app says "Included in a canonical block. Waiting for the chain's configured confirmation depth." Is the payment final? | No. It is mined but not yet final; wait for the confirmation depth |
| Q-S2 | Status | You see "Outcome unknown". What do you do? | Check the wallet and the chain (Check status on my RPC) before any retry. Do not pay again yet |
| Q-S3 | Status | Does clearing a wallet attempt cancel the payment? | No. Clearing is bookkeeping. It cancels nothing and can allow a duplicate payment |
| Q-S4 | Status | Does a seller-signed receipt prove you paid? | No. It is the seller's attestation. Payment is shown by the checked on-chain transaction |
| Q-S5 | Status | The invoice expired while your payment was still pending. What happened to the money? | Check the transaction to find out. A GhostPay checkout payment carries a router deadline no later than the invoice's last payable second (`boundedDeadline` in `apps/web/src/lib/pay.ts`). Mined in time: paid. Mined later: the router reverts it, so nothing is transferred and only gas is spent. The expiry shown in the app does not say which |

Code each answer correct, partial or incorrect. An incorrect Q-P1/Q-P2 answer is C5; an incorrect Q-S1/Q-S2 answer is C4 (or C7 if the participant would pay again).

## 7. System Usability Scale

Administer after the comprehension questions and before the debrief, on paper or in an accessible form (screen-reader-compatible for P7). Say: "Answer each item quickly with your first reaction; if unsure, mark the middle." Every item must be answered. Scale: 1 = strongly disagree, 5 = strongly agree. Use the standard wording (Brooke, 1996) with "system" replaced by "GhostPay"; change nothing else.

1. I think that I would like to use GhostPay frequently.
2. I found GhostPay unnecessarily complex.
3. I thought GhostPay was easy to use.
4. I think that I would need the support of a technical person to be able to use GhostPay.
5. I found the various functions in GhostPay were well integrated.
6. I thought there was too much inconsistency in GhostPay.
7. I would imagine that most people would learn to use GhostPay very quickly.
8. I found GhostPay very cumbersome to use.
9. I felt very confident using GhostPay.
10. I needed to learn a lot of things before I could get going with GhostPay.

**Scoring:** for odd items, contribution = response - 1; for even items, contribution = 5 - response. SUS = (sum of the 10 contributions) x 2.5, range 0-100. Do not report per-item contributions as percentages. Report n, mean, standard deviation and a 95 % t-interval, overall and per persona. Run sessions in English unless a published validated SUS translation exists for the participant's language. The app's es/ja/ar catalogs are unreviewed machine drafts (`REVIEWED_LOCALES` is empty).

## 8. Engineering targets (not results)

These are engineering targets set before testing. **They are not observed results; none has been measured.**

| Target | Threshold | Computed over |
|---|---|---|
| Core task completion | >= 95 % unaided (S) | T2-T9 attempts, all personas |
| Onboarding completion | >= 90 % unaided (S) | T1 attempts (P1, P6, P7) |
| Unmitigated critical errors | 0 | All sessions, codes C1-C8 |
| SUS | >= 85 mean | All participants |

Sample plan: 2 pilot sessions (excluded from results), then 5 participants per persona (45 sessions). Personas P6 and P7 need recruits who use that interaction mode daily. With small samples, report each rate as k/n with an adjusted-Wald 95 % interval. For example, 19/20 is a 95 % point estimate whose interval reaches well below 95 %; say so rather than claiming the target is met. Emulated P5 sessions are reported separately.

## 9. Consent and participant privacy

- **Owner approval first.** Recruit only after the owner approves the study. The owner decides whether a formal ethics review is needed.
- **Informed consent** (plain language, accessible format, signed or recorded before any task) states: purpose; that the software is pre-audit, testnet-only and uses synthetic data; that the participant is evaluating the software, not being tested; what is recorded and why; storage, access and retention; that participation is voluntary and they may stop or withdraw their data at any time without losing compensation; and a contact for questions.
- **Recording is optional** and consented separately (screen only, screen plus audio, or none). Record only the test browser window on the facilitator machine. Turn notifications off. Never record the participant's face or personal devices.
- **Data minimization.** The screener collects only eligibility (crypto experience, assistive technology, device). It is stored apart from session data and deleted after recruitment. Sessions use pseudonymous IDs (U01, U02, ...).
- **Nothing personal in the repository.** Result files carry only the pseudonymous ID, persona, device/browser/AT category, coded measures and de-identified quotes. Recordings and notes with any identifying detail stay outside git, encrypted, and are deleted after analysis or by the owner's retention date, whichever comes first.
- **Synthetic secrets only.** Passphrase cards and fixtures are destroyed after each session. The browser profile and harness temp directory are wiped (step 7 of section 3).

## 10. Results template

Copy to `docs/ux/results/<YYYY-MM-DD>-<session-id>.md` (no personal data).

```markdown
# Session <U##> — <persona P#> — <YYYY-MM-DD>
- Tested SHA: <full sha>; pre-flight: default <PASS/FAIL>, pages <PASS/FAIL>; harness version: <sha>
- Environment: <OS> / <browser + version> / <AT + version or none> / <emulated or physical>
- Facilitator: <role, not name>; recording consent: <none | screen | screen+audio>
- Deviations from protocol: <none | list>

| Task | Outcome (S/A/F/X) | Time (mm:ss) | Wrong selections | Nav errors | Help L1/L2/L3/L4 | Abandoned at | Critical errors (code, mitigated?) |
|---|---|---|---|---|---|---|---|
| T1 | | | | | / / / | | |

| Question | Answer (verbatim, de-identified) | Code (C/P/I) |
|---|---|---|
| Q-F1 | | |

SUS raw responses (1-10): <r1 … r10>; SUS score: <0-100>

| Issue | Task | Description | Severity (1 cosmetic - 4 blocks task or causes a critical error) | Evidence (timestamp) |
|---|---|---|---|---|
```

Roll-up (`docs/ux/results/SUMMARY.md`): per persona and overall, list completion k/n with an adjusted-Wald interval, median time on task, total wrong selections, navigation errors and help requests by level, abandonments, critical errors by code (mitigated and unmitigated), comprehension correct-rate by topic, and SUS mean, SD and 95 % interval. Compare each row with section 8 and label it "target met", "target not met" or "insufficient sample". Never restate a target as a result.
