# GhostPay web design system (beta)

Status: implemented in part on branch `nodata/admiring-gates-20nxnd` (2026-12-16). Each section says what ships in code
and what is a rule for later work. The visual identity stays CDL: dark by default, warm orange accent in dark mode,
petrol accent in light mode, plain sans-serif type. Evidence behind the rules is in `UX_RESEARCH_REPORT.md` and
`REQUIREMENTS_MATRIX.md`; the before state is in `HEURISTIC_AUDIT_BASELINE.md`.

Labels used below:
- **Shipped**: in code on this branch and covered by a test named in the section.
- **Rule**: a guideline for future screens. Nothing enforces it yet.

## 1. Tokens

Source: `apps/web/src/styles/tokens.css` (imported first by `app.css`) on top of the existing CDL palette in
`apps/web/public/appearance.css`. Colours use CSS `light-dark()`, so one variable serves both themes; the
`data-theme` setting picks the scheme. Every `light-dark()` value lives in `appearance.css`, which is served as is:
the production CSS minifier rewrites `light-dark()` in bundled CSS into a polyfill that needs a `color-scheme` declared
in the same bundle, and the rewritten tokens resolved to nothing (found by the axe check on Scan; the contrast test now
fails if `light-dark()` appears in bundled CSS, and the layout e2e checks two built colours). Test: `apps/web/src/styles/tokens.contrast.test.ts` (58 cases).

### 1.1 Colour roles (Shipped)

| Role | Token | Light | Dark | Use |
|---|---|---|---|---|
| Page background | `--bg` | #f7f8fa | #0E1116 | Page |
| Surface | `--surface` | #fff | #171B22 | Cards, panels, inputs |
| Raised surface | `--surface-raised` | #fff | #1b2029 | Reserved for menus and dialogs |
| Sunken surface | `--surface-sunken` | #eef1f4 | #12161c | Reserved for code and wells |
| Text | `--text` | #14171c | #E6E8EC | Body text |
| Secondary text | `--muted` | #4a5260 | #A8B2BC | Hints, captions |
| Control border | `--border` | #667685 | #667685 | Inputs and secondary buttons (non-text 3:1) |
| Decorative border | `--border-subtle` | #cfd6de | #2b323d | Card and panel edges only, never the only cue |
| Primary action | `--color-action-primary` | #005e75 | #E8532A | One primary button per task area |
| On primary | `--color-on-action-primary` | #fff | #0E1116 | Primary button text |
| Primary hover | `--color-action-primary-hover` | #004a5d | #f06a44 | Hover state |
| Danger | `--color-action-danger` | #a4161a | #ff7b8c | Destructive actions and errors |
| Success | `--ok` | #1b6b35 | #7BC96F | Verified states only |
| Warning surface | `--warn-bg` / `--warn-border` | #fff4d6 / #805300 | #2a2106 / #ffcf5e | Warnings |
| Focus ring | `--focus` | #005e75 | #fff | 3 px outline, 2 px offset |
| Test badge | `--badge-test-bg` / `--badge-test-text` | #fff4d6 / #5c3b00 | #2a2106 / #ffcf5e | "Testnet only" |

Contrast floor, checked by the test in both schemes: text pairs at least 4.5:1, control borders, focus ring and
state indicators at least 3:1 (WCAG 2.2 SC 1.4.3, 1.4.11). Colour never carries a state alone: every status badge
has a text label and a glyph that screen readers skip (`aria-hidden`).

### 1.2 Type (Shipped)

Body 1 rem (16 px by default), line height 1.5. Scale: `--font-size-xs` 13 px, `sm` 14 px, `md` 16 px, `lg` 18 px,
`xl` 22 px, `2xl` 26 px. Weights 500 and 600 only. Hints use `sm`; nothing user-facing uses `xs` except badges.
Sizes are in rem, so the browser text-size setting scales them (WCAG 1.4.4). Line length is capped at `--measure`
(70ch) for prose.

### 1.3 Space, size, radius, elevation, motion (Shipped)

- Space: 4 px base (`--space-1` to `--space-10` = 4, 8, 12, 16, 20, 24, 32, 40).
- Targets: `--target-min` 44 px; controls 44 px high, large primary 48 px (WCAG 2.5.8 asks 24 px; 44 px follows
  Apple HIG and Material).
