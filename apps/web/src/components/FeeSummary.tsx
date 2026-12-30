import { FEE_SCHEDULE } from '@ghostpay/chain-adapters';
import type { ReactNode } from 'react';
import type { MessageKey } from '../i18n/catalog';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { ManifestState } from '../lib/manifest';
import { useServices } from '../lib/services';
import { bpsToPercent, useManifest } from './Disclosure';

/** Checkout availability for one chain, from that chain's bundled manifest only. */
export function checkoutStatusKey(manifest: ManifestState | undefined): MessageKey {
  if (manifest === undefined) return 'home.fees.checking';
  if (manifest.status !== 'loaded') return 'home.fees.disabled';
  return manifest.trust === 'signed' ? 'home.fees.enabled' : 'home.fees.unsigned';
}

function FeeRow(props: { readonly chainId: number; readonly name: string }): ReactNode {
  const manifest = useManifest(props.chainId);
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const key = checkoutStatusKey(manifest);
  return (
    <tr data-checkout={key.slice('home.fees.'.length)}>
      <th scope="row">{props.name}</th>
      <td>{t(key)}</td>
    </tr>
  );
}

/**
 * Home's fee summary: the fee rate and where it applies stay visible; the per-chain recipient and contract addresses
 * (FEE_SCHEDULE section 5 copy) follow in the expandable list below it and in full on About and every payment review.
 */
export function FeeSummary(): ReactNode {
  const { chains } = useServices();
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  return (
    <div className="fee-summary">
      <p>{t('home.fees.summary', { pct: bpsToPercent(FEE_SCHEDULE.ROUTER_FEE_BPS) })}</p>
      <div className="table-wrap" role="region" aria-label={t('home.fees.caption')} tabIndex={0}>
        <table>
          <caption>{t('home.fees.caption')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('home.fees.network')}</th>
              <th scope="col">{t('home.fees.status')}</th>
            </tr>
          </thead>
          <tbody>
            {chains.map((c) => <FeeRow key={c.chainId} chainId={c.chainId} name={c.name} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}
