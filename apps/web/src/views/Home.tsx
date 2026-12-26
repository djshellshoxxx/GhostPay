import { useEffect, useState, type ReactNode } from 'react';
import { ChainFeeList, useLimits } from '../components/Disclosure';
import { FeeSummary } from '../components/FeeSummary';
import { Mono } from '../components/Common';
import { needsBackupAction, SetupStatus, useSetupState } from '../components/SetupStatus';
import { computeReleaseHash, entryScriptUrl } from '../lib/release';
import { useServices } from '../lib/services';
import { useApp } from '../state';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';

/**
 * Task hub (docs/ux/DESIGN_SYSTEM.md, Home). Reading order: the two everyday tasks (get paid, pay), the state of the
 * payment keys and their backup, then the privacy limits, fees and release check. Fees, limits and the release hash stay
 * visible (e2e/app.spec.ts and pages-devnet.spec.ts rely on the hash); only the per-chain addresses sit behind a disclosure.
 */
export function Home(): ReactNode {
  const app = useApp();
  const services = useServices();
  const i18n = useI18nOptional();
  const limits = useLimits();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const [hash, setHash] = useState<{ file: string; sha256: string } | 'unavailable' | undefined>(undefined);
  useEffect(() => {
    let live = true;
    const src = entryScriptUrl(document);
    if (src === undefined) {
      setHash('unavailable');
      return;
    }
    // Ask the host whether the script changed instead of downloading all of it again on each visit to Home. The bytes still
    // come from an answer to this check, so the hash never describes an older cached file (force-cache did, in Firefox).
    const revalidated: typeof services.fetchFn = (url, init) => services.fetchFn(url, { ...init, cache: 'no-cache' });
    computeReleaseHash(src, revalidated, document.baseURI).then(
      (h) => {
        if (live) setHash(h);
      },
      () => {
        if (live) setHash('unavailable');
      },
    );
    return () => {
      live = false;
    };
  }, [services]);
  const hasKeys = app.session !== undefined;
  // Exactly one primary action on Home, chosen by state (docs/ux/REQUIREMENTS_MATRIX.md UXR-48): set up keys, fix the
  // backup, or create an invoice. Pay stays secondary: payers normally arrive on the Pay view through an invoice link.
  const receivePrimary = !needsBackupAction(useSetupState());

  return (
    <section aria-labelledby="home-h">
      <h2 id="home-h">{t('home.title')}</h2>
      <p className="lead">{t('home.intro')}</p>
      <div className="task-grid">
        <article className="card task-card" aria-labelledby="home-receive-h">
          <h3 id="home-receive-h">{t('home.receive.title')}</h3>
          <p>{t('home.receive.body')}</p>
          <div className="actions">
            <button type="button" className={receivePrimary ? 'btn btn-primary btn-lg' : 'btn btn-lg'} onClick={() => { app.setView(hasKeys ? 'create' : 'seller'); }}>
              {t(hasKeys ? 'home.receive.create' : 'home.receive.setup')}
            </button>
          </div>
        </article>
        <article className="card task-card" aria-labelledby="home-pay-h">
          <h3 id="home-pay-h">{t('home.pay.title')}</h3>
          <p>{t('home.pay.body')}</p>
          <div className="actions">
            <button type="button" className="btn btn-lg" onClick={() => { app.setView('pay'); }}>
              {t('home.pay.button')}
            </button>
          </div>
        </article>
      </div>

      <SetupStatus />

      <div className="home-section">
        <h3>{t('home.limits.title')}</h3>
        <ul className="plain-list">
          {limits.slice(0, 4).map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <p>
          <button type="button" className="link-btn" onClick={() => { app.setView('about'); }}>
            {t('home.readFull')}
          </button>
        </p>

        <h3>{t('home.fees')}</h3>
        <FeeSummary />
        <details className="home-details">
          <summary>{t('home.fees.details')}</summary>
          <ChainFeeList />
        </details>

        <h3>{t('home.release.title')}</h3>
        <p>
          {t('home.release.label')}{' '}
          {hash === undefined ? t('home.release.computing') : hash === 'unavailable' ? t('home.release.unavailable') : (
            <>
              <Mono>{hash.sha256}</Mono> ({hash.file})
            </>
          )}
        </p>
        <p className="hint">{t('home.release.compare')}</p>
      </div>
    </section>
  );
}