- Radius: 6 (small chips), 8 (controls), 12 (cards and panels), 16 (dialogs), pill (badges).
- Elevation: 0 to 3. Cards and panels use level 1. Levels 2 and 3 are reserved for menus and dialogs.
- Motion: 120 ms for state changes, 200 ms for larger moves, standard easing. `prefers-reduced-motion: reduce`
  removes transitions and the button press offset (tested in `e2e/ux-home-layout.spec.ts`).

## 2. Controls

### 2.1 Buttons (Shipped classes, Rule for use)

| Class | Look | Use |
|---|---|---|
| `.btn.btn-primary` | Filled accent | The one next step of a task area: "Create an invoice", "Download encrypted keystore" |
| `.btn` / `.btn-secondary` | Outlined | Other actions |
| `.btn.btn-danger` | Danger text and border, tinted on hover | Delete, wipe, forget. Always confirmed |
| `.btn-lg` | 48 px | Primary task on Home |
| `.link-btn` | Underlined text | Navigation inside text, never a commit action |

Rules:
1. Name the result, not the gesture: "Review payment", "Download encrypted keystore", "Find payments". Never "OK",
   "Submit" or "Continue" alone.
2. At most one primary button per view. On Home exactly one, chosen by state: "Set up payment keys" without keys,
   "Manage keys and backup" while the backup needs action, otherwise "Create an invoice" (UXR-48, tested in
   `views/Home.test.tsx`). Destructive actions are never primary and never the default.
3. Disabled buttons say why in adjacent text, or stay enabled and explain on press.
4. Busy buttons keep their width and add a status message in a live region; they do not swap the label for a spinner.

### 2.2 Choosing a control (Rule)

| Need | Use | Avoid |
|---|---|---|
| 2 to 5 exclusive options, all worth seeing | Radio group | Select |
| 6 or more options, or a long list | Native `<select>`; a searchable list above about 15 | Radios |
| A setting that applies at once | Checkbox (switch look is optional) | A switch that needs Save |
| Several view modes of one panel | Segmented buttons (`aria-pressed`) | Tabs that change data |
| An amount | Text input with `inputmode="decimal"`, unit shown, exact value echoed | Slider, stepper |
| An address or key | Single-line input, monospace, paste allowed, checksum check on blur | Multi-line box |
| Something optional and rarely needed | `<details>` with a descriptive summary | Hiding fees, limits, backup or irreversibility |

Labels are persistent `<label>` elements, never placeholders. Help text sits under the label and is joined with
`aria-describedby`. Errors appear next to the field and in the form's summary, say what happened and what to do,
and move focus to the first invalid field on submit.

### 2.3 Disclosure (Shipped)

Every `<summary>` shows an open/closed chevron drawn in CSS (empty `content`, so accessible names are unchanged), and
the chevron mirrors in RTL. Material facts are never inside a closed disclosure: fees, the testnet limitation, backup
requirements, privacy limits and irreversible effects stay visible. Disclosures hold detail: per-chain addresses and
advanced options. The release hash check stays visible on Home because users verify the build with it.

## 3. Status and asynchronous states

### 3.1 Badges (Shipped)

`.status-badge[data-tone=ok|warn|neutral]` with text and a glyph: ✔ ok, ⚠ warn, ○ or ● neutral. Tones never upgrade a
state: "ok" is used only for a state the code has verified.

### 3.2 Custody status on Home (Shipped)

`SetupStatus` maps `lib/session.ts` evidence to six states and nothing else (`setupState`, tested in
`views/Home.test.tsx`):

| Evidence | Shown | Tone |
|---|---|---|
| No keys in this tab | "Not set up in this tab" | neutral |
| Keys, no copy | "Backup required" (+ waiver note if typed) | warn |
| Copy lacks the signing key | "Signing key not backed up" | warn |
| Keystore downloaded, not reopened | "Backup saved, not verified" | warn |
| Downloaded copy reopened and matched | "Backup verified" | ok |
| Keys without a custody summary | "Keys loaded in this tab" | neutral |

"Backup exported", "verification pending", "outdated" and "failed" are not separate states in the code; they are not
shown. If recovery owners add them to `SessionBackup`, add a row here and a case to `setupState`.

### 3.3 Payment states (Rule, mapped to existing code)

The existing Pay view already avoids early success. The rule for any new payment surface:

