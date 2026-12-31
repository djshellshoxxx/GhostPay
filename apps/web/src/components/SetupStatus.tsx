import { useId, useSyncExternalStore, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { MessageKey } from '../i18n/catalog';
import { requestKeystoreImport } from '../lib/keystoreImportRequest';
import { getSessionBackup, subscribeSessionBackup, type SessionBackup, type SessionPublic } from '../lib/session';
import { useApp } from '../state';

/**
 * Recovery readiness for Home, derived only from evidence the session records (lib/session.ts custody):
 * - `none`: no keys in this tab;
 * - `required`: keys loaded, no copy outside this browser profile (optionally the typed waiver);
 * - `signer-only`: payment keys were imported, only the invoice-signing key generated here lacks a copy;
 * - `unverified`: a keystore was downloaded but never reopened against these keys;
 * - `verified`: imported keys, or a downloaded keystore reopened and matched;
 * - `loaded`: keys are loaded but the session reports no custody summary, so nothing is claimed about a backup.
 * There is deliberately no "outdated" or "verification failed" state: the session stores neither.
 */
export type SetupState =
  | { readonly kind: 'none' }
  | { readonly kind: 'required'; readonly waived: boolean }
  | { readonly kind: 'signer-only' }
  | { readonly kind: 'unverified' }
  | { readonly kind: 'verified' }
  | { readonly kind: 'loaded' };

export function setupState(session: SessionPublic | undefined, backup: SessionBackup | undefined): SetupState {
  if (session === undefined) return { kind: 'none' };
  if (backup === undefined) return { kind: 'loaded' };
  if (backup.verified) return { kind: 'verified' };
  if (backup.backedUp) return { kind: 'unverified' };
  if (backup.signerOnly) return { kind: 'signer-only' };
  return { kind: 'required', waived: backup.waived };
}

type Tone = 'neutral' | 'warn' | 'ok';
const PRESENTATION: Readonly<Record<SetupState['kind'], { readonly label: MessageKey; readonly tone: Tone; readonly icon: string; readonly body?: MessageKey }>> = {
  none: { label: 'home.setup.none', tone: 'neutral', icon: '○', body: 'home.setup.noneBody' },
  required: { label: 'home.setup.required', tone: 'warn', icon: '⚠' },
  'signer-only': { label: 'home.setup.signerOnly', tone: 'warn', icon: '⚠' },
  unverified: { label: 'home.setup.unverified', tone: 'warn', icon: '⚠' },
  verified: { label: 'home.setup.verified', tone: 'ok', icon: '✔', body: 'home.setup.verifiedBody' },
  loaded: { label: 'home.setup.loaded', tone: 'neutral', icon: '●' },
};

/** Custody states whose fix (Manage keys and backup) is the next step, so it, not invoicing, is Home's one primary action. */
export function needsBackupAction(state: SetupState): boolean {
  return state.kind === 'required' || state.kind === 'signer-only' || state.kind === 'unverified';
}

/** The current setup state from the session and its custody summary. */
export function useSetupState(): SetupState {
  const app = useApp();
  const backup = useSyncExternalStore(subscribeSessionBackup, getSessionBackup);
  return setupState(app.session, backup);
}

/**
 * "Your payment keys" panel. The detailed backup warnings stay in the shell notices above every view (AppShell), so the
 * warning states here show a short status and the way to fix it rather than repeating that text.
 */
export function SetupStatus(): ReactNode {
  const app = useApp();
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const state = useSetupState();
  const view = PRESENTATION[state.kind];
  const heading = useId();
  return (
    <section className="panel setup-status" aria-labelledby={heading} data-setup-state={state.kind}>
      <h3 id={heading}>{t('home.setup.title')}</h3>
      <p className="status-line">
        <span className="status-badge" data-tone={view.tone}><span aria-hidden="true">{view.icon}</span>{t(view.label)}</span>
      </p>
      {view.body !== undefined && <p>{t(view.body)}</p>}
      {state.kind === 'required' && state.waived && <p className="hint">{t('home.setup.waived')}</p>}
      <div className="actions">
        {state.kind === 'none' ? (
          <button type="button" className="btn" onClick={() => { requestKeystoreImport(); app.setView('seller'); }}>{t('home.setup.restore')}</button>
        ) : (
          <>
            <button type="button" className={needsBackupAction(state) ? 'btn btn-primary' : 'btn'} onClick={() => { app.setView('seller'); }}>
              {t('home.setup.manage')}
            </button>
            <button type="button" className="btn" onClick={() => { app.setView('scan'); }}>{t('home.setup.find')}</button>
            <button type="button" className="btn" onClick={() => { app.setView('sweep'); }}>{t('home.sweep.button')}</button>
          </>
        )}
      </div>
    </section>
  );
}
