import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../../../i18n/context';
import { SOURCE_LOCALE } from '../../../i18n/languages';
import { subscribeAppLock } from '../../../lib/appLock';
import { ACTION_PHASES, PHASE_PANEL, type PanelName, type Phase, type RailgunController, type Refusal, type ViewSnapshot } from '../contract';
import { StatusBadge } from '../ui/StatusBadge';
import { ActivityPanel, PaymentList } from './ActivityPanel';
import { ComposePanel } from './ComposePanel';
import { DangerPanel } from './DangerPanel';
import { OpenRequest, PayRequestPanel } from './PayRequestPanel';
import { ProgressPanel } from './ProgressPanel';
import { RecoveryPanel, RecoverySection } from './RecoveryPanel';
import { RequestPanel } from './RequestPanel';
import { ReviewPanel } from './ReviewPanel';
import { SeedPanel } from './SeedPanel';
import { SepoliaPanel } from './SepoliaPanel';
import { SetupPanel } from './SetupPanel';
import { AnswersContext, MainHeading, t, useMainFocus, type Answers, type PanelProps } from './shared';
import { UnlockPanel } from './UnlockPanel';
import { PublicWallet, WalletPanel } from './WalletPanel';

const MAIN: Readonly<Record<PanelName, (p: PanelProps) => ReactNode>> = {
  SetupPanel, UnlockPanel, SeedPanel, WalletPanel, ComposePanel, PayRequestPanel, ReviewPanel, ProgressPanel, ActivityPanel, RecoveryPanel, DangerPanel,
};

/** Changes when the user has to look at something new: another phase, operation or wallet step. A progress tick is not one. */
function focusKey(p: Phase): string {
  switch (p.k) {
    case 'compose': return `${p.k} ${p.op} ${p.from}`;
    case 'review': return `${p.k} ${String(p.repeat)}`;
    case 'restoring': return `${p.k} ${String(p.pass)}`;
    case 'seed-confirm': return `${p.k} ${p.purpose}`;
    case 'wallet': return `${p.k} ${String(p.index)} ${p.stage}`;
    default: return p.k;
  }
}

/** Phases without an open vault: a lock changes nothing there. */
const CLOSED: ReadonlySet<Phase['k']> = new Set(['checking', 'unsupported', 'unavailable', 'elsewhere', 'no-vault', 'locked', 'failed', 'wiping', 'wipe-failed']);

/** The RAILGUN view on a controller. It shows the snapshot and calls actions; it decides nothing itself. */
export function RailgunPanels({ controller }: { readonly controller: RailgunController }): ReactNode {
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { locale, t: say } = useI18nOptional() ?? SOURCE_TRANSLATOR;
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [locks, setLocks] = useState(0);
  // A lock of the app also locks here. The new key makes every panel again, so nothing that was typed or shown stays.
  useEffect(() => subscribeAppLock(() => { controller.lock(); setLocks((n) => n + 1); }), [controller]);
  const { phase, error } = view;
  const key = focusKey(phase);
  useMainFocus(key, root, heading);
  const [late, setLate] = useState<{ readonly refusal: Refusal; readonly at: string } | null>(null);
  if (late !== null && late.at !== key) setLate(null);
  const [placed, setPlaced] = useState<ViewSnapshot['error']>(null);
  const place = useCallback((e: NonNullable<ViewSnapshot['error']>) => {
    setPlaced(e);
    return () => { setPlaced((now) => (now === e ? null : now)); };
  }, []);
  const answers = useMemo((): Answers => {
    const now = (): string => focusKey(controller.getSnapshot().phase);
    return { key, now, late: late?.refusal ?? null, setLate: (r) => { setLate(r === null ? null : { refusal: r, at: now() }); }, error, placed, place };
  }, [controller, key, late, error, placed, place]);

  const name = phase.k === 'compose' && phase.from === 'request' ? 'PayRequestPanel' : PHASE_PANEL[phase.k];
  const Main = MAIN[name];
  const p: PanelProps = { controller, view };
  const provider = name === 'SetupPanel' ? undefined : view.providers[0];
  const ready = phase.k === 'ready';
  const open = !CLOSED.has(phase.k);
  const gate = phase.k === 'unsupported' || phase.k === 'unavailable';
  const canDelete = phase.k !== 'wipe-failed' && ACTION_PHASES.wipeAll.includes(phase.k) && (!gate || view.stored);
  return (
    <AnswersContext value={answers}>
      <div ref={root} className="rg-view">
        <h2>{t('railgun.nav')}</h2>
        {/* A safety text without a reviewed translation stays English. The reader is told so in the chosen language (V3-ASM-F7). */}
        {locale !== SOURCE_LOCALE && <p>{say('railgun.englishOnly')}</p>}
        <p className="notice notice-warn">{t('railgun.intro')}</p>
        {(provider !== undefined || open) && (
          <div className="actions rg-head">
            {provider !== undefined && <span lang="en" dir="ltr">{provider.name} <StatusBadge label={provider.badgeText} tone={provider.tone} /></span>}
            {open && <button type="button" className="btn" onClick={() => { controller.lock(); }}>{t('railgun.lock')}</button>}
          </div>
        )}
        <MainHeading value={heading}>
          <div key={`${String(locks)} ${name}`}>
            <Main {...p} />
            {(ready || phase.k === 'compose' || phase.k === 'not-sent') && <PublicWallet {...p} />}
            {ready && <><RequestPanel {...p} /><OpenRequest {...p} /><PaymentList {...p} /><RecoverySection {...p} /></>}
            {canDelete && <DangerPanel {...p} />}
          </div>
        </MainHeading>
        <SepoliaPanel {...p} />
      </div>
    </AnswersContext>
  );
}
