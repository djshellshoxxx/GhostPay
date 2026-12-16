# GhostPay web app: journeys, states and information architecture (baseline)

Status: baseline record, written 2026-12-16, before the redesign. Docs only. Companion to
[HEURISTIC_AUDIT_BASELINE.md](./HEURISTIC_AUDIT_BASELINE.md); the `HA-xx` IDs below point to its findings.
Scope: the lean beta routes in `apps/web/src/AppShell.tsx:78` (`CORE_ORDER`). Stopped products
(`docs/ai/STOP_WORK_20261125.md`) are out of scope.
The state lists in sections 5 and 6 contain only states that the cited source code can produce or declares.
The diagrams were written by an AI agent from the source, with no human participants.

## 1. Current navigation map

Every route is one button in the header nav, in this fixed order. The arrows show the in-page links between routes.

```mermaid
flowchart LR
  subgraph NAV["Header nav, fixed order (CORE_ORDER)"]
    direction LR
    home["Home"] --- seller["Seller keys"] --- create["Create invoice"] --- pay["Pay"] --- scan["Scan and receive"]
    scan --- sweep["Sweep"] --- registry["Public registry"] --- settings["Settings"] --- about["About and privacy"]
  end
  home -->|"Seller card: Seller keys"| seller
  home -->|"Pay card: Pay an invoice"| pay
  home -->|"Sweep card: Sweep funds"| sweep
  home -->|"Read the full privacy notes"| about
  create -->|"no keys: Go to Seller keys"| seller
  scan -->|"no keys: Go to Seller keys"| seller
  sweep -->|"nothing selected: Go to Scan and receive"| scan
  scan -->|"Sweep this payment"| sweep
  seller -->|"Open public registry page"| registry
  banner["Backup banner on any view: Back up now or Verify backup"] --> seller
  deeplink["Invoice link with invoice fragment"] -->|"opens directly"| pay
  locked["Idle lock or Lock now"] -->|"all other nav buttons disabled"| seller
  crash["Error panel: Back"] --> home
  footer["Footer links: help.html, privacy.html, open in new tab"]
```

Observations:
- Home offers 3 of the 4 core tasks. Finding payments (Scan) has no Home card.
- The Sweep card leads to a dead end until a scan has found something (HA-08).
- Settings is linked only from error text such as "Configure an RPC for this chain in Settings first." (HA-23).
- Help is linked only from the footer (HA-06).

## 2. First-time seller journey

Sources: `SellerKeys.tsx`, `CreateInvoice.tsx`, `Scan.tsx`, `Sweep.tsx`, `AppShell.tsx` (banners and gate).

```mermaid
flowchart TD
  A["Home: Seller card, button Seller keys"] --> B["Seller keys: Generate new keys"]
  B --> C["Banner: These seller keys have no backup"]
  C --> D{"What does the page show first?"}
  D -->|"meta-address section with typed waiver, HA-09"| W["Type: continue without backup"]
  D -->|"scroll down to Back up (encrypted)"| E["Keep or type a passphrase, repeat it"]
  E --> F["Download encrypted keystore"]
  F --> G["Banner: This backup is not verified yet"]
  G --> H["Verify the backup: choose the file, type the passphrase"]
  H -->|"exact match"| I["Backup verified: invoicing unlocked"]
  H -->|"wrong file or passphrase"| H
  W --> I2["Invoicing unlocked, keys still unsaved, banner stays"]
  I --> J["Create invoice: chain defaults to the first chain, HA-15"]
  I2 --> J
  J --> K["Token, amount, optional details, about 22 controls, HA-16"]
  K --> L["Your invoice link: copy, .txt, request file, QR"]
  L --> M["Share with the payer. Bearer-link warning"]
  M --> N{"RPC set for this chain?"}
  N -->|"no: found only after Start scan, HA-23"| O["Settings: RPC endpoints"]
  O --> P
  N -->|"yes"| P["Scan and receive: type a start block, HA-24"]
  P --> Q["Start scan"]
  Q --> R{"Match status"}
  R -->|"pending"| Q
  R -->|"claimed"| R2["Unverified claim: do not release goods"]
  R -->|"verified"| S["Sweep this payment"]
  S --> T["Read balance from the Settings RPC, HA-28"]
  T --> U["Destination, fee method: relayer preselected, HA-27"]
  U --> V["Sign and broadcast directly"]
  V --> X["Sweep status: see section 5.4"]
```