| User-facing state | Evidence in code | Words |
|---|---|---|
| Idle | `Phase` `input` | none |
| Reviewing | `review`, `ready`, `prepared` | "Review payment" |
| Awaiting wallet | `TransactionPhase` `awaiting-authorization` | "Confirm in your wallet" |
| Submitted | hash returned, no receipt | "Sent to the network, not yet confirmed" |
| Included | receipt matches preview | "Included in a block, not necessarily final yet" |
| Failed | receipt reverted, or wallet error before a hash | say which; say whether money moved |
| Unknown | `broadcast-unknown`, `verification-incomplete` | "We could not confirm what happened"; offer a re-check; block a second send |
| Canceled | user rejection before a hash | "Canceled in your wallet. Nothing was sent." |

Never show "Paid", "Complete" or a success tone before the code has a matching receipt. `confirmed`, `replaced` and
`reorganized` are declared but not emitted (see `JOURNEYS_AND_IA.md` §5.1); do not display them until code emits them.

### 3.4 Review screen content (Rule)

Before the wallet is asked, show in this order: amount and asset (exact, with unit); recipient type ("one-time stealth
address", not a raw address alone); network with the testnet note; GhostPay fee and network fee as separate lines;
total; invoice expiry; what the privacy feature does and does not hide; that the payment cannot be reversed; then the
primary action. The existing Pay review covers most of these; HA-18 and HA-15 in the baseline audit list the gaps.

### 3.5 A view that is still loading or failed to load (Shipped, `src/viewLoader.tsx`)

- Loading: a panel with "Loading this page…" in a `role="status"` region. It reserves 70% of the viewport height so the
  footer does not jump when the view arrives.
- Failed (the file failed, or had not arrived after 30 s): an error notice "This page could not be loaded" that says
  nothing on the page has run and that the failed load did not change the tab's keys or work, with one primary button,
  "Try again". No error text, file name or URL is shown or logged.
- Focus: "Try again" moves focus to the panel, which stays mounted while the new attempt runs; when the view arrives,
  focus moves to `<main>`, as navigation does.
- A loaded view renders at once on later visits; there is no spinner and no artificial delay.

## 4. Messages

### 4.1 Error messages (Rule)

1. Say what happened in plain words, then what to do. One sentence each.
2. Say whether money moved or a key changed. If unknown, say so.
3. No stack traces, RPC payloads, error codes alone or internal names. Put technical detail in a "Details" disclosure
   only when the user can act on it (for example, an RPC host to change).
4. Do not blame: "This file is not a GhostPay keystore", not "Invalid input".
5. Errors use `role="alert"` once; field errors use `aria-invalid` and `aria-describedby`.

### 4.2 Recovery presentation (Shipped in part, Rule for the rest)

- Shipped: `BackupChecklist` on Seller keys lists the two required steps (download, then reopen to verify) above the
  meta-address and the waiver. Each step has text status ("Done", "Next step", "Not started"), `aria-current="step"`
  on the current step and a button that moves focus to that form. The waiver, `BackupGate` and every check in
  `lib/session.ts` are unchanged (`components/BackupChecklist.test.tsx`).
- Shipped: Home shows the custody state (3.2) and keeps the existing shell warnings.
- Rule: say what is lost and that GhostPay cannot recover it, in the first screen that creates keys. Never call a
  download "backed up" before it is verified. Never shorten or hide the waiver phrase.

## 5. Layout and responsive behaviour (Shipped)

- Content column up to 62 rem; prose up to 70ch.
- Navigation: all nine entries stay visible. Below 640 px they form a three-column grid of compact buttons; at 640 px
  and wider they form a wrapping row. At 1024 px and wider that is one row with Inter-like system fonts (952 of 960 px
  used) and two rows with wider fonts such as DejaVu Sans, the Linux default; the test allows at most two. The current page has `aria-current="page"`, a
  tint, a border and an accent bar, so it does not rely on colour alone.
- Header: brand row with the "Testnet only" badge (shown only when every enabled chain is a test network), tagline,
  then privacy controls and Lock.
- Home: two task cards side by side when the column fits two 17 rem cards (auto-fit grid), stacked below that.
- Checks at 320, 375, 390, 768, 1024, 1440 and 1920 px in light and dark: no horizontal scroll, no control smaller than
  44 px (text links and 22 px checkboxes excepted), heading position limits (`e2e/ux-home-layout.spec.ts`).

## 6. Accessibility requirements (Shipped checks, Rule for new screens)

WCAG 2.2 AA. Every screen: one `h2` per view, landmarks, a skip link, visible 3 px focus, keyboard order that follows
reading order, no information by colour alone, 44 px targets, text resizable to 200 % without loss, reflow at 320 px,
reduced motion respected. axe-core runs on Home at 320 and 1440 px with no keys, with a backup warning and with every
disclosure open. Screen-reader passes (NVDA, VoiceOver) have not been run.

## 7. Design decision records

| ID | Decision | Why | Evidence kind | Alternatives rejected |
|---|---|---|---|---|
| DDR-01 | Home leads with two tasks ("Get paid", "Pay") | Users come with one of two goals; NN/g task-based IA | Convention + heuristic audit HA-01/02 | Feature list Home (baseline) |
| DDR-02 | Keep all nine nav entries visible; compact grid on phones | Hidden navigation lowers discoverability (NN/g study); 38 e2e specs select nav by name | Empirical (NN/g) + engineering | Hamburger menu; renaming entries |
| DDR-03 | Show only custody states the code evidences | Mission rule; trust | Requirement | Six-state list from the brief including "outdated" and "failed" |
| DDR-04 | Fees and testnet limits visible on Home; addresses in a disclosure | Progressive disclosure must not hide material facts | Convention (GOV.UK, NN/g) + requirement | Fees only on About |
| DDR-05 | Backup checklist above the waiver, waiver unchanged | Waiver was seen before the backup form (HA-09/10) | Heuristic audit | Moving or removing the waiver (recovery owners' area) |
| DDR-06 | Tokens on top of the CDL palette, not a new palette | Preserve identity; no approval for a rebrand | Requirement | New palette |
| DDR-07 | 44 px targets | HIG/M3 convention, exceeds WCAG 2.5.8 | Convention | 24 px minimum |
| DDR-08 | No lazy loading of views in the first change (superseded by DDR-09) | Large `AppShell` overlap with open PRs; release hash check covers only the entry script | Engineering | Route-level code splitting (owner decision, see `QUALIFICATION.md`) |
| DDR-09 | Core views load after Home, all of them, in one fixed order for every visit (owner decision 2026-12-16) | Throttled-mobile LCP missed 2.5 s; loading only the view a user opens would tell the host which views each visitor uses | Lab A/B (`QUALIFICATION.md` section 4) + privacy requirement | On-demand loading per view; loading the opened view first; `<link rel=modulepreload>` for Pay in `index.html` (adds its bytes to Home's critical path) |

## 8. Research traceability

Rows of `REQUIREMENTS_MATRIX.md` and what this change does with them. "Partial" says what is missing.

| Row | Status here | Notes |
|---|---|---|
| UXR-30 targets | Partial | 44 px floor on Home and shell; 48 px Pay and Sweep primaries not changed (views owned by open PRs) |
| UXR-31 focus | Partial | 3 px ring, 3:1 tested; two-colour ring and `scroll-padding` not done |
| UXR-32 paired colour roles | Done for tokens | Both themes tested; `prefers-contrast: more` variant not done |
| UXR-40 motion | Done | Reduced motion removes transitions, including pseudo-elements |
| UXR-41 type | Done for tokens | 16 px body, 14 px hints; review amounts are in the Pay view (not changed) |
| UXR-48 task-first Home | Done, one deviation | 2 tasks, one state-chosen primary, truthful status. The release hash stays visible: the app spec and two e2e specs require it (DDR-04) |
| UXR-49 button tiers | Done | Primary, secondary, tertiary, danger classes |
| UXR-54 to 56 scales | Partial | 4 px spacing, radius and elevation scales; `--space-12/16` and dark tonal levels not added |
| UXR-15 to 17 recovery | Partial | Checklist above the waiver, consequence wording, truthful Home status. Gating invoices on a tested backup (UXR-16) and "tested on {date}" or "out of date" states need recovery-owner work: the session model has no such fields |
| UXR-03 network banner | Partial | "Testnet only" badge in the header when every enabled chain is a testnet; no per-view active-network banner |
| UXR-42 privacy words | Kept | Home copy keeps the limits and uses no absolute privacy claims |
| UXR-46, 47 navigation | Not done (owner decision) | Four grouped destinations would rename and regroup views that 38 e2e specs and many open PRs address by name (DDR-02) |
| UXR-01, 02, 04 to 11, 13, 14, 19 to 29, 43 to 45 | Not done here | Pay, Scan, Sweep and Seller-keys flows are owned by open PRs (see `BETA_FEATURE_MATRIX.md`); these rows are the backlog for those owners |
| UXR-33 to 39, 50 to 53 | Not done here | Form, dialog and wizard patterns for the flow views; same reason |
| UXR-57 release gate | Not done | Process decision for the owner |

