# #761 test donor qualification review — 2026-12-01

Recommendation: recover the single test file into the parent's qualified consolidation candidate and run native tests there. This is a source recommendation; this worker did not execute Vitest, build or lint.

Exact source head: be1eb6cf0e2b097f6430c83bfcc3dc3ce5045764.
Path: apps/web/src/components/PrivacyControls.donor300.test.tsx.
Blob: 7425cbe3842903fba5ffb57f446c6d77f1165337.
123 lines; suite "quick-hide donor #300 on the mounted PrivacyControls"; five ordinary cases plus one nine-case parameter table =14 cases.
File absent from main0934ea094cb1db90293b74d2d1e9d9324e09a883.

Production dependency blobs are identical at donor and pinned main:
- apps/web/src/components/PrivacyControls.tsx:69e42c41efc77cfa9452ba71abcaf762a7c4b9f1
- apps/web/src/components/SensitiveContent.tsx:f9c14f85b3aac1f599b5f04a6da6b54559d777ef
- apps/web/src/lib/privacyMode.tsx:88e9c67dbd25bc09686ced6757e02c250a6c6dc0

Existing pinned-main coverage reviewed:
- AppShell.masking.test.tsx blob52844cb5a3ea574408f68b300b33b871f17ec9b3: normal masking and explicit reveal, draft retention, ordinary and macOS physical-key shortcut, unchanged preference, navigation/lock revocation, wallet concealment and tag-vault behavior.
- SensitiveContent.test.tsx blob4368ede7b108b553d208412209ba8121b0fd86c3:500 mask flips, neutral focus, exact same input node/draft restoration, nested masking.
- privacyMode.test.tsx blob28613d28ee60fc51dc9f56f02d8a35ec10c6d08e: persisted preference, fail-closed values/storage, reveal deadlines/revocation/scope and clock model.

Additional observable assertions in donor, compared with those existing files:
1. Accessible aria-keyshortcuts advertisement while revealed.
2. Consumed/defaultPrevented shortcut event when enabled; repeated shortcut never reveals.
3. Disabled mode leaves shortcut unconsumed and draft visible.
4. Nine ignored key combinations covering missing modifiers, other keys, Ctrl/Meta, composing and repeated keydown; defaultPrevented stays false and draft remains.
5. Already-prevented keydown does not hide.
6. Listener removal when controls unmount or mode disables, and reattachment on remount.
7. Full shell shortcut from focused memo removes the live node, focuses Privacy mode switch, preserves preference bytes and seller public-session identity, and explicit reveal restores the same memo node/value.

Basic hiding, retained draft and preference invariance overlap existing coverage. The additional event-handling/lifecycle assertions justify recovery without changing production behavior.

Ownership/overlap coverage: pinned-main ACTIVE_WORK has no PrivacyControls.donor300, quick-hide donor or QUICK_HIDE_300_DISPOSITION entry. #761 itself owns this new test, additive claim and handoff. Fresh targeted complete file lists: #76663 files (PrivacyControls.tsx production file only), #8154 files (none of these paths), #818149 files over2 pages (none of these paths). No direct overlap on donor test file among these active compositions. #766's production-file ownership remains active and untouched by this test-only recovery. The earlier196 metadata census is not a complete all-PR filename census; no broader ownership clearance is asserted. Source heads and combined-candidate tests should be refreshed by parent at integration.

No source/ref/PR mutation, implementation work, security scan, pipeline work or native audit occurred.
