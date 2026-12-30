import { useId, useState, type ReactNode } from 'react';
import { Mono, Notice } from '../../../components/Common';
import { MoreDetails } from './StatusBadge';
import type { AuthorizationProps, FeeDisclosureProps } from './types';

export interface FeeAuthorizationReviewProps {
  readonly fees: FeeDisclosureProps;
  readonly authorization: AuthorizationProps;
  /** Called with the `authorize` flags of the review once every item is confirmed (REG-09). */
  readonly onContinue: (consent: AuthorizationProps['consent']) => void;
  readonly onCancel?: () => void;
  /** Why the payment cannot go on, whatever is ticked. Set: Continue stays disabled and this text is its description. */
  readonly stopped?: ReactNode;
  /** Answer of the last try. It stands between the ticks and the buttons. */
  readonly children?: ReactNode;
}

/** Anything the user confirmed. When it changes, every confirmation is cleared. */
function scopeKey(f: FeeDisclosureProps, a: AuthorizationProps): string {
  return JSON.stringify([
    f.status, f.summary, f.blockingReasons, f.lines.map((l) => [l.kind, l.amountText, l.payerText, l.howText, l.sourceText]), f.totals, f.asOfText, f.caveats,
    a.intentDigest, a.blockedReason, a.headline, a.submissionText, a.warnings, a.consent, a.gasPayer, a.observers, a.contacts, a.atRest, a.atRestNote, a.acknowledgements,
  ]);
}

/**
 * Fee disclosure and authorization review. Continue stays disabled until every acknowledgement is ticked
 * and the fees are not blocked. Any change in the reviewed fees or authorization clears the ticks and says so.
 * R1: contract fees show their block and the governance caveat in full (W6-CRYPTO-04); what this device keeps
 * readable is its own section (RG-PRIV-02); the services consent is one of the acknowledgements (RG-PRIV-01).
 * R2: a repeated payment or an accepted journal loss is a warning at the top (REG-09, REG-2), and a self-submitted
 * transfer says what its payee can learn (DOC-4).
 * UI-V2-07: the ticks are for the payment with the shown id only. UI-V2-06: a payment that this version cannot show in
 * full says why and has no Continue. One heading level below the view: its title is an h3, like each panel of the view.
 */
