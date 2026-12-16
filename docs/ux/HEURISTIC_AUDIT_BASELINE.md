# GhostPay web app: heuristic usability audit (baseline, before redesign)

Status: baseline record, written 2026-12-16 on branch `nodata/admiring-gates-20nxnd`. Docs only: no code was changed.
Scope: the lean beta build (`CORE_ORDER` in `apps/web/src/AppShell.tsx:78`: home, seller, create, pay, scan, sweep,
registry, settings, about). Stopped products listed in `docs/ai/STOP_WORK_20261125.md` are out of scope, and nothing
here recommends turning them on. Companion document: [JOURNEYS_AND_IA.md](./JOURNEYS_AND_IA.md).

GhostPay is experimental, unaudited, testnet-only software. This audit is about usability, not security.

## 1. Method

- **Who did it.** An AI agent, working only from the source code and screenshots. No human participants took part, so
  this is an expert-style review, not user research. Every finding is a hypothesis to test with real sellers and payers.
- **Heuristics.** Nielsen's 10 usability heuristics, coded H1 to H10:
  H1 visibility of system status, H2 match with the real world (language), H3 user control and freedom,
  H4 consistency and standards, H5 error prevention, H6 recognition rather than recall, H7 flexibility and efficiency,
  H8 aesthetic and minimalist design, H9 help users recognize and recover from errors, H10 help and documentation.
- **Cognitive walkthrough.** Three first-time tasks were walked step by step against the source: a seller who sets up keys
  and gets paid, a payer who opens an invoice link, and a seller who restores after losing browser storage. At each
  step the questions were: will the user know what to do, see the control, connect it to their goal, and understand
  the feedback?
- **Severity.** Nielsen 0 to 4: 0 not a problem, 1 cosmetic, 2 minor, 3 major (fix with high priority),
  4 catastrophe (fix before release). No finding was rated 4: every blocker has some message or workaround, but
  several 3s can lead to lost time or, for backups, lost funds.
- **Evidence.**
  - Source: views in `apps/web/src/views/*.tsx`, components in `apps/web/src/components/`, English strings in
    `apps/web/locales/en.json` (cited by message key), helpers in `apps/web/src/lib/`.
  - Screenshots: lean build, Chromium, dark and light themes. Full-page Home at 320 to 1920 px; viewport shots of the other
    routes at 320, 390 and 1440 px. They are cited by file name, for example `dark-320-home.png`. They were
    stored in a session scratchpad and are not committed.
  - Metrics (`metrics-dark.json`, `metrics-light.json`): header height `headerH`, main-heading top `h2Top`, page
    height `docH`, and small inputs.
- **Limits.**
  - The screenshots show the empty state: no keys, no invoice, no wallet. States after key creation, during payment and
    after a scan were judged from source only.
  - No real wallet, RPC or chain was used.
  - The captured build loaded a deployment manifest for Base Sepolia only, with placeholder addresses. Findings that
    depend on that are marked "captured build".

## 2. Screen inventory

"Visible decisions" counts the interactive controls in the main content area. It leaves out the 9 nav buttons, the
Privacy mode switch and the footer links, which appear on every screen. Counts are approximate: they come from the
screenshots (empty state) and from source (other states).

| Route (view id / nav label) | Purpose | Primary action | Visible decisions | Issues |
| --- | --- | --- | --- | --- |
| `home` / Home | Choose a task; fee, privacy limits and release-hash disclosure | Seller keys, Pay an invoice, Sweep funds (3 equal buttons) | 4 (3 cards + 1 link) | HA-07, HA-08, HA-01 |
| `seller` / Seller keys | Create, import, back up, verify, save and wipe keys; share the meta-address; pairing | Generate new keys; then Download encrypted keystore and Verify backup | about 12 with no keys; 25+ with keys (43 interactive elements in `SellerKeys.tsx`, plus child components) | HA-09 to HA-14, HA-05, HA-30 |
| `create` / Create invoice | Build a signed invoice link, QR and file | Create invoice link | 1 with no keys; 2 while the backup gate is shown; about 22 when ready | HA-15, HA-16, HA-17 |
| `pay` / Pay | Read an invoice, review it, connect a wallet and pay | Read invoice, then Continue, Connect, Prepare payment, Send | 3 at input; 10+ at review and wallet steps | HA-18 to HA-22, HA-05 |
| `scan` / Scan and receive | Search the chain for payments to these keys; reconciliation; tags | Start scan | 1 with no keys; about 9 with keys, plus the ledger and tag controls | HA-23 to HA-26 |
| `sweep` / Sweep | Move one found payment to the seller's own wallet | Sign and broadcast directly, or Sign and submit to relayer | 1 with no payment selected; about 8 with one | HA-27, HA-28, HA-08 |
| `registry` / Public registry | Optional: publish or look up a meta-address in ERC-6538 | Publish (optional) | about 10 (source) | HA-32 |
| `settings` / Settings | Language, RPC URLs for 7 chains, relayer, delays, safety limits, scan privacy, settings export | None (many independent saves) | 50+ (37 elements in source; per-chain fields repeat) | HA-29, HA-23, HA-31 |
| `about` / About and privacy | Privacy limits, observer table, fees, how to verify a release | None (reading) | 0 | none (also the right home for detail moved off Home, see HA-07) |

