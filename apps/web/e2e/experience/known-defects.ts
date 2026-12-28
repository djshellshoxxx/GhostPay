import { test } from '@playwright/test';

/*
 * Defects these runs found in files that another change was holding at the time, so they could not be fixed here.
 *
 * Each step that shows one is wrapped in heldDefect(). The rest of its test still counts, the defect is written into the
 * report as an annotation, and the step fails as soon as the defect is gone, so an entry cannot outlive its fix: delete
 * the entry and the wrapper together. A test with such an annotation is a finding, not a pass.
 */
export const KNOWN = {
  'pay-focus': 'views/Pay.tsx: keyboard focus falls back to the page after Continue, Connect and Prepare payment',
  'pay-result-view': 'views/Pay.tsx: after the wallet answers, the result is outside the visible part of the page',
  'pay-no-wallet': 'locales pay.noWallet: says to reload, but a reload drops the invoice',
  'pay-unlock-reading': 'views/Pay.tsx: a protected invoice says "Reading invoice…" while it waits for the passphrase',
  'pay-rpc-text': 'views/Pay.tsx: an unreachable RPC is reported as a code, without naming the provider or Settings',
  'first-screen-320': 'components/AppShell.tsx and scripts/pages: at 320 px the banner and header fill the first screen, so the message is below it',
  'scan-focus': 'views/Scan.tsx: keyboard focus falls back to the page after Start scan',
  'sweep-focus': 'views/Sweep.tsx: keyboard focus falls back to the page after the review and after signing',
  'sweep-silent': 'views/Sweep.tsx: a balance that was read and an opened review are not announced',
  'sweep-reason': 'views/Sweep.tsx: the disabled review button does not say that the balance has to be read first',
  'create-chain': 'lib/defaultServices.ts: a new invoice starts on a network without a deployment in this build',
  'create-line-name': 'lib/errors.ts: the field path of a refused description is dropped, so the message does not name the line',
  'arabic-english': 'i18n/context.tsx and scripts/pages/build-pages.sh: text that falls back to English, and the English mirror banner, are not marked lang="en"',
  'pages-banner': 'scripts/pages/build-pages.sh: the mirror banner and the skip link are outside every landmark',
} as const;
export type KnownDefect = keyof typeof KNOWN;

/** Runs a step that states the correct behaviour. While the defect is known, it must fail, and is reported as a defect. */
export async function heldDefect(id: KnownDefect, step: () => Promise<void> | void, affected = true): Promise<void> {
  if (!affected) { await step(); return; }
  try {
    await step();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A missing element or a closed page is some other failure, not the defect this step is about.
    if (/element\(s\) not found|strict mode violation|has been closed/.test(message)) throw error;
    const reason = message.split('\n', 1)[0] ?? '';
    test.info().annotations.push({ type: 'held defect', description: `${id}: ${KNOWN[id]} (${reason})` });
    return;
  }
  throw new Error(`"${id}" no longer fails here: remove heldDefect() from this step, and the entry in known-defects.ts if this was its last use.`);
}
