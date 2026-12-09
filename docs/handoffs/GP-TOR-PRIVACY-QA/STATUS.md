# GP-TOR-PRIVACY-QA status

- **Updated:** 2026-12-09.
- **Lane:** PR #916 (draft), branch `nodata/vibrant-volta-lwbndz`.
- **Base:** main `b40f2eca`, with main `1366f40c` merged.
- **Final harness commit:** `363fe3fb`.
- **Scope:**
  - This is qualification and evidence only. It changes no application, networking, wallet, recovery, scanner, vault or
    privacy-profile code, no workflow and no dependency.
  - Nothing here is a professional audit. Nothing claims anonymity or resistance to fingerprinting or transaction tracing.

| Milestone | Status | Result |
|---|---|---|
| A Evidence reconciliation | DONE | [REQUIREMENTS.md](REQUIREMENTS.md): 62 existing evidence items, 10 owner decisions. Lane-case IDs checked by `check-requirement-ids.mjs`. |
| B Tor Browser qualification | DONE | Tor Browser 16.0.4. Standard and Safer: 20 PASS / 1 FAIL (TB-QR-IMAGE, a compatibility finding). Safest: app not runnable (no JavaScript). Onion and HTTPS origins are identical. |
| C Network privacy and consent | DONE | In every Tor Browser session: 0 off-origin app connections, 0 direct connections, 0 local DNS lookups. RPC only after the explicit Test. Positive controls detect the direct-connection and DNS mutations. |
| D Static hosting and browser security | DONE | Artifact audit: 0 FAIL, lean and full. Review findings PRIV-UI-03, BSB-04 and BSB-05 routed. |
| E Browser compatibility | DONE, with BLOCKED rows | Tor Browser, Firefox ESR 153.9.0 and Chromium 158 were run. WebKit and physical devices are BLOCKED locally; WebKit has existing emulated evidence. |
| F I2P assessment | DONE (bounded) | [I2P_ASSESSMENT.md](I2P_ASSESSMENT.md). Runtime I2P network NOT RUN by design. A Firefox DNS lookup was escalated and attributed to the browser, not the app. |
| G Fuzz | DONE | 215,001 seeded cases, every campaign at or above its budget. TORQA-1 (low) found and routed. |
| H Stress | DONE | 10,000 model operations. Native: 7/7 steps PASS, including 10 Tor Browser cycles. |
| I Independent review | DONE | 25 findings: 17 confirmed, 8 rejected after skeptic votes. Lane-evidence findings are fixed. Application findings are routed to their owners. |

## Findings that need owners

Full list: [NETWORK_FINDINGS.md](NETWORK_FINDINGS.md).

- **STOR-TOR-VAULT-01 (medium; reachable in the shipped Pages build)**
  - A vault kept only in browser storage counts as a "verified" backup.
  - The idle lock then disposes the keys.
  - Tor Browser is always in private browsing, so the vault is gone when the session ends.
  - Routed to #886 and #914.
- **NET-01, NET-02, NET-03 (low; not reachable in the lean build).** A scan can still contact a revoked route during opening or
  retries. Routed to #886.
- **PRIV-DOC-01, PRIV-UI-03, BSB-01, BSB-04 (low/info, docs and Pages).** No owner PR exists. These go to the coordinators.
- **TB-F1 (Tor Browser image QR import), BSB-05.** Routed to #890.
- **TORQA-1.** Routed to #894.
- **Owner decisions OD-1 to OD-10.**
  - OD-1 is the most urgent: consolidation draft #906 merges #835's GhostPay-operated onion service, which conflicts with the
    2026-12-09 Tor scope clarification.

## Checks

- Harness unit tests: 144/144 pass.
- `apps/web` torqa suite: run in the affected checks; results in the lane PR.
- Secret scan: clean.
- Affected checks and hosted CI on the final head: recorded in the PR #916 body when they complete.
