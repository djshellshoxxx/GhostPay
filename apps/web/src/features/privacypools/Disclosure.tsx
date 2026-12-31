/** D12: what the pool costs and what it does not hide, shown before any deposit is prepared. */
import { DEFAULT_RELAY_FEE_CAP_BPS } from '@ghostpay/external-pools-privacypools';
import { useId, type ReactNode } from 'react';
import { formatUnits } from '../../lib/format';
import { usePoolText } from './hooks';
import { percent, type AssetInfo, type PoolTerms } from './terms';

export function Disclosure({ terms, asset }: { readonly terms: PoolTerms | undefined; readonly asset: AssetInfo }): ReactNode {
  const t = usePoolText();
  const title = useId();
  return (
    <section className="fee-disclosure" aria-labelledby={title}>
      <h4 id={title}>{t('privacyPools.disclosure.title')}</h4>
      <ul className="plain-list">
        {terms !== undefined && (
          <>
            <li>{t('privacyPools.disclosure.vetting', { fee: percent(terms.vettingFeeBps) })}</li>
            <li>{t('privacyPools.disclosure.minimum', { amount: formatUnits(terms.minAmount, asset.decimals), symbol: asset.symbol })}</li>
            <li>{t('privacyPools.disclosure.relay', { cap: percent(DEFAULT_RELAY_FEE_CAP_BPS), max: percent(terms.maxRelayFeeBps) })}</li>
          </>
        )}
        <li>{t('privacyPools.disclosure.gas')}</li>
        <li>{t('privacyPools.disclosure.asp')}</li>
        <li>{t('privacyPools.disclosure.upgrade')}</li>
        <li>{t('privacyPools.disclosure.network')}</li>
        <li>{t('privacyPools.disclosure.rpc')}</li>
        <li>{t('privacyPools.disclosure.experimental')}</li>
        <li><strong>{t('privacyPools.disclosure.limits')}</strong></li>
      </ul>
    </section>
  );
}