export function FeeAuthorizationReview({ fees, authorization: a, onContinue, onCancel, stopped = null, children }: FeeAuthorizationReviewProps): ReactNode {
  const headingId = useId();
  const keptId = useId();
  const ackBase = useId();
  const continueHintId = useId();
  const key = scopeKey(fees, a);
  const [prevKey, setPrevKey] = useState(key);
  const [acked, setAcked] = useState<Readonly<Record<string, boolean>>>({});
  const [resetNote, setResetNote] = useState('');
  if (prevKey !== key) {
    setPrevKey(key);
    setAcked({});
    setResetNote('The details changed, so your confirmations were cleared. Please review again.');
  }
  const blocked = fees.status !== 'ready';
  const total = a.acknowledgements.length;
  const done = a.acknowledgements.filter((x) => acked[x.id] === true).length;
  const ready = stopped === null && !blocked && total > 0 && done === total;
  const continueHint = blocked
    ? 'Continue is unavailable: the fees are blocked.'
    : ready
      ? 'All items confirmed.'
      : `Confirm all ${String(total)} items to continue (${String(done)} of ${String(total)} confirmed).`;

  if (a.blockedReason !== null || a.intentDigest === null) {
    return (
      <section aria-labelledby={headingId} className="panel">
        <h3 id={headingId}>Review before you continue</h3>
        <Notice kind="error" title="Cannot be authorized"><p>{a.blockedReason ?? 'This payment could not be read, so it cannot be reviewed.'}</p></Notice>
        {children}
        {onCancel !== undefined && <div className="actions"><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>}
      </section>
    );
  }
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3 id={headingId}>Review before you continue</h3>
      <p><strong>{a.headline}</strong></p>
      <p className="hint">Payment id: <Mono>{a.intentDigest}</Mono></p>
      <p className="hint">{a.operationText}. {a.submissionText}.</p>

      {a.warnings.length > 0 && (
        <Notice kind="warn" title="Read this first">
          <ul className="plain-list">{a.warnings.map((w, i) => <li key={String(i)}>{w}</li>)}</ul>
        </Notice>
      )}

      <h4>Fees</h4>
      {blocked && (
        <Notice kind="error" title="Cannot be authorized">
          <ul className="plain-list">{fees.blockingReasons.map((r, i) => <li key={String(i)}>{r}</li>)}</ul>
        </Notice>
      )}
      <p>{fees.summary}</p>
      {fees.expiresText !== null && <p className="hint">{fees.expiresText}</p>}
      {fees.asOfText !== null && <p className="hint">{fees.asOfText}</p>}
      {fees.caveats.length > 0 && (
        <Notice kind="warn" title="Fees can change">
          <ul className="plain-list">{fees.caveats.map((c, i) => <li key={String(i)}>{c}</li>)}</ul>
        </Notice>
      )}
      {fees.totals.length > 0 && (
        <dl className="details">
          {fees.totals.map((t, i) => (
            <div key={`${t.label}-${String(i)}`}>
              <dt>{t.label}</dt>
              <dd>{t.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {fees.lines.length > 0 && (
        <table className="rg-fee-table">
          <caption className="sr-only">Fee lines</caption>
          <thead>
            <tr><th scope="col">Fee</th><th scope="col">Amount</th><th scope="col">How</th><th scope="col">Who pays</th><th scope="col">Source</th></tr>
          </thead>
          <tbody>
            {fees.lines.map((l, i) => (
              <tr key={`${l.kind}-${String(i)}`}>
                <th scope="row">{l.label}</th>
                <td data-label="Amount">
                  {l.amountText}{l.rateText !== null ? ` (${l.rateText})` : ''}
                  {l.blocking && <strong> Blocks authorization</strong>}
                </td>
                <td data-label="How">{l.howText}</td>
                <td data-label="Who pays">{l.payerText}</td>
                <td data-label="Source">{l.sourceText}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <MoreDetails items={fees.details} label="About these fees" />

      <h4>What you sign</h4>
      <ul className="plain-list">
        {a.signs.map((s, i) => <li key={`${s.kind}-${String(i)}`}><strong>{s.kindText}:</strong> {s.description}</li>)}
      </ul>

      <h4>Who pays gas</h4>
      <p>{a.gasPayer.text}</p>
      <Notice kind="warn" title="Public link">
        <p>{a.gasPayer.linkWarning}</p>
        {a.gasPayer.payeeText !== null && <p>{a.gasPayer.payeeText}</p>}
      </Notice>

      <h4>Who can see what</h4>
      {a.hiddenOnChain.length > 0 && <p>Hidden from people reading the chain: {a.hiddenOnChain.join(', ')}.</p>}
      <dl className="details">
        {a.observers.map((o, i) => (
          <div key={`${o.party}-${String(i)}`}>
            <dt>{o.partyText}</dt>
            <dd>{o.sees.join(', ')}</dd>
          </div>
        ))}
      </dl>

      <section aria-labelledby={keptId}>
        <h4 id={keptId}>Kept on this device</h4>
        {a.atRest.length > 0 && (
          <dl className="details">
            {a.atRest.map((o, i) => (
              <div key={`${o.party}-${String(i)}`}>
                <dt>{o.partyText}</dt>
                <dd>{o.sees.join(', ')}</dd>
              </div>
            ))}
          </dl>
        )}
        <p>{a.atRestNote}</p>
      </section>
      <MoreDetails items={[...a.assumptions, ...a.details]} label="Assumptions and limits" />

      <fieldset>
        <legend>Confirm each item</legend>
        {a.acknowledgements.map((x) => {
          const id = `${ackBase}-${x.id}`;
          return (
            <label key={x.id} className="check" htmlFor={id}>
              <input
                id={id}
                type="checkbox"
                checked={acked[x.id] === true}
                onChange={(e) => {
                  const checked = e.currentTarget.checked;
                  setAcked((prev) => ({ ...prev, [x.id]: checked }));
                  setResetNote('');
                }}
              />
              <span>{x.text}</span>
            </label>
          );
        })}
      </fieldset>
      <p className="status" aria-live="polite">{resetNote}</p>
      {stopped === null ? <p id={continueHintId} className="hint">{continueHint}</p> : <p id={continueHintId} className="notice notice-warn">{stopped}</p>}
      {children}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={!ready} aria-describedby={continueHintId} onClick={() => { if (ready) onContinue(a.consent); }}>
          Continue
        </button>
        {onCancel !== undefined && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
      </div>
    </section>
  );
}