## 3. Findings

| ID | Screen | Heuristic | Sev | Evidence | Recommendation |
| --- | --- | --- | --- | --- | --- |
| HA-01 | Shell (all) | H8, H7 | 3 | The header is 512 px tall at 320 px wide and 416 px at 375/390 px (metrics). On Home the main heading starts at 552 px (`dark-320-home.png`). The 9 nav buttons wrap into 5 rows at 320 px (`light-320-create-invoice.png`). The Privacy mode hint paragraph is always shown (`PrivacyControls.tsx:37`). On short pages (Pay, Scan, Sweep in the empty state) the heading still sits at 318 to 344 px after the focus scroll. | Below 768 px, use a compact nav: one scrollable row or a menu button. Move the Privacy mode hint into help text. Keep the order, the labels and the `data-view` attributes. |
| HA-02 | Shell | H1, H2 | 2 | The tagline is "Stealth-address payments. Everything runs in your browser. Unaudited software." (`app.shell.tagline`). It never says testnet. The noscript text does: "Experimental, unaudited testnet software." (`apps/web/index.html:26`). | Add a short "Testnet only" label to the header or tagline. |
| HA-03 | Shell, with keys loaded | H8 | 2 | Once keys are loaded, every view adds Lock now plus a two-sentence hint (`app.lock.nowHint`), and usually one backup warning banner (`AppShell.tsx:476-497`). On phones all of this stacks above the content. | Make it one compact status row, for example "Keys loaded. Backup not verified. [Verify]", next to Lock now. Move the long hint into help. Keep the banner itself: it is how users see backup status. |
| HA-04 | All | H2 | 3 | The labels use expert terms with no plain-language gloss: "Seller keys", "stealth meta-address", "one-time (stealth) address", "Scan and receive", "Sweep", "keystore", "vault", "Master stealth key backup", "announcement", "view tag", "deployment manifest", "relayer", "RPC", "basis points", "wei", "checkpoint". See section 5. | Add plain subtitles and card titles first; rename labels later (see the constraint in section 5). |
| HA-05 | Seller keys, Pay, Scan, footer | H4, H6 | 3 | `summary { display: flex }` (`apps/web/src/styles/app.css:235`) removes the browser's disclosure triangle, so collapsible sections look like plain headings. Affected: "Import existing keys (hex)" and "Import an encrypted keystore" (`SellerKeys.tsx:567,578`), "Scan an invoice QR or open a request file" (`Pay.tsx:1285`), and the Scan disclosure (`Scan.tsx:464`). Screenshots: `dark-1440-seller-keys.png`, `light-320-pay.png`. The restore path is hidden inside one of them. | Show an open/closed chevron on every `summary`, and add a hover and focus style that looks clickable. |
| HA-06 | Shell, help | H10 | 2 | Help is reachable only from footer links that open a new tab (`AppShell.tsx`, footer). `help.html` has a "Start here (plain language)" section, but no first-run screen links to it. The context-help buttons appear as bare "?" circles (`dark-1440-seller-keys.png`, `dark-1440-settings.png`). | Link "Start here" from Home and from each empty state. Give the help buttons a visible word such as "Help". |
| HA-07 | Home | H8 | 2 | Below the cards, Home lists all 7 chains with full fee text, and 6 of them say "payments disabled on this chain" (captured build, `dark-1440-home.png`). Next come a SHA-256 release hash and 4 privacy bullets. The page is 4497 px tall at 320 px, for 3 task buttons. | Reduce fees to one line, for example "0.25 % through checkout. Available on: Base Sepolia". Move the per-chain detail and the release check to About, which already renders `ChainFeeList` (`About.tsx:27`). Keep the short privacy limits. |
| HA-08 | Home, Sweep | H2, H7 | 2 | The "Seller" card's button is "Seller keys", which names a place, not an action. "Sweep funds" opens Sweep, which with nothing selected only says "Choose a payment to sweep from Scan and receive." (`Sweep.tsx:163-165`): a dead end for a first visit. No card covers finding payments or restoring keys. | Use the four-task Home described in JOURNEYS_AND_IA.md section 7. Send "Move received funds" through Find payments when nothing is selected. |
| HA-09 | Seller keys, after Generate | H5, H3 | 3 | After key generation, the first thing below the heading is "Your meta-address (public)". In that same section is the waiver field "To continue without a backup, type: continue without backup" with its button (`SellerKeys.tsx:603-610`, gate at `SellerKeys.tsx:40-45`). The "Back up (encrypted)" form only comes later (`SellerKeys.tsx:616`). So users see how to skip the backup before they see how to make one. | Put the backup steps first. Put the waiver after them, collapsed. Keep the typed waiver: it is a deliberate safety step. |
| HA-10 | Seller keys | H6, H8 | 3 | Five backup-like features share one long page: download keystore (`616-638`), verify backup (`640-663`), "Master stealth key backup (encrypted)" (`665`), "Optional encrypted browser vault" (`667-689`), and "Open a stealth key export" (`708`). Pairing is in the middle too (`609`). Nothing says which two steps are required. | Add a "Backup checklist" with two required steps and visible status: Not saved, then Downloaded (not verified), then Verified. Group the other features under "More backup and recovery options". |
| HA-11 | Seller keys | H1 | 2 | Success and error messages for generate, import, export and vault actions appear at the top of the section (`SellerKeys.tsx:512`, set by `done`/`fail` at `219-225`). The forms sit far below: the page is 3808 px tall at 320 px. So "The two passphrases differ." (`sellerKeys.passphrasesDiffer`) shows up off-screen. The Verify panel does this right, with its own inline status (`643-647`). | Show each message next to the form that caused it, and keep the live-region announcement. |
| HA-12 | Seller keys, no keys | H8 | 2 | Before any keys exist, the page shows the public-config pairing panel with camera, paste, image and file inputs (`SellerKeys.tsx:598`). The "Or paste QR text" box is squeezed between buttons (`dark-1440-seller-keys.png`). Above everything is a 5-sentence notice (`sellerKeys.memory.body`). | Collapse pairing under "Use these keys on another device". Cut the notice to one sentence plus a help link. |
| HA-13 | Seller keys | H2 | 1 | The signing-key hint starts mid-sentence: "“signature matches key …”. They can pin this key; an unpinned key identifies nobody." (`sellerKeys.payersSee`). | Rewrite it as a full sentence that says what payers see and why pinning matters. |
| HA-14 | Shell banner after vault unlock | H2 | 1 | Keys unlocked from the browser vault get `external: 'none'` (`session.ts:298-308`, vault origin). So the banner says "These seller keys have no backup" (`app.backup.title`) right after the user unlocked a saved copy. This is correct, because a vault is not an external backup (`session.ts:73`), but it reads as a contradiction. | Change the wording to "No backup outside this browser yet". |
| HA-15 | Create invoice | H5 | 3 | The chain field defaults to `services.chains[0]` (`CreateInvoice.tsx:73`), which is Ethereum Sepolia (`packages/chain-adapters/src/config/chains.ts:41`). In the captured build that chain had no manifest, and only a warning says "You can still create the invoice, but nobody can pay it from this app yet." (`create.noManifest`, `CreateInvoice.tsx:276`). | Default to the first chain with a loaded manifest. Label the other chains "(payments not available)" in the select. Ask for explicit confirmation before creating an invoice nobody can pay. |
| HA-16 | Create invoice | H8, H2 | 2 | The lean build supports only fixed token amounts: the Pricing select has one option, and the alternative is refused with `create.error.unsupported`. Yet the form still shows "Price quote valid for (minutes)" and "Maximum slippage (basis points)" (`CreateInvoice.tsx:354-355`), and both are still validated (`lib/invoiceCreate.ts:145`). Line items, currency and tax are optional for fixed amounts (`invoiceCreate.ts:132-137`), but nothing marks them optional. A second, fiat-style total then reaches the payer as "not converted or checked" (`pay.fiatNotChecked`). | In fixed-amount mode, show Network, Token, Amount and an optional description. Move line items, tax, currency and validity into "Invoice details (optional)". Hide the quote and slippage fields. |
| HA-17 | Create invoice | H8 | 2 | About 22 controls come before the submit button. The draft panel comes first (`create.draft.hint`), and a warning about replacing earlier invoices sits right above submit (`ledger.late.beforeCreate`). | Show the essentials first and reveal the rest progressively. Show the draft option only after the first edit. |
| HA-18 | Pay, no wallet | H9 | 3 | "No browser wallet found. Install or unlock one, then reload this page." (`pay.noWallet`, `Pay.tsx:1562`). A payer who scans the invoice QR with a phone camera lands in a normal mobile browser with no injected wallet. The message gives them no way forward, and `apps/web/help.html:150` says WalletConnect is not wired. | Add phone guidance: "On a phone, open the invoice link inside your wallet app's browser". Keep the existing advice to paste the link rather than click it. |
| HA-19 | Pay | H1, H7 | 2 | Payers confirm many times across two interfaces: Continue, Connect, an in-app "Review wallet disclosure", the wallet's account prompt, then (on the wrong chain) a second disclosure plus the wallet's switch prompt (`lib/wallet.ts:283-295`). After that come Prepare payment, "Final check before your wallet", Send, another disclosure, and the wallet's own confirmation. A token approval adds one more pair. No step indicator shows progress. | Add a step indicator: Review, Connect, Network, Confirm in wallet, Result. Explain the double confirmation once. Do not remove the disclosures: external-wallet disclosure is a protected mechanism. |
| HA-20 | Pay review | H2, H8 | 2 | The review lists about 15 technical fields (`Pay.tsx:1366-1448`), including "Seller fingerprint", "Private part", "Router", "Fee recipient" and "Destination". There is no one-line summary of what the payer is about to do. | Start with "You pay X TOKEN on NETWORK to seller FINGERPRINT, valid until T". Put the technical rows in a disclosure. Keep blockers at the top. |
| HA-21 | Pay result | H1 | 2 | The "Submitted" panel (`pay.done.heading`) works out its status once, after up to 20 receipt polls (`lib/wallet.ts:782-787`), and it has no refresh button. The later status check lives in "Wallet attempts in this browser", which appears at the top of the page (`Pay.tsx:1339`), far from the result. | Add a "Check status again" button to the result panel. Show one clear label: Pending, Included (not final), Reverted or Unknown. |
| HA-22 | Pay input | H6 | 1 | Three ways in: the collapsed "Scan an invoice QR or open a request file", then "Paste an invoice link", then Read invoice. At 320 px the summary and the paste label look like two stacked headings (`light-320-pay.png`). | Lead with the paste field. Show QR or file as a clearly collapsible second option (see HA-05). |
| HA-23 | Scan, Settings | H5, H7 | 3 | No RPC is built in: `rpcUrls` defaults to `{}` (`lib/settings.ts:28`), and the Settings hint says "No default RPC is built in". Scan does not show whether an RPC is set until the user presses Start scan; only then does it say "Configure an RPC for this chain in Settings first." (`scan.error.noRpc`). The RPC fields sit inside a Settings page 7270 px tall at 1440 px and 13567 px at 320 px. | Show RPC status on Scan, Sweep and the Pay review before the action. Add a link that opens Settings at that chain's RPC field. Add the RPC to the setup checklist on Home. |
| HA-24 | Scan | H6, H5 | 3 | The start block is required and empty by default (`Scan.tsx:88`); scanning refuses with "Enter the block number to start scanning from." (`Scan.tsx:260-263`). The only hint is "The first block to scan from.", and a first-time seller cannot know a block number. | Offer presets based on the current chain head ("about 1 day / 7 days / 30 days ago") and keep manual entry. Remind sellers to start no later than the block before their first invoice. |
| HA-25 | Scan | H8 | 2 | Before Start scan the user reads an intro about the worker, an "RPC privacy" warning and a disclosure, then sees chain, start block, deep scan and auto-rescan controls (`Scan.tsx:456-512`). | Keep the RPC privacy warning (a protected disclosure) but shorten it. Group deep scan and auto-rescan under "Options". |
| HA-26 | Scan results | H2, H1 | 2 | Status is shown only as text: "Claimed, not confirmed: …" or "- waiting for enough confirmations". Verified payments get no explicit label (`Scan.tsx:619-624`). Every match gets a primary "Sweep this payment" button (`Scan.tsx:678-680`), even unconfirmed claims. | Add an explicit status label per match: Confirmed, Waiting for confirmations, or Unverified claim. Keep the "do not release goods" text. Use a secondary button style for Sweep when the match is not confirmed. |
| HA-27 | Sweep | H5 | 3 | The fee method defaults to "Through the relayer" (`Sweep.tsx:54`). The relayer works only for tokens that support permits, and only with a relayer URL set (`Sweep.tsx:190`). The default invoice token is the native coin (`lib/invoiceDraft.ts:50`), which never qualifies. So for the most common first payment, the preselected option is unusable: "Get relayer quote" is disabled and an info note explains why. | Preselect Direct whenever the relayer cannot be used, and explain why in one line. |
| HA-28 | Sweep | H1, H6 | 2 | The sign buttons stay disabled until the balance has been read (`Sweep.tsx:529`). The "Read balance from the Settings RPC" button sits inside a warning box full of privacy text (`Sweep.tsx:464-468`). | Number the steps: 1 Check balance (with its privacy note), 2 Destination, 3 Fee method, 4 Sign. Keep the explicit click before the balance is read. |
| HA-29 | Settings | H8, H7 | 2 | The page is 7270 px tall at 1024 px and wider, and 13567 px at 320 px (metrics). Language, two notices and two preview-retention selects come before the RPC fields (`dark-1440-settings.png`). There are 7 chains with 2 RPC fields each, and no in-page navigation. | Add an in-page contents list. Put Networks (RPC) first and collapse each chain. Flag the chains the user actually uses. |
| HA-30 | Recovery (Seller keys, Settings, Scan) | H7, H10 | 3 | Restore paths are spread out: keystore import (a disclosure, `SellerKeys.tsx:578`), vault unlock (`519-555`), hex import (`567`), "Open a stealth key export" (`708`), and the settings file import under "Move settings to your other devices". Scan checkpoints and RPC settings are not in the keystore, so after a restore the user has to re-enter the RPC and a start block (HA-23, HA-24). There is no single "Restore" entry point. | Add one "Restore from backup" path with 3 steps: load the keystore, load the settings file or RPC, then scan from a block. See JOURNEYS_AND_IA.md section 4. |
| HA-31 | Shell, Settings | H4 | 1 | The Privacy mode checkbox is drawn at 13 by 13 px and the Settings checkboxes at 22 by 22 px (metrics, "small" inputs). The labels are clickable, so the real target is larger, but the visible control is below 24 px. | Draw the visible control at 24 px or more. |
| HA-32 | Nav | H8 | 1 | "Public registry" has a top-level nav slot of equal weight to the core tasks, yet publishing is optional and publicly ties the meta-address to a wallet (`sellerKeys.registryHint`). | Keep the nav order (a constraint). Give it less weight through the Home task hub only. |

