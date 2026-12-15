import { useEffect, useRef, useState } from 'react';
import { PayoutReview } from './PayoutReview';
import { confirmPayoutReview, previewPayoutReview, type PayoutBilling, type PayoutReview as Review, type PayoutReviewInput } from './review';

type ReviewTerms = Omit<PayoutReviewInput, 'csv' | 'duplicates'>;
interface Props {
  readonly billing: PayoutBilling;
  readonly terms: ReviewTerms;
}

const messages = {
  'invalid-policy': 'The network, asset or review terms are invalid.',
  'invalid-csv': 'Check the CSV header, destinations, amounts, limits and duplicate settings.',
  'review-changed': 'The payout details changed. Preview them again.',
};

/** Isolated future view. The host supplies approved terms and the existing local billing functions. */
export function LocalPayoutReview(props: Props) {
  const { chainId, decimals, token, feeQuoteId, policyRevision, limits } = props.terms;
  const key = JSON.stringify([chainId, token, decimals, feeQuoteId, policyRevision,
    String(limits.minAmount), String(limits.perRecipientMax), limits.maxRecipients, String(limits.maxTotal)]);
  return <ReviewForm key={key} {...props} />;
}

function ReviewForm({ terms, billing }: Props) {
  const [csv, setCsv] = useState('');
  const [duplicates, setDuplicates] = useState<'reject' | 'merge'>('reject');
  const [review, setReview] = useState<Review>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    invalidate();
    return () => { ++revision.current; };
  }, [billing]);

  function invalidate() {
    ++revision.current;
    setReview(undefined);
    setMessage('');
    setBusy(false);
    setConfirmed(false);
  }

  async function evaluate(digest?: string) {
    const attempt = ++revision.current;
    const input = { ...terms, csv, duplicates };
    setBusy(true);
    setMessage('');
    try {
      const result = digest === undefined
        ? await previewPayoutReview(input, billing)
        : await confirmPayoutReview(input, digest, billing);
      if (revision.current !== attempt) return;
      if (!result.ok) {
        setReview(undefined);
        setConfirmed(false);
        const details = result.reason === 'invalid-csv' ? result.issues?.map((issue) =>
          issue.row > 0 ? `Row ${issue.row}, ${issue.field} — ${issue.code}.` : `File — ${issue.code}.`,
        ) : undefined;
        setMessage([messages[result.reason], ...(details ?? [])].join(' '));
        return;
      }
      setReview(result.review);
      setConfirmed(digest !== undefined);
      if (digest !== undefined) setMessage('Local review acknowledged. No payment was submitted.');
    } catch {
      if (revision.current === attempt) {
        setReview(undefined);
        setConfirmed(false);
        setMessage('Could not verify the payout details. Preview them again.');
      }
    } finally {
      if (revision.current === attempt) setBusy(false);
    }
  }

  return <section aria-label="Local payout review">
    <h1>Review a payout CSV</h1>
    <label>Payout CSV
      <textarea value={csv} spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off" onChange={(event) => {
        invalidate();
        const value = event.currentTarget.value;
        if (value.length > 1_048_576 || new TextEncoder().encode(value).byteLength > 1_048_576) {
          setCsv('');
          setMessage('The CSV exceeds 1 MiB. Import a smaller complete file.');
        } else {
          setCsv(value);
        }
      }} />
    </label>
    <p>Use the columns <code>destination,amount,label</code> in that order.</p>
    <label>Duplicate destinations
      <select value={duplicates} onChange={(event) => { invalidate(); setDuplicates(event.currentTarget.value === 'merge' ? 'merge' : 'reject'); }}>
        <option value="reject">Reject duplicates</option>
        <option value="merge">Merge and show each source row</option>
      </select>
    </label>
    <button type="button" disabled={busy || csv.length === 0} onClick={() => { void evaluate(); }}>Preview payouts</button>
    <p role="status">{message}</p>
    {review && <PayoutReview review={review} disabled={busy || confirmed} onConfirm={(digest) => { void evaluate(digest); }} />}
  </section>;
}