Walkthrough notes:
- The seller must take 4 actions before any invoice exists: generate, download, verify, create.
- They may need 2 trips to Settings: RPC for scanning, and a relayer only for tokens that support permits.
- They need 1 piece of knowledge they usually lack: a start block.

## 3. Payer journey

Sources: `Pay.tsx` (phases at `:69`), `lib/wallet.ts` (`connectWallet` at `:244`, network switch at `:283-295`),
`lib/payExec.ts` (`submitTx` at `:136-170`), `components/WalletAttempts.tsx`.

```mermaid
flowchart TD
  A{"How does the invoice arrive?"} -->|"link opened"| B["Pay opens with the invoice fragment, removed from the address bar if auto-clear is on"]
  A -->|"link pasted"| C["Paste an invoice link, Read invoice"]
  A -->|"QR or request file"| D["Scan an invoice QR or open a request file, HA-05"]
  D --> D2["Check the scanned invoice, Open payment details"]
  B --> E{"Passphrase-protected?"}
  C --> E
  D2 --> E
  E -->|"yes"| E2["Enter invoice passphrase"] --> F
  E -->|"no"| F["Review payment: signature, amounts, fee, expiry, HA-20"]
  F -->|"blockers"| F2["This payment cannot proceed"]
  F -->|"Continue"| H["Wallet: look for browser wallets"]
  F -->|"Start delay"| G["Waiting: Send now or Cancel"] --> H
  H -->|"none found, HA-18"| H2["No browser wallet found. Reload after installing"]
  H --> I["Connect wallet, then Review wallet disclosure, then the wallet account prompt"]
  I --> J{"Wallet on the invoice chain?"}
  J -->|"no"| K["Second disclosure, then the wallet switch prompt"]
  K -->|"still wrong chain"| K2["Error: invoice chain mismatch"]
  K -->|"switched"| L
  J -->|"yes"| L["Prepare payment"]
  L --> M["Final check before your wallet"]
  M --> N["Send, disclosure, confirm in the wallet"]
  N -->|"rejected or failed before a hash"| M
  N -->|"hash returned"| O["Verifying on the payer's RPC"]
  O -->|"checks finished"| P["Submitted: verification and status lines"]
  O -->|"checks failed after the hash"| Q["Payment sent, verifying. Do not repeat it"]
  P --> R["Download receipt JSON or show the proof QR"]
  P --> S["Later: Wallet attempts, Check status on my RPC, HA-21"]
  Q --> S
```

Walkthrough notes:
- A payer on the correct chain who pays in the native coin confirms about 7 times: Continue, Connect, disclosure,
  wallet account, Prepare, Send, disclosure plus the wallet confirmation. A wrong chain adds 2, and a token approval
  adds 2 more (HA-19).
- The disclosures are a protected mechanism. The fix is to show progress, not to remove steps.

## 4. Recovery journey (browser storage lost)

Sources: `SellerKeys.tsx` (import and vault), `lib/session.ts` (`importKeystore` at `:583`, `importSession` at `:354`),
`Settings.tsx` ("Move settings to your other devices"), `Scan.tsx` (start block), `sellerKeys.wipeHint` (what stays in
the browser).

```mermaid
flowchart TD
  A["Storage cleared, private window closed, or new device"] --> B["Open GhostPay: no keys, no vault, default settings"]
  B --> C["Seller keys: Import an encrypted keystore, collapsed, HA-05"]
  C --> D{"Keystore file or QR and its passphrase?"}
  D -->|"yes"| E["Decrypt and load"]
  E --> F["Backup state: verified, because imported keys count as an external copy"]
  D -->|"no"| G{"Spending and viewing keys as hex?"}
  G -->|"yes, with signing key"| F
  G -->|"yes, without signing key"| H["Signer only: a new signing key is generated and needs a backup"]
  G -->|"no"| Z["Keys cannot be recovered: payments to them cannot be swept"]
  F --> I{"RPC settings still present?"}
  H --> I
  I -->|"no"| J["Settings: import the settings file or re-enter the RPC URL"]
  I -->|"yes"| K
  J --> K["Scan and receive: no checkpoint, so type a block from before the first invoice"]
  K --> L["Payments found"]
  L --> M["Sweep"]
  F -.->|"optional"| N["Open a stealth key export: per-payment keys from an earlier export"]
  B -.->|"same browser, only the tab closed"| V["Encrypted vault still saved: Unlock saved vault"]
```

