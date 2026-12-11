import { useId, useState } from 'react';
import type { PayoutReview as Review } from './review';

interface PayoutReviewProps {
  readonly review: Review;
  readonly onConfirm: (digest: string) => void;
  readonly disabled?: boolean;
}

interface AcknowledgementProps {
  readonly digest: string;
  readonly onConfirm: (digest: string) => void;
  readonly disabled: boolean;
}

function Acknowledgement({ digest, onConfirm, disabled }: AcknowledgementProps) {
  const [checked, setChecked] = useState(false);
  return (
    <fieldset>
      <legend>Local review acknowledgement</legend>
      <label>
        <input type="checkbox" checked={checked} disabled={disabled}
          onChange={(event) => setChecked(event.currentTarget.checked)} />{' '}
        I reviewed the destinations, source rows, amounts and public linkability.
      </label>
      <div className="actions">
        <button type="button" className="btn" disabled={disabled || !checked} onClick={() => {
          setChecked(false);
          onConfirm(digest);
        }}>Acknowledge this review</button>
      </div>
    </fieldset>
  );
}

/** Offline review of an immutable, validated CSV preview. The parent rechecks the digest on acknowledgement. */
export function PayoutReview({ review, onConfirm, disabled = false }: PayoutReviewProps) {
  const heading = useId();
  return (
    <section aria-labelledby={heading}>
      <h2 id={heading}>Payout review</h2>
      <dl className="details">
        <dt>Network (chain ID)</dt><dd>{review.chainId}</dd>
        <dt>Asset (token contract)</dt><dd><code className="mono">{review.token}</code></dd>
        <dt>Asset decimals</dt><dd>{review.decimals}</dd>
        <dt>Total to recipients (atomic units)</dt><dd>{review.totalAtomic}</dd>
        <dt>Fee quote reference</dt><dd><bdi>{review.feeQuoteId}</bdi></dd>
        <dt>Policy revision</dt><dd><bdi>{review.policyRevision}</bdi></dd>
        <dt>Duplicate recipients</dt><dd>{review.duplicates === 'merge' ? 'Merge matching destinations' : 'Reject duplicate destinations'}</dd>
        <dt>Duplicate rows merged</dt><dd>{review.mergedRows}</dd>
        <dt>Review ID</dt><dd><code className="mono">{review.digest}</code></dd>
      </dl>
      <p>Amounts are shown in the asset’s smallest unit. Check the fee amount in the referenced quote.</p>
      <p>CSV labels do not authenticate recipients. Verify each full destination through a trusted channel.</p>
      <p>Public transfers can link these recipients through a common funding address, transfer amounts and timing.</p>
      <ol aria-label="Recipients in payout order">
        {review.recipients.map((recipient, index) => (
          <li key={recipient.destination}>
            <h3>Recipient {index + 1}</h3>
            <dl className="details">
              <dt>{recipient.kind === 'meta' ? 'Stealth meta-address' : 'EVM address'}</dt>
              <dd><code className="mono">{recipient.destination}</code></dd>
              <dt>Recipient amount (atomic units)</dt><dd>{recipient.amountAtomic}</dd>
              <dt>Recipient identity</dt><dd>Unverified</dd>
            </dl>
            <ul aria-label={`Source rows for recipient ${index + 1}`}>
              {recipient.sourceRows.map((source) => (
                <li key={source.row}>
                  <strong>CSV row {source.row}</strong>
                  <dl className="details">
                    <dt>Imported destination</dt><dd><code className="mono">{source.destination}</code></dd>
                    <dt>Imported amount (atomic units)</dt><dd>{source.amountAtomic}</dd>
                    <dt>CSV label</dt><dd><bdi>{source.label || 'No label'}</bdi></dd>
                  </dl>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
      <Acknowledgement key={`${review.digest}:${String(disabled)}`} digest={review.digest} onConfirm={onConfirm} disabled={disabled} />
    </section>
  );
}
