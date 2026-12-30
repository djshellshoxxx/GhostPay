/** Relayed exit (D7): the user picks the relayer, sees the quote and the fee cap, then confirms once. */
import type { ExitQuote, PoolNote } from '@ghostpay/external-pools';
import { DEFAULT_RELAY_FEE_CAP_BPS, RelayFeeAboveCapError, decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { useId, useState, type ReactNode } from 'react';
import { getAddress, isAddress } from 'viem';
import { Field } from '../../components/Common';
import { isOwnOneTimeAddress } from '../../lib/destinationReuse';
import { formatUnits } from '../../lib/format';
import { useApp } from '../../state';
import { TaskError } from './common';
import { usePoolText, useTask } from './hooks';
import { assetInfo, percent } from './terms';
import { useWorkspace } from './workspace';

export function ExitForm({ note }: { readonly note: PoolNote }): ReactNode {
  const t = usePoolText();
  const app = useApp();
  const ws = useWorkspace();
  const task = useTask();
  const title = useId();
  const relayers = ws.entry.relayers ?? [];
  const [relayer, setRelayer] = useState(relayers[0] ?? '');
  const [destination, setDestination] = useState('');
  const [cap, setCap] = useState(DEFAULT_RELAY_FEE_CAP_BPS);
  const [quote, setQuote] = useState<ExitQuote>();
  const [aboveCap, setAboveCap] = useState<number>();
  const [sent, setSent] = useState(false);
  const { symbol, decimals } = assetInfo(note.asset);

  const to = destination.trim();
  const own = isOwnOneTimeAddress(to, app.matches.map((m) => m.stealthAddress));
  const forbidden = [note.depositor, decodeNoteData(note.adapterData).pool, ...Object.values(ws.entry.contracts)];
  const valid = isAddress(to) && !own && !forbidden.some((a) => a.toLowerCase() === to.toLowerCase());
  const problem = to === '' ? undefined : own ? t('privacyPools.exit.ownAddress') : valid ? undefined : t('privacyPools.exit.badAddress');

  const clear = (): void => {
    setQuote(undefined);
    setAboveCap(undefined);
  };
  const getQuote = (limit: number): void => {
    void task.run(async () => {
      clear();
      setSent(false);
      try {
        setQuote(await ws.engine.session(ws.vault, relayer).quoteExit(note.noteId, { destination: getAddress(to), maxFeeBps: limit }));
        setCap(limit);
      } catch (e) {
        if (!(e instanceof RelayFeeAboveCapError)) throw e;
        setAboveCap(e.quotedBps);
      }
    });
  };
  const withdraw = (): void => {
    void task.run(async () => {
      try {
        await ws.session.exit(note.noteId, quote!);
        setSent(true);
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
        {(id, d) => <input id={id} aria-describedby={d} spellCheck={false} autoComplete="off" value={destination} onChange={(e) => { setDestination(e.target.value); clear(); }} />}
      </Field>
      <Field label={t('privacyPools.exit.relayer')}>
        {(id) => (
          <select id={id} value={relayer} onChange={(e) => { setRelayer(e.target.value); clear(); }}>
            {relayers.map((url) => <option key={url} value={url}>{url}</option>)}
          </select>
        )}
      </Field>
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
          <button type="button" className="btn btn-primary" disabled={task.busy} onClick={withdraw}>{t('privacyPools.exit.confirm')}</button>
        </>
      )}
      {task.running && <p role="status">{t(quote === undefined ? 'privacyPools.working' : 'privacyPools.exit.proving')}</p>}
      {sent && <p role="status">{t('privacyPools.exit.sent')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
