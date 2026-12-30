import type { ReactNode } from 'react';
import { Mono } from '../../../components/Common';
import { SettlementErrorNotice } from '../ui/SettlementErrorNotice';
import { English, Panel, Refused, t, useAction, useOwnError, type PanelProps } from './shared';

/** Read-only look at the public test network. It asks only after a press, and the button names who sees the request. */
export function SepoliaPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const s = view.sepolia;
  const answered = useOwnError(act) !== null;
  const rows = [
    ['proxy', t('railgun.sepolia.proxy'), s.proxy], ['proxyHash', t('railgun.sepolia.hash'), s.proxyCodeHash],
    ['impl', t('railgun.sepolia.implementation'), s.implementation], ['implHash', t('railgun.sepolia.hash'), s.implementationCodeHash],
  ] as const;
  return (
    <Panel title={t('railgun.h.sepolia')}>
      <p>{t('railgun.sepolia.text')}</p>
      <div className="actions">
        <button type="button" className="btn" disabled={view.busy !== null || s.status === 'checking'} onClick={() => { void act.run(controller.checkSepolia()); }}>{t('railgun.sepolia.button')}</button>
      </div>
      <Refused of={act} />
      {s.status !== 'idle' && (
        <div role="status">
          {s.status === 'checking' && <p>{t('railgun.sepolia.checking')}</p>}
          {s.status === 'matches' && <p>{t('railgun.sepolia.matches', { block: s.block ?? '?' })}</p>}
          {s.status === 'matches' && s.shieldFeeBps !== null && s.unshieldFeeBps !== null && <p>{t('railgun.sepolia.fees', { shield: s.shieldFeeBps, unshield: s.unshieldFeeBps })}</p>}
          {s.status === 'failed' && <p>{t('railgun.sepolia.failed')}</p>}
        </div>
      )}
      {/* The answer of the check above has the same text. */}
      {s.error !== null && !answered && <English><SettlementErrorNotice error={s.error} /></English>}
      <details>
        <summary>{t('railgun.sepolia.details')}</summary>
        <dl className="details">
          {rows.map(([key, label, value]) => value === null ? null : <div key={key}><dt>{label}</dt><dd><Mono>{value}</Mono></dd></div>)}
        </dl>
      </details>
    </Panel>
  );
}
