# GhostPay UX research report

Status: research synthesis, written 2026-12-16. Docs only; no code was changed.
Companion files: [REQUIREMENTS_MATRIX.md](./REQUIREMENTS_MATRIX.md) (the `UXR-xx` IDs used below),
[HEURISTIC_AUDIT_BASELINE.md](./HEURISTIC_AUDIT_BASELINE.md), [JOURNEYS_AND_IA.md](./JOURNEYS_AND_IA.md),
[USABILITY_TEST_PROTOCOL.md](./USABILITY_TEST_PROTOCOL.md).

GhostPay is experimental, unaudited, testnet-only software. It holds no funds. This report covers usability and honest
communication. It does not assess the security of the cryptography or the contracts.

## 1. Scope and method

**Questions.** Why do first-time crypto users lose funds, pay the wrong amount or recipient, or misread privacy? Which
interface patterns reduce these errors? How should GhostPay's seller flow (keys, backup, invoice, scan, sweep) and
payer flow (open invoice, review, sign in an external wallet, track status) respond?

**Method: desk research by AI agents. No human participants.**

- Four AI research agents each covered one area: general HCI; crypto usability studies; design systems (IBM Carbon,
  Microsoft Fluent 2, GOV.UK Design System, Google Material 3 implementation docs, Apple HIG, W3C WCAG 2.2 and
  WAI-ARIA APG); and payment patterns (bitcoin.design, wallet help pages, Ethereum and Zcash proposals, banking and
  checkout guidance). Together they returned 88 findings and a list of gaps.
- One AI agent merged duplicates, resolved conflicts, and wrote this report and the matrix.
- No interviews, usability tests, surveys or analytics of GhostPay users took place. Nothing here measures GhostPay.
  Each requirement is a hypothesis to test with real sellers and payers (see the test protocol linked above).

**Source handling.** Each finding records whether its page was fetched and read. Sources that were not fetched are
marked "(not fetched, unverified)". Preprints and self-reported industry figures are flagged where used. This report
cites only sources that appear in the researchers' findings.

**Evidence labels.**

| Label | Meaning |
| --- | --- |
| Empirical | A study with participants, or measured data (for example on-chain measurement or browser telemetry). |
| Standard | Normative text from W3C (WCAG 2.2) or an Ethereum or Zcash improvement proposal. |
| Convention | A design-system or guideline rule. Some cite internal research but publish no data. |
| Expert opinion | An argued recommendation with no reported data. |

Strength (high, medium, low) is the researchers' rating. It is lowered here where a source has known caveats (small
sample, preprint, abstract only).

**Output.** 57 requirements, `UXR-01` to `UXR-57`, ordered by priority for GhostPay: fund safety, recovery, payment
correctness, accessibility, privacy truthfulness, simplicity, visual consistency. Any acceptance threshold that does not
come from a source is marked "project choice" in the matrix.

## 2. Key findings by theme

### 2.1 HCI (general usability)