## 4. Top 10 prioritized issues

Order: severity first, then how many first-time users are affected, then whether the result is lost funds or a blocked task.

1. **HA-09 + HA-10: backup is not presented as a clear required step.** The skip option comes before the backup form, and five backup-like features compete for attention. Without a verified backup, losing keys means losing payments.
2. **HA-23: no RPC, discovered late.** Scanning (and verified payment checks) need an RPC URL that the user must find in a very long Settings page. The error appears only after pressing Start.
3. **HA-24: start block required with no help.** A first-time seller cannot know a block number, and the scan cannot start without one.
4. **HA-27: Sweep preselects a fee method that cannot work for native-coin payments,** which is the default invoice token.
5. **HA-15: Create invoice defaults to a chain where payments may be disabled** (captured build), so a seller can share an invoice nobody can pay.
6. **HA-18: phone payers without a wallet hit a dead end.** The message gives no next step for the QR use case.
7. **HA-01: on phones the header takes 416 to 512 px** before any content.
8. **HA-04: expert terminology throughout** (Seller keys, meta-address, Scan and receive, Sweep, keystore, vault, manifest, RPC).
9. **HA-30: recovery is split across several sections and pages,** with no guided "restore then rescan" path.
10. **HA-05: collapsible sections have no disclosure marker,** which hides the keystore restore and the QR or file input on Pay.

