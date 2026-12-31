/** Relayed exit (D7): the user picks the relayer, sees the quote and the fee cap, then confirms once. */
import type { ExitQuote, PoolNote } from '@ghostpay/external-pools';
import { DEFAULT_RELAY_FEE_CAP_BPS, RelayFeeAboveCapError, decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { useId, useRef, useState, type ReactNode } from 'react';
import { getAddress, isAddress } from 'viem';
import { Field } from '../../components/Common';
import type { MessageKey } from '../../i18n/catalog';
import { isOwnOneTimeAddress } from '../../lib/destinationReuse';
import { UserFacingError } from '../../lib/errors';
import { formatUnits } from '../../lib/format';
import { useServices } from '../../lib/services';
import { captureSessionGuard, getSessionPublic } from '../../lib/session';
import { useApp } from '../../state';
import { ExitWarnings, exitWarnings } from './ExitWarnings';
import { usePoolText, type Task } from './hooks';
import { assetInfo, percent } from './terms';
import { useWorkspace } from './workspace';

/** The outcome is the parent's to show: this form is gone as soon as an attempt is open, which is when it matters. */
export function ExitForm({ note, task, onSent }: { readonly note: PoolNote; readonly task: Task; readonly onSent: (sent: boolean) => void }): ReactNode {
  const t = usePoolText();
  const app = useApp();
  const services = useServices();
  const ws = useWorkspace();
  const title = useId();
  const relayers = ws.entry.relayers ?? [];
  const [relayer, setRelayer] = useState(relayers[0] ?? '');
  const [destination, setDestination] = useState('');
  const [cap, setCap] = useState(DEFAULT_RELAY_FEE_CAP_BPS);
  const [quote, setQuote] = useState<ExitQuote>();
  const [warnings, setWarnings] = useState<readonly MessageKey[]>([]);
  const [aboveCap, setAboveCap] = useState<number>();
  const { symbol, decimals } = assetInfo(note.asset);

  const to = destination.trim();
  // Every one-time address this view knows, with or without a scan in this session.
  const own = isOwnOneTimeAddress(to, [
    ...app.matches.map((m) => m.stealthAddress),
    ...ws.data.notes.map((n) => n.note.depositor),
    ...ws.data.pending.map((p) => p.depositor),
    ...ws.data.links.keys(),
  ]);
  const forbidden = [note.depositor, decodeNoteData(note.adapterData).pool, ...Object.values(ws.entry.contracts)];
  const valid = isAddress(to) && !own && !forbidden.some((a) => a.toLowerCase() === to.toLowerCase());
  const problem = to === '' ? undefined : own ? t('privacyPools.exit.ownAddress') : valid ? undefined : t('privacyPools.exit.badAddress');

  const clear = (): void => {
    setQuote(undefined);
    setAboveCap(undefined);
  };
  /** Which destination and relayer an answer was asked for. */
  const version = useRef(0);
  const changed = (): void => {
    version.current += 1;
    // A raised limit was accepted for one quote the user saw, not for the next relayer or destination (D7).
    setCap(DEFAULT_RELAY_FEE_CAP_BPS);
    clear();
  };
  const getQuote = (limit: number): void => {
    void task.run(async () => {
      clear();
      onSent(false);
      const asked = version.current;
      try {
        const answer = await ws.engine.session(ws.vault, relayer).quoteExit(note.noteId, { destination: getAddress(to), maxFeeBps: limit });
        // Ready before the quote is shown, so the warnings are never missing next to the Withdraw button.
        const found = await exitWarnings(note, answer, ws.rpc, services);
        if (version.current !== asked) return;
        setWarnings(found);
        setQuote(answer);
        setCap(limit);
      } catch (e) {
        if (!(e instanceof RelayFeeAboveCapError)) throw e;
        if (version.current === asked) setAboveCap(e.quotedBps);
      }
    });
  };
  const withdraw = (): void => {
    void task.run(async () => {
      if (services.nowMs() >= quote!.expiresAt) {
        clear();
        throw new UserFacingError({ key: 'privacyPools.error.quoteExpired' });
      }
      // Keys cleared or replaced while the proof is made end the withdrawal. It needs none, so none loaded is fine.
      const assertCurrent = getSessionPublic() === undefined ? undefined : captureSessionGuard();
      try {
        await ws.session.exit(note.noteId, quote!, assertCurrent);
        onSent(true);
      } finally {
        // No second send from the same quote; an unknown outcome stays visible as an open attempt.
        clear();
        await ws.refresh();
      }
    });
  };

  return (
    <section className="stack" aria-labelledby={title}>
      <h4 id={title}>{t('privacyPools.exit.title')}</h4>
      <Field label={t('privacyPools.exit.destination')} hint={t('privacyPools.exit.destinationHint')} error={problem}>
        {(id, d) => <input id={id} aria-describedby={d} spellCheck={false} autoComplete="off" disabled={task.busy} value={destination} onChange={(e) => { setDestination(e.target.value); changed(); }} />}
      </Field>
      {/* Radios, not a select: WebKit reports a style-src violation under our CSP when a select is created. */}
      <fieldset className="stack">
        <legend>{t('privacyPools.exit.relayer')}</legend>
        {relayers.map((url) => (
          <label className="check" key={url}>
            <input type="radio" name={`ppv1-relayer-${title}`} checked={relayer === url} disabled={task.busy} onChange={() => { setRelayer(url); changed(); }} />
            <code className="mono" dir="ltr">{url}</code>
          </label>
        ))}
      </fieldset>
      <p className="hint">{t('privacyPools.exit.seen')}</p>
      <button type="button" className="btn btn-secondary" disabled={task.busy || !valid || relayer === ''} onClick={() => { getQuote(cap); }}>{t('privacyPools.exit.quote')}</button>
      {aboveCap !== undefined && (
        <>
          <p role="status">{t('privacyPools.exit.aboveCap', { percent: percent(aboveCap), cap: percent(cap) })}</p>
          <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={() => { getQuote(aboveCap); }}>{t('privacyPools.exit.raiseCap', { percent: percent(aboveCap) })}</button>
        </>
      )}
      {quote !== undefined && (
        <>
          <p role="status">
            {t('privacyPools.exit.result', {
              fee: formatUnits(quote.feeAmount, decimals), percent: percent(quote.feeBps), net: formatUnits(quote.netAmount, decimals),
              symbol, time: `${new Date(quote.expiresAt).toISOString().slice(11, 19)} UTC`,
            })}
          </p>
          <p>{t('privacyPools.exit.to')} <code className="mono" dir="ltr" data-testid="quote-destination">{quote.destination}</code></p>
          <ExitWarnings keys={warnings} />
          <button type="button" className="btn btn-primary" disabled={task.busy} onClick={withdraw}>{t('privacyPools.exit.confirm')}</button>
        </>
      )}
      {task.running && <p role="status">{t(quote === undefined ? 'privacyPools.working' : 'privacyPools.exit.proving')}</p>}
    </section>
  );
}