- **Use Nielsen's 10 heuristics as the release checklist.** Heuristic 6 (recognition rather than recall) and heuristic 8
  (minimalist design) are the ones that GhostPay's 9-button navigation and crowded Home strain most. Convention, high.
  ([NN/g, 10 heuristics](https://www.nngroup.com/articles/ten-usability-heuristics/)) → UXR-57.
- **Show advanced items one level down, behind a clearly labelled control.** "Designs that go beyond 2 disclosure levels
  typically have low usability." Wizards suit steps that barely depend on each other, not fields that do. Expert
  opinion, medium. ([NN/g, progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/)) →
  UXR-48, UXR-50.
- **Recognition beats recall.** Show recent items, label icons with text, and give contextual tips instead of general
  tutorials. Convention, high.
  ([NN/g, recognition and recall](https://www.nngroup.com/articles/recognition-and-recall/)) → UXR-19, UXR-36, UXR-47.
- **Remove extraneous cognitive load** (clutter, redundant links), and offload reading, remembering and deciding to the
  interface. Expert opinion, medium.
  ([NN/g, cognitive load](https://www.nngroup.com/articles/minimize-cognitive-load/)) → UXR-48, UXR-51.
- **Keep primary navigation visible.** In a study with 179 participants, hidden navigation was used in 27% of desktop
  cases against 48% for visible navigation, and discoverability fell by more than 20%. Empirical, high.
  ([NN/g, hamburger menus](https://www.nngroup.com/articles/hamburger-menus/)) Android's Material guidance puts 3 to
  5 destinations in a navigation bar. Convention, high.
  ([Android Developers, layout and navigation patterns](https://developer.android.com/design/ui/mobile/guides/layout-and-content/layout-and-nav-patterns))
  → UXR-46.
- **Use specific, non-overlapping categories, and avoid both very flat and very deep structures.** Expert opinion,
  medium. ([NN/g, flat vs deep](https://www.nngroup.com/articles/flat-vs-deep-hierarchy/)) Do not justify cutting
  menu items with Hick's law: Liu et al. argue it is often misapplied in HCI.
  ([Liu et al., CHI 2020](https://doi.org/10.1145/3313831.3376878);
  [NN/g, short-term memory](https://www.nngroup.com/articles/short-term-memory-and-web-usability/); not fetched,
  unverified) → UXR-47.
- **Separate consequential controls from benign ones** with space and redundant cues. Keep confirmation dialogs for
  serious, irreversible actions, and make them restate the request. Expert opinion, medium.
  ([NN/g, consequential options](https://www.nngroup.com/articles/proximity-consequential-options/);
  [NN/g, confirmation dialogs](https://www.nngroup.com/articles/confirmation-dialog/)) → UXR-13, UXR-37.
- **People stop seeing repeated warnings.** In a 5-day fMRI and eye-tracking study (15 participants analysed), attention
  dropped sharply after the second exposure. Warnings that varied in appearance resisted this, though only neural
  response was measured. Empirical, medium.
  ([Vance et al., CHI 2017](https://www.cl.cam.ac.uk/events/shb/2017/vance1.pdf)) → UXR-29.
- **Defaults steer choices.** A meta-analysis of 58 studies (pooled n = 73,675) found d = 0.68. Empirical, high.
  ([Jachimowicz et al. 2019](https://www.cambridge.org/core/product/67AF6972CFB52698A60B6BD94B70C2C0/core-reader);
  [NN/g, power of defaults](https://www.nngroup.com/articles/the-power-of-defaults/)) → UXR-53.
- **Avoid tutorial carousels and teach in context.** NN/g reports that tutorials did not improve task performance, but
  the 2023 article does not describe its study method. Expert opinion, medium.
  ([NN/g, mobile onboarding](https://www.nngroup.com/articles/mobile-app-onboarding/);
  [NN/g, tutorials vs contextual help](https://www.nngroup.com/articles/onboarding-tutorials/)) → UXR-50.
- **Users need visible exits, a working Back button, and Undo that does not disappear too quickly.** Convention, medium.
  ([NN/g, user control](https://www.nngroup.com/articles/user-control-and-freedom/)) → UXR-52.
- **Response-time limits:** 0.1 s feels instant, 1 s keeps the flow of thought, and 10 s holds attention. Show a
  progress indicator for anything over about 1 s. Convention, high.
  ([NN/g, response times](https://www.nngroup.com/articles/response-times-3-important-limits/);
  [NN/g, progress indicators](https://www.nngroup.com/articles/progress-indicators/)) → UXR-24.
- **Show system status, and write errors in plain language** next to their source, with a remedy and no codes.
  Convention, high. ([NN/g, visibility](https://www.nngroup.com/articles/visibility-system-status/);
  [NN/g, error messages](https://www.nngroup.com/articles/error-message-guidelines/)) → UXR-23, UXR-28.

### 2.2 Crypto usability

- **Loss is common and often self-inflicted.** In a survey of 990 Bitcoin users, 22% had lost money through security
  breaches or their own errors. Only about a third of Coinbase users and 43% of Xapo users had backed up, and 33.9% and
  28.5% respectively did not know whether they had. 32.3% believed Bitcoin is anonymous in itself. Empirical, sample
  was self-selected. ([Krombholz et al., FC 2016](https://eprints.cs.univie.ac.at/6493/1/TheOtherSideOfTheCoin_FC16preConf.pdf))
  → UXR-15, UXR-16, UXR-42.
- **Users' mental models are often wrong.** In 29 interviews, many participants did not know keys are created on their
  own device. Some thought transactions are encrypted or cannot be tracked, read confirmation counts as approvers, and
  did not know they can choose the fee. Empirical (qualitative), medium.
  ([Mai et al., SOUPS 2020](https://www.usenix.org/system/files/soups2020-mai.pdf)) → UXR-12, UXR-21, UXR-23, UXR-42.
- **Wallets hide keys, so users "may not even understand what they are backing up, or why".** Expert walkthrough with
  no participants, low.
  ([Eskandari et al., USEC 2015](https://arxiv.org/abs/1802.04351)) → UXR-15, UXR-17.
- **Users carry over beliefs from card and bank payments:** that transactions are free, reversible and can be cancelled
  at any time. Empirical (6,859 app reviews coded), but only the abstract was read.
  ([Voskobojnikov et al., CHI 2021](https://doi.org/10.1145/3411764.3445407); not fetched, unverified) → UXR-02.
- **First-time users struggle with the whole flow.** In an observational study of 34 novices, 16 needed help and 3
  gave up. Transaction states were opaque, fees were poorly understood, and 9 participants sent the wrong amount after
  copying values between apps by hand. Empirical, medium.
  ([Fröhlich et al., DIS 2021a](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2021dis2.pdf/@@download/file/froehlich2021dis2.pdf))
  → UXR-09, UXR-19, UXR-21, UXR-23.
- **Onboarding helped the complex app but not the simple one.** SUS rose from 57.5 to 78.8 for the complex app and fell
  from 83.1 to 77.5 for the simple one. Users wanted short onboarding tied to a real task. Empirical, small samples,
  low. ([Fröhlich et al., DIS 2021b](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2021dis1.pdf/@@download/file/froehlich2021dis1.pdf))
  → UXR-48, UXR-50.
- **Backup names describe the mechanism, not the consequence.** "Recovery phrase sounds nothing like something
  private." Some users also kept their backup in a single place. Empirical (10 interviews), low.
  ([Fröhlich et al., DIS 2020](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2020dis.pdf/@@download/file/froehlich2020dis.pdf))
  → UXR-17.
- **Accessibility gaps also cause security errors.** 8 of 10 popular wallets had no accessibility features. In a study
  with 18 participants, the redesign scored SUS 81 against 70 for MetaMask. A "Remind me later" option made the backup
  step look optional, and several blind participants typed their own address instead of the recipient's. Empirical,
  medium. ([Zhou et al., SOUPS 2023](https://arxiv.org/abs/2306.06261)) → UXR-08, UXR-15, UXR-36, UXR-51.
- **User behaviour can undo the privacy the cryptography provides.** In Zcash, simple heuristics shrank the anonymity
  set by 69.1% ([Kappos et al., USENIX Security 2018](https://arxiv.org/abs/1805.03180)). For Umbra stealth addresses,
  four behaviour heuristics identified the real recipient of 25.8% to 65.7% of transactions, depending on the chain
  ([Kovács and Seres, WWW '24 Companion](https://arxiv.org/abs/2308.01703)). Empirical (on-chain), high. → UXR-44,
  UXR-45.
- **Address poisoning is large-scale.** Researchers counted 270M attacks on 17M victims, with at least 83.8M USD lost.
  Victims check only the start and end of an address. Empirical (on-chain), high.
  ([Tsuchiya et al., USENIX Security 2025](https://arxiv.org/abs/2501.16681)) → UXR-06, UXR-07.
- **Frequent warnings get clicked through.** Across 25,405,944 browser warning impressions, users clicked through 70.2%
  of Chrome SSL warnings, and more frequent warnings were dismissed faster. Empirical, high.
  ([Akhawe and Felt, USENIX Security 2013](https://research.google.com/pubs/archive/41323.pdf)) → UXR-29.
- **Signers look at amount and recipient and skip the rest.** In a survey of 50, 78% checked the amount and 71% the
  recipient, while chain ID and expiry were rarely checked. In a study with 128 participants, a plain-language
  summary raised accuracy at spotting risky signatures from 67.9% to 84.2%. Empirical, preprint, low to medium.
  ([Qin and Duan 2026](https://arxiv.org/abs/2601.16751)) → UXR-10, UXR-20.

### 2.3 Design systems

Where the systems agree:

- **One primary action per view** (Carbon, Fluent, GOV.UK, M3), and labels that start with a verb and name the object.
  Avoid "OK". ([Carbon button](https://carbondesignsystem.com/components/button/usage/);
  [Fluent 2 button](https://fluent2.microsoft.design/components/web/react/core/button/usage);
  [GOV.UK button](https://design-system.service.gov.uk/components/button/);
  [Compose buttons](https://developer.android.com/develop/ui/compose/components/button);
  [Apple HIG buttons](https://developer.apple.com/design/human-interface-guidelines/buttons);
  [Apple HIG alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)) → UXR-49.
- **Visible labels, with hints linked to the field.** A placeholder is never a label.
  ([GOV.UK text input](https://design-system.service.gov.uk/components/text-input/)) → UXR-33, UXR-34.
- **Error messages say what happened and how to fix it,** with no codes.
  ([GOV.UK error message](https://design-system.service.gov.uk/components/error-message/)) → UXR-28.
- **Use a review page before any financial submission.** WCAG 2.2 SC 3.3.4 requires financial submissions to be
  reversible, checked, or reviewable. On-chain payments cannot be reversed, so GhostPay must use checking and review.
  ([GOV.UK check answers](https://design-system.service.gov.uk/patterns/check-answers/);
  [WCAG 2.2 SC 3.3.4](https://www.w3.org/WAI/WCAG22/Understanding/error-prevention-legal-financial-data.html)) → UXR-01.
- **Modal dialogs are for short, critical confirmations,** with trapped focus, Escape to close, and focus returned to the
  control that opened them. ([WAI-ARIA APG dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)) → UXR-37.
- **Navigation bars hold about 5 or fewer destinations,** and they are for navigating, not for actions.
  ([Compose navigation bar](https://developer.android.com/develop/ui/compose/components/navigation-bar)) → UXR-46.
- **Spacing uses a 4 px base. Elevation uses a few levels tied to roles, and corner radius grows with container size.
  Task-focused motion runs at about 100 to 250 ms, and reduced-motion settings are honoured.**
  ([Fluent 2 layout](https://fluent2.microsoft.design/layout);
  [Fluent 2 elevation](https://fluent2.microsoft.design/elevation); [Fluent 2 shapes](https://fluent2.microsoft.design/shapes);
  [Carbon motion](https://carbondesignsystem.com/elements/motion/overview/)) → UXR-40, UXR-54, UXR-55, UXR-56.
- **The WCAG 2.2 AA criteria that apply most** are target size 2.5.8, focus 2.4.7 and 2.4.11, contrast 1.4.3 and
  1.4.11, reflow 1.4.10, text spacing 1.4.12, redundant entry 3.3.7, and accessible authentication 3.3.8.
  ([target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html);
  [focus not obscured](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html);
  [contrast](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html);
  [reflow](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html);
  [redundant entry](https://www.w3.org/WAI/WCAG22/Understanding/redundant-entry.html);
  [accessible authentication](https://www.w3.org/WAI/WCAG22/Understanding/accessible-authentication-minimum.html))
  → UXR-18, UXR-19, UXR-30, UXR-31, UXR-32, UXR-38.

Where the systems disagree: button capitalization, target size, placeholders, validation timing, disabled buttons,
initial focus in dialogs, switches, body text size and corner radius. Section 4 sets out each disagreement and the
choice made for GhostPay.

### 2.4 Payment patterns

- **Review before money moves.** bitcoin.design: "Always give the user an opportunity to review and confirm the details
  of their payment before sending." GOV.UK Pay tested with low-confidence users (count not published) and found they
  "like the comfort of being able to review and confirm details". Convention, plus empirical with no N reported, low.
  ([bitcoin.design, sending](https://bitcoin.design/guide/daily-spending-wallet/sending/);
  [GOV.UK Pay blog, 2016](https://governmentasaplatform.blog.gov.uk/2016/04/21/trust-online-payments)) → UXR-01.
- **Hidden or late costs drive abandonment.** In Baymard's checkout survey, 40% of abandoners cited extra costs as too
  high and 12% could not see the total up front. Empirical, but the method is behind a paywall.
  ([Baymard](https://baymard.com/blog/cart-abandonment-rate-statistics)) bitcoin.design suggests warning when the fee is
  50% or more of the value. ([bitcoin.design, send fees](https://bitcoin.design/guide/daily-spending-wallet/sending/send-fees/))
  → UXR-14, UXR-21, UXR-22.
- **Make addresses easy to compare and check the middle.** bitcoin.design recommends showing addresses in chunks in a
  monospace font. MetaMask says to "Pay close attention to the middle characters". A preprint study found that 3 of 53
  wallets warned clearly about a known phishing address.
  ([bitcoin.design, address](https://bitcoin.design/guide/glossary/address/);
  [MetaMask, address poisoning](https://support.metamask.com/stay-safe/protect-yourself/wallet-and-hardware/address-poisoning-scams/);
  [Guan and Li, preprint](https://arxiv.org/html/2508.12107v1)) → UXR-06, UXR-07, UXR-08.
- **Token amounts need trusted formatting, and payment requests need a network.** The draft ERC-7730 says unknown tokens
  should show the raw value with an "Unknown token" warning. ERC-681 says that when a request omits the chain ID, the
  wallet's current network is used.
  ([ERC-7730](https://eips.ethereum.org/EIPS/eip-7730); [ERC-681](https://eips.ethereum.org/EIPS/eip-681)) → UXR-04,
  UXR-11.
- **Payment status needs named states and a clear finality policy.** The Zcash checklist says to mark pending, expired
  and complete. ethereum.org says an Ethereum block takes about 15 minutes to finalize (mainnet). Stripe separates
  "processing" from "succeeded".
  ([Zcash UX checklist](https://zcash.readthedocs.io/en/latest/rtd_pages/ux_wallet_checklist.html);
  [ethereum.org, single slot finality](https://ethereum.org/roadmap/single-slot-finality/);
  [Stripe lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle)) → UXR-23, UXR-25.
- **Ask for consent to each privacy leak.** The draft ZIP 315 says "users must explicitly consent to each instance of
  information being revealed". Umbra, a comparable stealth-address app, says it "does not offer 'full' privacy" and
  "is not a mixer". ([ZIP 315](https://zips.z.cash/zip-0315); [Umbra README](https://github.com/ScopeLift/umbra-protocol);
  [ethbeat, Umbra](https://ethbeat.org/privacy/projects/umbra)) → UXR-42, UXR-43, UXR-44.
- **Confirmation and receipt pages need a reference, what happens next, and a way to save a record.** A Monero payment
  proof reveals the payment details to anyone who holds it.
  ([GOV.UK confirmation pages](https://design-system.service.gov.uk/patterns/confirmation-pages/);
  [GOV.UK Pay payment flow](https://docs.payments.service.gov.uk/payment_flow/);
  [Monero, prove payment](https://getmonero.org/resources/user-guides/prove-payment.html)) → UXR-27.
- **Banks' Confirmation of Payee shows distinct outcomes, each with its own advice:** "Never be pressurised into
  continuing with a payment when the details don't match".
  ([NatWest, CoP](https://www.natwest.com/support-centre/banking-from-home/make-payments/what-is-confirmation-of-payee-cop-and-how-does-it-work.html))
  → UXR-05.
- **Testnet tokens have no real value, and scams rely on users not knowing that.** Stripe treats the test banner as the
  main cue that a user is in test mode.
  ([MetaMask, testnet ETH scams](https://support.metamask.com/stay-safe/protect-yourself/tokens-and-transactions/testnet-eth-scams/);
  [Stripe test mode](https://docs.stripe.com/test-mode)) → UXR-03.
- **Wallet transaction simulation can depend on a central server.** MetaMask's does. GhostPay forbids third-party
  requests, so it cannot simulate transactions.
  ([MetaMask, balance changes](https://metamask.com/news/introducing-estimated-balance-changes);
  [MetaMask, simulations](https://support.metamask.com/manage-crypto/transactions/simulations/)) → UXR-10.
- **Friction before risky payments helps only if used rarely.** Monzo reports that warning screens "prevented 55% more
  fraud", but this is self-reported with no method, so it is weak evidence.
  ([Monzo blog](https://monzo.com/blog/take-five-stop-challenge-protect);
  [NN/g, confirmation dialogs](https://www.nngroup.com/articles/confirmation-dialog/)) → UXR-29.

## 3. Why crypto users make these errors, and how GhostPay should respond

### 3.1 Fees

**Why.** Users do not know who receives a fee, that fees vary, or that the fee buys speed. Wallets that show a single
fixed fee teach that fees are not a choice
([Mai et al.](https://www.usenix.org/system/files/soups2020-mai.pdf)). First-time users met five kinds of fee, expected
"what you see is what you pay", and struggled with tiny decimal amounts
([Fröhlich et al. 2021a](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2021dis2.pdf/@@download/file/froehlich2021dis2.pdf)).
Some believe transfers are free
([Voskobojnikov et al.](https://doi.org/10.1145/3411764.3445407); not fetched, unverified). Costs that show up late
also drive checkout abandonment ([Baymard](https://baymard.com/blog/cart-abandonment-rate-statistics)).

**GhostPay response.**
- Every fee line names its recipient, its asset, and its share of the payment as a percentage. Testnet tokens have no
  value, so no fiat amounts are shown (UXR-21, UXR-03).
- Fees in different assets are never added into one "total" (UXR-21).
- Tell the payer that a network fee exists before they connect a wallet (UXR-22).
- On sweeps, warn when the fee is 50% or more of the value, and block when the fee is at least the value (UXR-14).

### 3.2 Reversibility

**Why.** Users expect the chargebacks and cancellations of card and bank payments
([Voskobojnikov et al.](https://doi.org/10.1145/3411764.3445407); not fetched, unverified), and wallets rarely say
otherwise ([Eskandari et al.](https://arxiv.org/abs/1802.04351)). 22% of surveyed Bitcoin users had lost money
([Krombholz et al.](https://eprints.cs.univie.ac.at/6493/1/TheOtherSideOfTheCoin_FC16preConf.pdf)).

**GhostPay response.**
- Add a mandatory "Check your payment" page before any wallet request (UXR-01).
- State that the payment cannot be cancelled or reversed, linked to the final button (UXR-02).
- Never show "Cancel payment" or "Refund" after broadcast (UXR-02).
- Never offer "Pay again" while the outcome is uncertain (UXR-09).
- Key deletion needs a typed confirmation when the backup is untested (UXR-13).

### 3.3 Asset versus network

**Why.** No peer-reviewed user study of wrong-network errors was found (see section 5), so the evidence is indirect.
Participants found "main vs. test networks" confusing ([Zhou et al.](https://arxiv.org/abs/2306.06261)). Signers rarely
check the chain ID, and network identifiers were among the hardest fields to understand
([Qin and Duan, preprint](https://arxiv.org/abs/2601.16751)). A payment request without a chain ID uses whatever
network the wallet is on ([ERC-681](https://eips.ethereum.org/EIPS/eip-681)). Showing a fiat value for testnet tokens
makes them look valuable
([MetaMask](https://support.metamask.com/stay-safe/protect-yourself/tokens-and-transactions/testnet-eth-scams/)).

**GhostPay response.**
- Bind every invoice to a chain ID, and refuse invoices that lack one (UXR-04).
- Check the wallet's chain before hand-off, and return to review if it changes during signing (UXR-04).
- Show the network name in the review summary sentence and as a badge (UXR-20).
- Take token tickers and decimals only from a list bundled with the app (UXR-11).
- Show a persistent testnet banner, never show fiat, and refuse mainnet chain IDs (UXR-03).

### 3.4 Recovery loss

**Why.**
- Backup is optional and invisible, so many users do not know whether they have one
  ([Krombholz et al.](https://eprints.cs.univie.ac.at/6493/1/TheOtherSideOfTheCoin_FC16preConf.pdf)).
- Keys are hidden from view, so users do not know what they are backing up or why
  ([Eskandari et al.](https://arxiv.org/abs/1802.04351); [Mai et al.](https://www.usenix.org/system/files/soups2020-mai.pdf)).
- A skippable backup looks unimportant, and copying a phrase by hand introduces errors
  ([Zhou et al.](https://arxiv.org/abs/2306.06261)).
- Names describe the mechanism rather than the consequence, and keeping a single copy fails
  ([Fröhlich et al. 2020](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2020dis.pdf/@@download/file/froehlich2020dis.pdf)).

**GhostPay response.**
- Backup is a step of key creation that cannot be skipped. It is tested by reopening the file and checking that the
  keys match (UXR-15).
- A truthful backup status is always visible. Invoice creation waits for a tested backup (UXR-16).
- Copy leads with the consequence, says what the backup does and does not restore, and advises two copies kept apart
  from the passphrase (UXR-17).
- Paste and password managers work in passphrase fields (UXR-18).
- The current app already gates invoicing behind a verified backup or a typed waiver
  (`apps/web/src/views/SellerKeys.tsx`, `BackupGate`). If the waiver stays, the status must say so and never read
  "tested".

### 3.5 Privacy misinterpretation

**Why.** Users mix up signing with encryption and believe they are anonymous
([Mai et al.](https://www.usenix.org/system/files/soups2020-mai.pdf);
[Krombholz et al.](https://eprints.cs.univie.ac.at/6493/1/TheOtherSideOfTheCoin_FC16preConf.pdf)). The cryptography
can be sound while behaviour re-links payments: exact amounts, quick withdrawals, and withdrawing to registered or
sender addresses ([Kappos et al.](https://arxiv.org/abs/1805.03180); [Kovács and Seres](https://arxiv.org/abs/2308.01703)).
No study of how users perceive stealth addresses specifically was found (section 5).

**GhostPay response.**
- UI copy never calls payments "anonymous", "untraceable", "fully private" or "encrypted", unless the word is negated.
  It states "GhostPay is not a mixer" (UXR-42).
- Pay and Sweep review show what is public forever and what is hidden (UXR-43).
- Sweep blocks registry and payer destinations, requires a per-sweep acknowledgment before payments are linked, and
  warns when the connected wallet is the destination (UXR-44).
- Show how long ago the payment was received, and say that waiting reduces linking "but does not make it anonymous"
  (UXR-45).
- Receipts warn that they link the payer to the payment (UXR-27).

### 3.6 Wrong authorization (wrong amount, recipient or contract)

**Why.**
- Copying values between apps by hand led 9 of 34 novices to send the wrong amount
  ([Fröhlich et al. 2021a](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2021dis2.pdf/@@download/file/froehlich2021dis2.pdf)).
- Users check only the start and end of an address, and attackers match both
  ([Tsuchiya et al.](https://arxiv.org/abs/2501.16681)).
- Signers trust familiar branding and skip the network and contract fields
  ([Qin and Duan, preprint](https://arxiv.org/abs/2601.16751)).
- Blind participants sometimes entered their own address ([Zhou et al.](https://arxiv.org/abs/2306.06261)).
- Frequent warnings stop being read
  ([Akhawe and Felt](https://research.google.com/pubs/archive/41323.pdf)).

**GhostPay response.**
- The payer never types invoice data (UXR-19).
- Addresses appear in full, in chunks, on every review screen (UXR-06).
- Lookalike destinations are detected (UXR-07), and typed sweep destinations need a random middle-group check (UXR-08).
- A "Check in your wallet" panel lists what the wallet must show, and token approvals are capped at the invoice
  amount (UXR-10).
- Invoice signature outcomes are shown with specific advice (UXR-05).
- Blocking warnings follow a strict budget (UXR-29).

### 3.7 Pending versus complete

**Why.** Wallets name states in protocol terms ("1 confirmation"). In one study a merchant showed a payment as complete
while the wallet still said pending, and when nothing was shown, users feared the payment had failed
([Fröhlich et al. 2021a](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2021dis2.pdf/@@download/file/froehlich2021dis2.pdf)).
Confirmation counts are read as people approving the payment
([Mai et al.](https://www.usenix.org/system/files/soups2020-mai.pdf)). Payment services separate "processing" from
"succeeded" ([Stripe](https://docs.stripe.com/payments/paymentintents/lifecycle)).

**GhostPay response.**
- Payer and seller views share one status model with plain-language states. "Final" comes from the RPC `finalized`
  tag. Block counts sit inside Details only. The seller sees "Paid" only at Final (UXR-23).
- An "Unknown" state means "don't pay again yet" (UXR-09).
- Scan results separate "Ready to sweep" from "Waiting for finality" (UXR-25).
- A local receipt appears only after the RPC confirms inclusion (UXR-27).

### 3.8 Onboarding abandonment

**Why.** Of 34 novices, 3 abandoned and 16 needed help
([Fröhlich et al. 2021a](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2021dis2.pdf/@@download/file/froehlich2021dis2.pdf)).
Tutorials interrupt users and are quickly forgotten
([NN/g](https://www.nngroup.com/articles/onboarding-tutorials/)). Onboarding helped where the app was complex, and
users wanted it short and tied to a real task
([Fröhlich et al. 2021b](https://www.unibw.de/usable-security-and-privacy/publikationen/pdf/froehlich2021dis1.pdf/@@download/file/froehlich2021dis1.pdf)).
Participants skipped videos and preferred short text ([Zhou et al.](https://arxiv.org/abs/2306.06261)).

**GhostPay response.**
- Home leads with at most 3 tasks and a truthful status line (UXR-48).
- Primary navigation has 4 visible destinations (UXR-46).
- Seller setup is a resumable wizard of at most 4 steps, with no carousel. The payer flow has no onboarding (UXR-50).
- Concepts are explained in one-sentence inline definitions where they first appear (UXR-51).

## 4. Where sources disagree, and what GhostPay chooses

| Topic | What the sources say | GhostPay choice | IDs |
| --- | --- | --- | --- |
| Primary buttons per view | Carbon, Fluent, GOV.UK and M3: one. Apple HIG: "one or two". ([Carbon](https://carbondesignsystem.com/components/button/usage/)) | One. | UXR-49 |
| Label capitalization | Apple HIG: title style. Fluent, Carbon and GOV.UK: sentence case. ([HIG alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)) | Sentence case (the web convention). | UXR-49 |
| Minimum target size | WCAG 2.5.8 AA: 24×24 CSS px. WCAG AAA and Apple: 44. Google: 48 dp with 8 dp spacing. ([WCAG 2.5.8](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)) | 44 px floor (already `--target-min` in `apps/web/src/styles/tokens.css`), 48 px tall Pay and Sweep primaries, 8 px gaps, 24 px as the absolute floor. | UXR-30 |
| Placeholders | GOV.UK: never, not even for examples. Carbon: never as a label. HIG: acceptable as hints. ([GOV.UK text input](https://design-system.service.gov.uk/components/text-input/)) | None. Examples go in hint text. | UXR-33 |
| Validation timing | GOV.UK: validate on submit, not on blur. Carbon: real time. Etre study reported by Wroblewski (22 participants, "indicative"; no URL recorded in the findings): on blur performed best. ([GOV.UK validation](https://design-system.service.gov.uk/patterns/validation/)) | Validate on Continue. Exception: a non-empty field that fails a deterministic format check (address checksum) may show its error on blur. Never validate while the user types. | UXR-35 |
| Disabled buttons | GOV.UK: avoid them. Carbon: disable during inline loading. HIG: an inactive Done in incomplete sheets. ([GOV.UK button](https://design-system.service.gov.uk/components/button/)) | Never disable a button because input is incomplete. Disable only while an operation runs, with a changed label. Safety blocks show a visible, linked reason or replace the control with an explanation. | UXR-35, UXR-16 |
| Initial focus in dialogs | Carbon: the primary button. APG: the least destructive action for irreversible steps. HIG: avoid a default button. ([APG dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)) | The dialog heading, never the destructive button. | UXR-37 |
| Switches | HIG treats them as first-class. GOV.UK has none among the components fetched. ([GOV.UK select](https://design-system.service.gov.uk/components/select/)) | A switch only for binary settings that take effect at once. | UXR-39 |
| Body text size | GOV.UK 19 px. HIG iOS 17 pt. M3 Body Large 16 sp. Fluent and Carbon (productive) 14 px. ([GOV.UK type scale](https://design-system.service.gov.uk/styles/type-scale/)) | 16 px minimum for body text and labels. | UXR-41 |
| Corner radius | Fluent: 4 px controls. M3: larger. Fluent's own page and its React tokens disagree. ([Fluent shapes](https://fluent2.microsoft.design/shapes)) | Keep the existing role tokens. | UXR-56 |
| When to force a backup | bitcoin.design: prompt at first use, then remind once funds arrive. Zhou and Krombholz: an optional backup leads to loss. ([bitcoin.design backup](https://bitcoin.design/guide/daily-spending-wallet/backup-and-recovery/landing-page/); [Zhou et al.](https://arxiv.org/abs/2306.06261)) | A payment can arrive as soon as an invoice is shared, so invoice creation waits for a tested backup. Researchers differed on gating at "saved" or "tested"; "tested" is chosen. | UXR-15, UXR-16 |
| Address check challenge | Zhou: re-type the last four characters. Tsuchiya: attackers match the prefix and suffix. ([Tsuchiya et al.](https://arxiv.org/abs/2501.16681)) | Full display, plus re-typing a random middle group. | UXR-06, UXR-08 |
| Sweeping to known addresses | Kovács and Seres: never allow withdrawal to a registrant address or address reuse. Umbra warns and lets the user proceed. ([Kovács and Seres](https://arxiv.org/abs/2308.01703); [ethbeat](https://ethbeat.org/privacy/projects/umbra)) | Block registry and payer destinations. Reuse and consolidation need a per-sweep acknowledgment. The connected wallet gets a warning only. | UXR-44 |
| Defaults vs no preselection | Defaults strongly steer choices, so make them protective ([Jachimowicz et al.](https://www.cambridge.org/core/product/67AF6972CFB52698A60B6BD94B70C2C0/core-reader)). GOV.UK: do not preselect radios ([GOV.UK select](https://design-system.service.gov.uk/components/select/)). | Protective defaults for expiry, fee tier and sweep mode. If only one network or token exists, show it as fixed text. If there are several, preselect none. | UXR-53, UXR-39 |
| Confirmation counts | A design-systems finding proposed "k of K confirmations". Mai et al. found counts read as approvers. ([Mai et al.](https://www.usenix.org/system/files/soups2020-mai.pdf)) | Final comes from the RPC `finalized` tag. Counts appear in Details only. | UXR-23 |
| Varying warnings | Vance et al. varied warnings with motion (jiggle, zoom). WCAG 2.3.3 and HIG ask to honour reduced motion. ([Vance et al.](https://www.cl.cam.ac.uk/events/shb/2017/vance1.pdf); [Carbon motion](https://carbondesignsystem.com/elements/motion/overview/)) | Vary content, icon and colour, not motion. | UXR-29, UXR-40 |
| Number of nav items | One researcher proposed 4, another 5. NN/g: show top-level links on mobile if there are 4 or fewer. ([NN/g](https://www.nngroup.com/articles/hamburger-menus/)) | 4. | UXR-46 |
| Fees in fiat | Fröhlich: express cost in fiat or as a percentage. MetaMask: fiat display makes test tokens look valuable. ([MetaMask](https://support.metamask.com/stay-safe/protect-yourself/tokens-and-transactions/testnet-eth-scams/)) | Percentage of the amount. Never fiat. | UXR-21, UXR-03 |
| Hick's law | Often cited to justify fewer choices. Liu et al. argue it is misapplied. ([Liu et al.](https://doi.org/10.1145/3313831.3376878); not fetched, unverified) | Not used as a justification. The structure is validated by tree test. | UXR-47 |

## 5. Evidence limitations

**Method.**

- This is AI desk research with no participants. The findings come from other products and populations: Bitcoin and
  mobile wallet users, government services, e-commerce. None comes from GhostPay users.
- Several crypto studies use small or self-selected samples: Mai N=29, Fröhlich n=34, 16 and 10, Zhou N=18, and the
  Krombholz survey sample was self-selected.
- Acceptance thresholds marked "project choice" are engineering targets, not research results. They include 80% task
  success, 4 of 5 comprehension, 5 participants, 24 px danger spacing, help text of 3 sentences or fewer, 2 evaluators,
  10 s Undo persistence, the QR size, the 300 ms motion cap, the payer fee-ratio threshold, the sweep timing window and
  the block-when-fee-is-at-least-the-value rule.

**Not fetched or only partly read (treat as unverified).**

- Voskobojnikov et al., CHI 2021 ([DOI](https://doi.org/10.1145/3411764.3445407)): the ACM page returned 403, and only
  an abstract was read through the Semantic Scholar API. Its specific recommendations were not read.
- Liu et al., CHI 2020, on Hick's law ([DOI](https://doi.org/10.1145/3313831.3376878)): known only from search
  snippets. The NN/g 2009 short-term-memory article in the same finding was reported as read, but the finding as a
  whole is marked not fetched.
- Mai et al., SOUPS 2020: one researcher read only the abstract
  ([USENIX page](https://www.usenix.org/conference/soups2020/presentation/mai)). Another read the full PDF
  ([PDF](https://www.usenix.org/system/files/soups2020-mai.pdf)). The detailed claims here come from the full-PDF
  reading. One recommendation sentence was cut off during extraction and is not used.
- Parhi et al., MobileHCI 2006 (9.2 mm and 9.6 mm thumb targets): abstract only
  ([Microsoft Research](https://www.microsoft.com/en-us/research/?p=155150)).
- Anderson et al., CHI 2015, on polymorphic warnings: not fetched. Its sample sizes come from snippets. The verified
  CHI 2017 follow-up by Vance et al. is used instead.
- Scheibehenne et al. 2010 (choice overload) and Danziger et al. 2011 (decision fatigue): known only from snippets, and
  disputed. They are not relied on.
- Proctor and Schneider 2018, Hick 1952, Hyman 1953, the Mejtoft et al. skeleton-screen study, the University of
  Nebraska-Lincoln progress-bar study, Myers 1985, Sweller's cognitive-load papers, the original heuristics papers, and
  NN/g's guidance on evaluator numbers: not fetched.
- m3.material.io pages render with JavaScript and could not be read. M3 facts come from Android and Material
  implementation docs. M3 guidance on dark-theme tonal elevation and bottom sheets is unverified.
- Apple HIG tab bars: one researcher reports it was not fetched. Another quotes it, but no URL was recorded. Treat
  HIG tab-bar claims as unverified; the navigation decision rests on NN/g and Android sources.
- The EIP-1193 specification was not fetched. The provider error codes in UXR-28 must be checked against it.
- The NN/g placeholder article (Sherwin 2014) and the Wroblewski/Etre inline-validation article are cited by name
  only. No URL was recorded, and neither reports full methods.
- Also not fetched: the ConsenSys wallet usability report, the full ECC UX checklist, Revolut's and UK Finance's CoP
  pages, Cash App's pending-payment page, the Almutairi and Al-Megren hardware-wallet study, the bitcoin.design
  onboarding backup page, and any bitcoin.design page on address truncation. None of them is used.
- The l2beat.com Umbra page redirected to ethbeat.org, and the rebrand could not be confirmed independently.

**Preprints and weak figures.**

- Qin and Duan 2026 ([arXiv 2601.16751](https://arxiv.org/abs/2601.16751)) is a preprint and is internally
  inconsistent on task labels and completion times.
- Guan and Li 2025 ([arXiv](https://arxiv.org/html/2508.12107v1)) is a preprint and a measurement study without
  participants.
- Chen et al. 2026 (arXiv 2602.18834) is a preprint with no URL recorded. It is not used.
- Monzo's "55% more fraud" figure is self-reported with no method or baseline
  ([Monzo](https://monzo.com/blog/take-five-stop-challenge-protect)).
- Baymard's sample and method are behind a paywall ([Baymard](https://baymard.com/blog/cart-abandonment-rate-statistics)).
- The GOV.UK Pay research does not report its participant count
  ([GOV.UK Pay blog](https://governmentasaplatform.blog.gov.uk/2016/04/21/trust-online-payments)).
- GOV.UK's research on select menus is qualitative and publishes no numbers.
- Krombholz et al. report both 22% (lost money) and 22.5% (lost bitcoins or keys), both self-reported.

**Missing evidence.**

- No peer-reviewed study of wrong-network (asset versus network) errors was found. That section rests on indirect
  evidence.
- No study of how users perceive stealth-address privacy was found. Stealth-privacy evidence comes from on-chain
  measurement only.
- No peer-reviewed study from 2023 to 2025 of how users store seed or backup material was found.
- The roughly 15-minute finality figure applies to Ethereum mainnet. No source gives finality timing for testnets, so
  GhostPay must not state a testnet finality time without measuring it.
- `inputmode="decimal"` for token amounts goes beyond GOV.UK, which covers whole numbers only.
- Whether system fonts provide tabular and slashed-zero glyphs on every OS was not verified.
- WCAG 2.4.13 (AAA) focus-appearance details and the GOV.UK focus colour value were not verified.

**Citation corrections made by the researchers.**

- The accessible-wallet paper by Zhou et al. appeared at SOUPS 2023, not 2024.
- Eskandari et al. is a USEC 2015 workshop paper (posted to arXiv in 2018). It is an expert walkthrough, not a user
  study.

**Dates.** Some fetched pages carry late-2026 dates: Baymard is dated 28 Oct 2026, the NN/g confirmation-dialog
article was last reviewed in Aug 2026, and the ethbeat ratings are from 2026. These are recorded as the researchers
reported them.