Next in line: HA-19 (payer confirmation steps), HA-21 (result status does not refresh), HA-16 and HA-17 (invoice form length).

## 5. Terminology review

Suggested plain-language alternatives. These are proposals to test with users. None of them changes behavior.

| Current term (where) | Problem | Plain alternative to test |
| --- | --- | --- |
| Seller keys (nav, Home button, many strings) | A place name, not a task; "keys" frightens non-technical sellers | Subtitle: "Your receiving keys and backup". Home card: "Set up receiving" |
| Stealth meta-address, meta-address (`sellerKeys.metaHeading`, `pay.sellerMeta`) | Jargon; "stealth" suggests more privacy than is provided | "Public receiving code (meta-address)" |
| One-time (stealth) address | Fine once explained, but "stealth" again | "One-time payment address" |
| Scan and receive (nav, `scan.title`) | "Receive" suggests money arrives here; the page searches the chain | Subtitle and Home card: "Find payments sent to you" |
| Sweep (nav, `sweep.title`, Home) | Crypto jargon | Subtitle and Home card: "Move received funds to your wallet" |
| Keystore, encrypted keystore | Technical | "Encrypted backup file" |
| Optional encrypted browser vault | Confused with the backup file | "Encrypted copy saved in this browser" |
| Master stealth key backup; payment key export | A third and a fourth kind of backup | Group under "Advanced exports" |
| Announcement, view tag, deep scan | Protocol terms | "Payment notice"; "Thorough search (slower)" |
| Deployment manifest; "payments disabled on this chain" | Implementation term | "GhostPay payments are not available on this network yet" |
| RPC, RPC URL | Unknown to most users | "Network connection (RPC URL)" plus a help link |
| Relayer; ERC-2612 permit | Technical | "Fee-paying service (relayer), only for some tokens" |
| Maximum slippage (basis points); wei | Units unknown to most users | Percent; native-coin units |
| Bearer link | Legal and technical term | "Anyone with this link can read and pay this invoice" |
| Checkpoint | Technical | "Where the last search stopped" |

