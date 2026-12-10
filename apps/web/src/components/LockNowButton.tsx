import { useId, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { requestAppLock } from '../lib/appLock';

/**
 * #286 item 3: a deliberate lock for this tab and every other GhostPay tab of this browser profile. It runs the idle
 * lock: protected operations stop, local tags lock, and seller keys leave memory only when a copy survives.
 */
export function LockNowButton(props: { readonly onLocked?: () => void }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const hint = useId();
  return (
    <div className="lock-now">
      <button type="button" className="btn" aria-describedby={hint} onClick={() => { requestAppLock(); props.onLocked?.(); }}>
        {t('app.lock.now')}
      </button>
      <p className="hint" id={hint}>{t('app.lock.nowHint')}</p>
    </div>
  );
}
