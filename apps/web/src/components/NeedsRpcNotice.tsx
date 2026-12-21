import type { ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { DisplayMessage } from '../lib/errors';
import { useApp } from '../state';
import { Notice } from './Common';

/**
 * Catalog messages that tell the user an RPC must be configured before the flow can go on. A first-time visitor has no
 * RPC saved, so each of these gets the same Open Settings action instead of leaving a dead-end sentence.
 *
 * Not covered yet, as follow-ups on surfaces outside the BL-08 paths: `policy.error.noRpc` (the policy panels build a
 * plain string) and `walletAttempts.rpcRequired` (the wallet attempt list). A new catalog message that asks the user to
 * configure an RPC in Settings must be added here or named as a follow-up in `NeedsRpcNotice.test.tsx`, which fails
 * until one of the two is done.
 */
const NEEDS_RPC_KEYS: ReadonlySet<string> = new Set([
  // The four first-run surfaces: Pay review and Sweep quote check, Scan start, Sweep balance read, Registry.
  'rpcSetup.manifest.needsRpc', 'scan.error.noRpc', 'sweep.balanceRead.noRpc', 'registry.noRpc',
  // Checkout steps that need the RPC again after it was removed mid flow (approve, revoke, permit, fiat price, gas buffer).
  'error.payExec.approvingATokenNeedsAnRPCForThisChainConfigure', 'error.payExec.revokingNeedsAnRPCForThisChainConfigureOneIn',
  'error.payExec.aPermitPaymentNeedsAnRPCToReadTheToken', 'error.pay.thisInvoiceIsPricedInFiatConfigureAnRPCFor',
  'error.pay.aGasBufferNeedsAnRPCForThisChainTo',
]);

/** True for a message that asks the user to configure an RPC. Plain strings never match: only catalog keys do. */
export function isNeedsRpcMessage(message: DisplayMessage | { readonly key: string } | { readonly error: DisplayMessage } | undefined): boolean {
  if (message === undefined || typeof message === 'string') return false;
  if ('error' in message) return isNeedsRpcMessage(message.error);
  return NEEDS_RPC_KEYS.has(message.key);
}

/**
 * A notice for a configure-an-RPC message with an Open Settings button. The button only changes the view: the app shell
 * moves focus to the main region on every view change, and the pending invoice link stays in app state so the user can
 * return to it. It does not open a field, save anything or send a request. `.btn` is a 44 px target.
 */
export function NeedsRpcNotice(props: { readonly kind?: 'warn' | 'error'; readonly children: ReactNode }): ReactNode {
  const app = useApp();
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  return (
    <Notice kind={props.kind ?? 'warn'}>
      {props.children}{' '}
      <button type="button" className="btn" onClick={() => { app.setView('settings'); }}>{t('rpcSetup.openSettings')}</button>
    </Notice>
  );
}