The keystore restores only keys. Scan checkpoints, scan history, local tags and the encrypted reconciliation records
live in this browser's storage (`sellerKeys.wipeHint`). The payer's wallet attempt journal does too
(`lib/duplicateAttemptJournal.ts`, `browserAttemptStorage` uses `localStorage`). A storage loss removes all of them.
The restore path is spread across several sections and pages (HA-30).

## 5. Payment attempt states, as found in source

There are five layers. Each has its own source of truth. Only values present in the code are listed.

### 5.1 Pay view phase and transaction phase during a send

`type Phase` in `apps/web/src/views/Pay.tsx:69`:
`input`, `review`, `waiting`, `ready`, `prepared`, `busy`, `submitted`, `done`.

`TransactionPhase` in `apps/web/src/lib/transactionOutcome.ts:6-8` declares 12 values. The web source outside tests
emits these:
- `awaiting-authorization`: `payExec.ts:138,225,251,291`
- `signed`: `payExec.ts:316`
- `broadcast-attempted`: `payExec.ts:155`
- `pending-confirmation`: `payExec.ts:161`
- `verification-incomplete`: `payExec.ts:73,152,166,343`; `wallet.ts:474`
- `broadcast-unknown`: `wallet.ts:483`, `sweep.ts:376`, `transactionOutcome.ts:100`
- `prepared`: `transactionOutcome.ts:100`
- `unsupported`: `Pay.tsx:1033`

`confirmed`, `failed`, `replaced` and `reorganized` are declared, with message keys, but no non-test web code emits
them. The final result is reported through `SubmitResult` instead (5.2).

```mermaid
stateDiagram-v2
  [*] --> input
  state busy {
    state "awaiting-authorization" as AA
    state "broadcast-attempted" as BA
    state "pending-confirmation" as PC
    state "verification-incomplete" as VI
    [*] --> AA
    AA --> BA: hash returned and RPC set
    AA --> VI: hash returned and no RPC
    BA --> PC: submission compared with preview
    PC --> VI: late receipt, compared again
  }
  input --> review: invoice read and verified
  review --> waiting: Start delay
  waiting --> ready: delay ended or Send now
  waiting --> review: Cancel
  review --> ready: Continue
  ready --> prepared: wallet connected and Prepare payment
  prepared --> busy: Send or approve
  prepared --> review: connection lost before any wallet request
  busy --> done: hash returned and checks finished
  busy --> submitted: PostBroadcastError after a hash
  busy --> prepared: rejected or failed, error shown
  busy --> review: offline refusal before the wallet was asked
  done --> [*]
  submitted --> [*]
```

### 5.2 Result shown in the "Submitted" panel

- `SubmitResult.verification` (`lib/payExec.ts:48-55`; `SubmissionCheck` in `lib/wallet.ts:743`):
  `verified`, `not-visible-yet`, `unverified`, `no-rpc`. Shown as `pay.verify.*`.
- Status line (`Pay.tsx:1617-1625`):
  - no receipt: `pay.status.pending`, "not yet confirmed"
  - receipt but not verified: `pay.status.unverified`
  - verified and successful: `pay.status.included`, "not necessarily final yet"
  - verified and failed: `pay.status.reverted`
- Local receipt record `status` (`lib/payExec.ts:388-389`): `unconfirmed`, `included`, `reverted`.

### 5.3 Duplicate-attempt journal and later re-check

- `WalletAttempt.status` (`lib/duplicateAttemptJournal.ts:59`): `unknown`, `submitted`.
- `kind` (`:52`): `payment`, `approval`, `registry`, `transaction`.
- A recorded attempt blocks another send for the same action in every tab until the user clears it
  (`walletAttempts.hint`).
