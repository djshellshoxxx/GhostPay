/** The local review (D10): the fields shown here are the objects handed to the signer, unchanged. */
import type { EntryQuote, PreparedTx } from '@ghostpay/external-pools';
import { useId, useState, type ReactNode } from 'react';
import { Mono } from '../../components/Common';
import { formatUnits } from '../../lib/format';
import { useServices } from '../../lib/services';
import { StepUpField } from './common';
import { usePoolText, type StepUp } from './hooks';
import { describeTx } from './review';
import { assetInfo } from './terms';

export function ReviewPanel(props: {
  readonly txs: readonly PreparedTx[];
  /** The most per gas any of these signatures will offer. */
  readonly maxFeePerGas: bigint;
  /** For a deposit: what the pool keeps and what it credits. */
  readonly quote?: EntryQuote;
  readonly needsAck: boolean;
  readonly busy: boolean;
  readonly stepUp: StepUp;
  readonly onSign: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const t = usePoolText();
  const title = useId();
  const [ack, setAck] = useState(false);
  const { chains } = useServices();
  const chainId = props.txs[0]!.chainId;
  const { quote } = props;
  const amount = (value: bigint): string => {
    const info = assetInfo(quote!.asset);
    return `${formatUnits(value, info.decimals)} ${info.symbol}`;
  };
  return (
    <section className="card stack" aria-labelledby={title}>
      <h4 id={title}>{t('privacyPools.review.title')}</h4>
      <dl className="details">
        <dt>{t('privacyPools.review.chain')}</dt>
        <dd><bdi>{`${chains.find((c) => c.chainId === chainId)?.name ?? ''} (${String(chainId)})`}</bdi></dd>
        <dt>{t('privacyPools.review.maxFee')}</dt>
        <dd><bdi>{`${formatUnits(props.maxFeePerGas, 9)} gwei`}</bdi></dd>
        {quote !== undefined && (
          <>
            <dt>{t('privacyPools.review.vetting')}</dt>
            <dd><bdi>{amount(quote.feeAmount)}</bdi></dd>
            <dt>{t('privacyPools.review.credited')}</dt>
            <dd><bdi>{amount(quote.creditedAmount)}</bdi></dd>
          </>
        )}
      </dl>
      {props.txs.map((tx, i) => {
        const call = describeTx(tx);
        return (
          <dl className="details" key={tx.data}>
            <dt>{t('privacyPools.review.from')}</dt>
            <dd><Mono>{tx.from}</Mono></dd>
            <dt>{t('privacyPools.review.to')}</dt>
            <dd><code className="mono" dir="ltr" data-testid={`to-${String(i)}`}>{tx.to}</code></dd>
            <dt>{t('privacyPools.review.value')}</dt>
            <dd><Mono>{tx.value.toString()}</Mono></dd>
            <dt>{t('privacyPools.review.call')}</dt>
            <dd><Mono>{`${call.fn}(${call.args.join(', ')})`}</Mono></dd>
            <dt>{t('privacyPools.review.data')}</dt>
            <dd><code className="mono mono-block" dir="ltr" data-testid={`calldata-${String(i)}`}>{tx.data}</code></dd>
          </dl>
        );
      })}
      {props.needsAck && (
        <label className="check">
          <input type="checkbox" checked={ack} onChange={(e) => { setAck(e.target.checked); }} />
          <span>{t('privacyPools.review.ack')}</span>
        </label>
      )}
      <StepUpField stepUp={props.stepUp} />
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={props.busy || (props.needsAck && !ack)} onClick={props.onSign}>{t('privacyPools.review.sign')}</button>
        <button type="button" className="btn btn-secondary" disabled={props.busy} onClick={props.onCancel}>{t('privacyPools.review.cancel')}</button>
      </div>
    </section>
  );
}
