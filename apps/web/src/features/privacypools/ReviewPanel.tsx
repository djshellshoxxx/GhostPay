/** The local review (D10): the fields shown here are the objects handed to the signer, unchanged. */
import type { PreparedTx } from '@ghostpay/external-pools';
import { useId, useState, type ReactNode } from 'react';
import { Mono } from '../../components/Common';
import { StepUpField } from './common';
import { usePoolText, type StepUp } from './hooks';
import { describeTx } from './review';

export function ReviewPanel(props: {
  readonly txs: readonly PreparedTx[];
  readonly needsAck: boolean;
  readonly busy: boolean;
  readonly stepUp: StepUp;
  readonly onSign: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const t = usePoolText();
  const title = useId();
  const [ack, setAck] = useState(false);
  return (
    <section className="card stack" aria-labelledby={title}>
      <h4 id={title}>{t('privacyPools.review.title')}</h4>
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