- "Check status on my RPC" resolves to `AttemptResolution` (`lib/attemptStatus.ts:18-30`):
  - `no-hash`
  - `not-found` (with `reorged`)
  - `pending` (with `reorged`, `nonce`)
  - `confirmed` and `reverted` (mined, with `confirmations`)
  - `mismatch` (`field`: hash, from, to, chainId, txDigest, nonce, replacement)
  - `replaced` (`kind`: `same-call`, `different-call`, `unknown-call`; its outcome is mined or `pending`)
  - `nonce-consumed`
  - `rpc-error`

```mermaid
flowchart LR
  J["Journal record: unknown or submitted"] --> C["Check status on my RPC"]
  C --> R1["pending, not reorged: Pending"]
  C --> R2["confirmed or reverted, below finality depth: Included, waiting for depth"]
  C --> R3["confirmed at depth: Confirmed execution"]
  C --> R4["reverted at depth: Reverted"]
  C --> R5["replaced: Linked replacement, with a cancel warning for different-call"]
  C --> R6["mismatch: Different transaction under this hash, do not retry"]
  C --> R7["nonce-consumed: Find the replacement in your wallet and link it"]
  C --> R8["no-hash, not-found, reorged pending, rpc-error: Outcome unknown"]
```

UI mapping: `components/WalletAttempts.tsx:16-36`. "Included" versus "Confirmed" depends on `CHAINS[].finalityDepth`.

### 5.4 Sweep attempt lock and scan match evidence

- Sweep (`lib/sweep.ts:322`, `:340`; persisted list in `lib/sweepAttemptJournal.ts:29`):
  - Direct sweeps: `submitted`, `unknown-after-handoff`, `included`, `reverted`.
  - Relayed sweeps add: `expired`, `refused`, `replaced`.
  - Labels: `sweep.attempt.*`, including "Order executed on chain" for a relayed `included`.
- Scan match `receipt` (`lib/scanClient.ts:43-48`):
  - `verified`: attested by the manifest router after the finality depth
  - `claimed`: announcement data only, which anyone can forge
  - `pending`: not final yet

## 6. Backup status states, as supported by source

Internal custody record (`apps/web/src/lib/session.ts:51-68`):
- `external`: `none`, `unverified` or `verified`
- `paymentKeysExternal`: boolean
- `vaultRecord`: string or undefined
- `vaultStored`: boolean
- `waived`: boolean

Public summary `SessionBackup` (`session.ts:72-90`), computed in `setCustody` (`session.ts:167-172`) and read with
`getSessionBackup()` (`session.ts:163`). It is undefined when no keys are loaded.
- `backedUp`: `external` is not `none`. A browser vault does not count (`session.ts:73`).
- `verified`: `external` is `verified`.
- `signerOnly`: not backed up, and the payment keys were imported as hex whose signing key was generated here.
- `waived`: the typed waiver was entered. Reset to false at every key install (`session.ts:308`).
- `vaultStepUp`: a `vaultRecord` exists, so sweeps and exports need that vault's passphrase.

External-copy helpers:
- `sessionHasExternalCopy()`: true only for `external` = `verified` (`session.ts:202`).
- `sessionHasUnverifiedCopy()` (`:212`).
- `sessionHasStoredVault()` (`:207`).

```mermaid
stateDiagram-v2
  state "No keys (summary undefined)" as None
  state "Not backed up" as Unsaved
  state "Signer only" as SignerOnly
  state "Downloaded, not verified" as Unverified
  state "Verified external copy" as Verified
  [*] --> None
  None --> Unsaved: Generate new keys (origin generated)
  None --> Unsaved: Unlock saved vault (origin vault, vaultStepUp)
  None --> Verified: Import keystore file, or hex with signing key (origin import)
  None --> SignerOnly: Import hex without signing key (origin import-new-signer)
  Unsaved --> Unverified: Download encrypted keystore
  SignerOnly --> Unverified: Download encrypted keystore
  Unverified --> Verified: Verify the backup, exact match
  Unsaved --> Verified: Verify an existing keystore file
  SignerOnly --> Verified: Verify an existing keystore file
  Unsaved --> None: Wipe, after confirmation
  SignerOnly --> None: Wipe, after confirmation
  Unverified --> None: Wipe, after confirmation
  Verified --> None: Wipe or idle-lock wipe
```

