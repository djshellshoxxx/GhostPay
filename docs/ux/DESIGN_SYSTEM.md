# Web design system

The browser beta uses [semantic tokens](../../apps/web/src/styles/tokens.css) for colour, type, spacing, shape and motion. Keep raw palette values in [appearance.css](../../apps/web/public/appearance.css) so the browser can resolve `light-dark()` directly. Pair status colours with text. The [contrast tests](../../apps/web/src/styles/tokens.contrast.test.ts) check both themes.

## Home

[Home](../../apps/web/src/views/Home.tsx) puts Get paid and Pay first. [SetupStatus](../../apps/web/src/components/SetupStatus.tsx) selects the primary action using the current session. A new seller starts with key setup. A seller with an incomplete or unverified copy gets a shortcut to manage keys and backup. Otherwise a seller with loaded keys can create an invoice. Keep the privacy limits, fees and release check visible.

[Home tests](../../apps/web/src/views/Home.test.tsx) cover the task choices and backup states. The original [UXR-48 proposal](https://github.com/djshellshoxxx/GhostPay/blob/05c14409be4335e1f21e02e3f3ab5ff050292d6f/docs/ux/REQUIREMENTS_MATRIX.md#L80) explains the single primary action.

## Backup checklist

[BackupChecklist](../../apps/web/src/components/BackupChecklist.tsx) shows two steps before the waiver. Download the encrypted keystore, then reopen it to verify the copy. A download alone leaves the copy unverified. Typing a waiver does not complete the checklist.

[Checklist tests](../../apps/web/src/components/BackupChecklist.test.tsx) cover step order, focus and status. The [HA-09 and HA-10 findings](https://github.com/djshellshoxxx/GhostPay/blob/05c14409be4335e1f21e02e3f3ab5ff050292d6f/docs/ux/HEURISTIC_AUDIT_BASELINE.md#L70-L71) explain the order.

## Qualification

The [Home browser tests](../../apps/web/e2e/ux-home-layout.spec.ts) cover reflow at 320–1920 CSS pixels, keyboard navigation, reduced motion, theme colours and automated accessibility checks. Chromium viewport emulation leaves physical devices and assistive technology to separate qualification.

[PR #1014](https://github.com/djshellshoxxx/GhostPay/pull/1014) preserves the [original design notes](https://github.com/djshellshoxxx/GhostPay/blob/05c14409be4335e1f21e02e3f3ab5ff050292d6f/docs/ux/DESIGN_SYSTEM.md) and [lab results](https://github.com/djshellshoxxx/GhostPay/blob/05c14409be4335e1f21e02e3f3ab5ff050292d6f/docs/ux/QUALIFICATION.md). Those measurements apply only to the build tested there.