**Renaming constraint.** Renaming the visible nav labels (`app.nav.*`) breaks the end-to-end tests. 38 spec files in
`apps/web/e2e` select controls by their visible names, for example `helpers.ts:17` and `helpers.ts:39`, which use
`getByRole('button', { name: 'Seller keys' })` and `{ name: 'Create invoice' }`. Open pull requests that touch the
same strings or specs would conflict too, and four locale catalogs (`ar`, `en`, `es`, `ja`) carry these keys. Do it
in stages:

1. Add plain subtitles and Home card titles. These change no nav labels.
2. Move the e2e selectors to the stable `data-view` attribute that the nav buttons already carry (`AppShell.tsx:468`);
   10 e2e uses exist already.
3. Rename labels, if still wanted, in one coordinated change after open PRs are merged or rebased.

## 6. Strengths to keep

Several of these are protected privacy and payment mechanisms (`docs/ai/STOP_WORK_20261125.md`, mandatory shared-core
privacy). A redesign must keep them, even where it reduces friction around them.

- Typed backup waiver and backup gate before invoicing (`SellerKeys.tsx:31-52`): friction placed where funds are at risk (H5).
- A downloaded backup counts only after the file is reopened and verified (`session.ts:187-189`, `528-533`) (H1, H5).
- Truthful payment status: a hash or signature is never called a payment (`transaction.phase.signed`,
  `walletAttempts.hint`). After a broadcast the app says "Do not repeat it" (`pay.sent.body`) (H1, H9).
- Duplicate-payment protection through the attempt journal (`lib/duplicateAttemptJournal.ts`) (H5).
- External-wallet disclosure before every wallet request; RPC privacy and sweep-linkability warnings (H1).
- Empty states with one clear primary action ("Go to Seller keys", "Go to Scan and receive") (H3, H4).
- Skip link, focus moved to `main` on view change, live-region announcements (`AppShell.tsx`) (accessibility).