Transitions come from:
- install origins: `session.ts:289`, `:306-308`
- `markKeystoreDownloaded`: `:187-189` (a download never downgrades a verified copy)
- `verifyDownloadedBackup`: `:528-533`
- `waiveSessionBackup`: `:192-194`
- `armSessionVault` and `forgetSessionVaultCopy`: `:220-232`

| State | Banner (`AppShell.tsx:485-497`) | Create invoice gate (`SellerKeys.tsx:31-52`) | Idle lock message |
| --- | --- | --- | --- |
| Not backed up | "These seller keys have no backup", Back up now | Blocked unless waived | `app.idle.kept`, keys stay loaded |
| Signer only | "The invoice-signing key has no backup" | Meta-address shown; Create blocked unless waived | `app.idle.keptSigner` |
| Downloaded, not verified | "This backup is not verified yet", Verify backup | Blocked unless waived | `app.idle.keptUnverified` |
| Verified | none | Open | `app.idle.wiped`, or `app.idle.keptUnconfirmed` if the recoverability check fails |

`waived` changes only the gate. The banner stays until a real backup exists.

## 7. Proposed IA: Home as a task hub (nav order unchanged)

Goal: make the four jobs visible on Home in plain words, and show setup status, without moving or renaming any nav
button. `CORE_ORDER` and the `app.nav.*` labels stay as they are in the first stage (see the renaming constraint
in the audit, section 5).

```mermaid
flowchart TD
  subgraph HOME["Home: What do you want to do?"]
    status["Status row: Keys loaded or not, Backup verified or not, Network connection set for chosen chain, Testnet only"]
    r["Receive a payment"]
    p["Pay an invoice"]
    f["Find payments"]
    m["Move received funds"]
  end
  r -->|"no keys"| seller1["Seller keys: set up, then back up and verify"]
  r -->|"keys, backup not verified"| seller2["Seller keys: backup checklist"]
  r -->|"backup verified or waived"| create["Create invoice"]
  p --> pay["Pay"]
  f -->|"no RPC for chain"| settings["Settings: that chain's RPC field"]
  f --> scan["Scan and receive: Payments found + Local payment reconciliation"]
  m -->|"payment selected"| sweep["Sweep"]
  m -->|"nothing selected"| scan
  status -->|"Restore from backup"| seller3["Seller keys: import keystore, then settings, then scan"]
  status -->|"Help: Start here"| help["help.html, Start here section"]
```

Mapping of mission terms to existing routes:

| Mission term | Home task (plain language) | Existing route and nav label | Notes |
| --- | --- | --- | --- |
| Send | Pay an invoice | `pay` / Pay | The lean build pays signed invoices only; there is no free-form "send to address". |
| Receive | Receive a payment | `create` / Create invoice, gated by `seller` / Seller keys | First-time sellers get setup and backup first. That is the existing gate (`AppShell.tsx:85`) with clearer framing. |
| Balance / Activity | Find payments | `scan` / Scan and receive: "Payments found" plus `ReconciliationLedger` ("Local payment reconciliation") | Per-payment evidence with truthful status. Not an aggregate dashboard: the merchant dashboard (F04) is stopped. |
| Withdraw (implied) | Move received funds | `sweep` / Sweep, entered from a scan match | With nothing selected, send the user through Find payments instead of the empty Sweep page. |
| Recovery | Keys and backup (status row, plus "Restore from backup") | `seller` / Seller keys (download, verify, import keystore, vault) and `settings` / Settings (settings file) | One guided restore path (HA-30); keystore restore stays the source of truth. |

Content moved off Home (HA-07):
- Per-chain fee text and the release hash move to About, which already renders `ChainFeeList`.
- Home keeps one fee line, the short privacy limits and a "Testnet only" label.

Constraints for the redesign:
- Do not change the nav order.
- Keep the `data-view` attributes.
- Keep the backup gate and typed waiver, the wallet disclosures, the RPC privacy and sweep-linkability warnings, and the
  duplicate-attempt journal.
- Make no anonymity claims.
- Do not activate any stopped product.
