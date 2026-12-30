import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Mono } from '../../../components/Common';
import { sanitizeDisplayText } from '../../../lib/sanitize';
import { COMPOSE_OPERATIONS, type ShieldedWalletSnapshot } from '../contract';
import { BusyButton, Copy, Ltr, MainPanel, Panel, Refused, t, useAction, type PanelProps } from './shared';
import { BLOCK_TEXT, BUCKET_TEXT, OP_TEXT, OP_TITLE } from './texts';

/** Address, balances with the reason why a part cannot be spent, and the three operations. */
export function WalletPanel({ controller, view }: PanelProps): ReactNode {
  const id = useId();
  const { wallet } = view;
  return (
    <>
      <MainPanel view={view} title={t('railgun.h.wallet')}>
        {wallet !== null && (
          <>
            <p id={id}><strong>{t('railgun.wallet.address')}</strong></p>
            <p><Mono>{wallet.address}</Mono></p>
            <div className="actions"><Copy text={wallet.address} of={id} /></div>
            <p className="hint">{t('railgun.wallet.addressHint')}</p>
            {wallet.storage !== 'ok' && <p className="notice notice-warn">{t('railgun.block.storageReadOnly')}</p>}
          </>
        )}
      </MainPanel>
      {wallet !== null && <Balances controller={controller} view={view} wallet={wallet} />}
      {wallet !== null && <Move controller={controller} view={view} wallet={wallet} />}
    </>
  );
}

/** A base-unit amount is not given, only its text. It is zero when no digit in front of the symbol is above zero. */
const isZero = (amountText: string): boolean => !/[1-9]/.test(amountText.split(' ')[0] ?? '');

function Balances({ controller, view, wallet }: PanelProps & { readonly wallet: ShieldedWalletSnapshot }): ReactNode {
  const act = useAction();
  return (
    <Panel title={t('railgun.h.balances')}>
      {wallet.balances.map(({ asset, lines }) => (
        <dl key={asset.address} className="details">
          {lines.filter((l) => l.bucket === 'Spendable' || !isZero(l.amountText)).map((l) => (
            <div key={l.bucket}>
              <dt><Ltr>{l.amountText}</Ltr></dt>
              <dd>{t(BUCKET_TEXT[l.bucket])}</dd>
            </div>
          ))}
        </dl>
      ))}
      {/* Always there: a screen reader reads out a change in it, and not an element that comes with its text. */}
      <div role="status">
        <p className="hint">{wallet.asOfBlock === null ? t('railgun.wallet.noScan') : t('railgun.wallet.asOf', { block: String(wallet.asOfBlock) })}</p>
        {wallet.refreshing && <p className="hint">{t('railgun.wallet.refreshing')}</p>}
      </div>
      <div className="actions">
        <BusyButton busy={view.busy !== null} onClick={() => { void act.run(controller.refreshBalances()); }}>{t('railgun.wallet.refresh')}</BusyButton>
      </div>
      <Refused of={act} />
    </Panel>
  );
}

function Move({ controller, view, wallet }: PanelProps & { readonly wallet: ShieldedWalletSnapshot }): ReactNode {
  const act = useAction();
  const id = useId();
  const reasons = [...new Set(COMPOSE_OPERATIONS.map((op) => wallet.blocks[op]).filter((b) => b !== null))];
  return (
    <Panel title={t('railgun.h.move')}>
      {/* Each reason once. The buttons that it blocks point to it. */}
      {reasons.map((b) => <p key={b} id={`${id}-${b}`} className="notice notice-warn">{t(BLOCK_TEXT[b])}</p>)}
      <ul className="rg-ops">
        {COMPOSE_OPERATIONS.map((op) => {
          const blocked = wallet.blocks[op];
          return (
            <li key={op}>
              <button
                type="button" className="btn" disabled={blocked !== null || view.busy !== null} aria-describedby={`${id}-${op}${blocked === null ? '' : ` ${id}-${blocked}`}`}
                onClick={() => { void act.run(controller.startCompose(op)); }}
              >
                {t(OP_TITLE[op])}
              </button>
              <p id={`${id}-${op}`} className="hint">{t(OP_TEXT[op])}</p>
            </li>
          );
        })}
      </ul>
      <Refused of={act} />
    </Panel>
  );
}

/** The wallet that signs and pays the gas. It says in every state that its address is public (T19). */
export function PublicWallet({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const [searched, setSearched] = useState(false);
  const w = view.publicWallet;
  const busy = view.busy !== null || w.status === 'connecting';
  const find = async (): Promise<void> => { setSearched((await act.run(controller.findWallets())).ok); };
  // Connect, stop and disconnect take their own button away. The focus then goes to the heading of the panel, but only when it was lost.
  const heading = useRef<HTMLSpanElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    if (w.status !== 'connecting') pressed.current = false;
    const at = document.activeElement;
    if (at === null || at === document.body) heading.current?.focus();
  }, [w.status]);
  const disconnect = (): void => { pressed.current = true; void act.run(controller.disconnectWallet()); };
  const connect = (id: string): void => { pressed.current = true; void act.run(controller.connectWallet(id)); };
  return (
    <Panel title={t('railgun.h.publicWallet')} focus={heading}>
      <p>{t('railgun.public.why')}</p>
      {w.status === 'connected' && w.address !== null && (
        <>
          <p>{t('railgun.public.connected', { name: sanitizeDisplayText(w.name ?? '').text })}</p>
          <p><Mono>{w.address}</Mono></p>
          <div className="actions">
            <BusyButton busy={busy} onClick={disconnect}>{t('railgun.public.disconnect')}</BusyButton>
          </div>
        </>
      )}
      {w.status === 'connecting' && (
        <>
          <p role="status">{t('railgun.public.connecting')}</p>
          <div className="actions"><button type="button" className="btn" onClick={disconnect}>{t('railgun.public.stop')}</button></div>
        </>
      )}
      {w.status !== 'connected' && (
        <>
          <div className="actions">
            <BusyButton busy={busy} onClick={() => { void find(); }}>{t('railgun.public.find')}</BusyButton>
            {w.choices.map((c) => (
              <BusyButton key={c.id} className="btn btn-primary" busy={busy} onClick={() => { connect(c.id); }}>
                {c.icon !== null && <img src={c.icon} alt="" width={20} height={20} />} {t('railgun.public.connect', { name: sanitizeDisplayText(c.name).text })}
              </BusyButton>
            ))}
          </div>
          {searched && w.choices.length === 0 && <p role="status">{t('railgun.public.none')}</p>}
          {w.choices.filter((c) => c.conflict).map((c) => <p key={c.id} className="notice notice-warn">{t('wallet.warning.conflictingIdentity')}</p>)}
        </>
      )}
      <Refused of={act} />
    </Panel>
  );
}
