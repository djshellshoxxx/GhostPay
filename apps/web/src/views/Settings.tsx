import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import { findChain, rpcFailure } from '@ghostpay/chain-adapters';
import { MAX_DEVICE_SETTINGS_PINNED_SIGNERS } from '@ghostpay/qr-exchange';
import { SettingsLeaveGuard } from './SettingsDraft';
import { useSettingsValidation } from './useSettingsValidation';
import { CameraImporter } from '../components/CameraImporter';
import { QrFrame } from '../components/QrFrame';
import {
  applySettingsExchange, buildSettingsExport, DEFAULT_EXPORT_SECTIONS, defaultExchangeSelection, EXCHANGE_SECTIONS, exportSectionAvailable, withheldFromExport,
  exportSettingsExchange, needsTrustConfirmation, parseSettingsExchange, previewSettingsExchange, selectionChangesSomething, weakensPreferences,
  type ExchangeSection, type SettingsExchangePreview, type SettingsExchangeSelection, type SharedSettings,
} from '../lib/settingsExchange';
import { shortHex } from '../lib/format';
import type { MessageKey } from '../i18n/sourceCatalog';
import { Field, Notice } from '../components/Common';
import { MetadataRetentionControls } from '../components/MetadataRetentionControls';
import { DowngradeConfirm } from '../components/DowngradeConfirm';
import { clipboardDowngrades, downgradeIdentity, preferenceDowngrades, scanPrivacyDowngrades, sessionOnlyDowngrades, type Downgrade } from '../lib/privacyDowngrade';
import { displayMessage, captureUserMessage, type DisplayMessage, UserFacingError } from '../lib/errors';
import { checkDelayRange, checkRelayerUrl, checkRpcUrl, INVOICE_LINK_CLIPBOARD_DELAYS_SEC, invoiceLinkClipboardDelay, isRpcSessionOnly, rpcUrlLooksSecret, setRpcSessionOnly, storedRpcBlocker, type RpcSlot, type Settings as SettingsData } from '../lib/settings';
import { SCAN_PRIVACY_KEY, applyParanoidPreset, browserStorage, checkIndexerUrl, checkScanEndpoint, describeScanDisclosureMessages, loadScanPrivacy, saveScanPrivacy, type ScanPrivacySettings, type ScanTransportKind } from '../lib/scanPrivacy';
import { sameRpcSelection, savedRpcSelection, settingsRpcOptions } from '../lib/rpcTiming';
import { MAX_FLOOD_PER_BLOCK, PRIVACY_TRANSFER_WINDOW_BLOCKS, SCAN_LANES_KEY, loadScanLanes, saveScanLanes, type ScanLaneSettings } from '../lib/scanSpam';
import { useServices } from '../lib/services';
import { useApp } from '../state';
import { LanguagePicker } from '../i18n/LanguagePicker';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';

/** `typed`, with each chain whose saved value went from `before` to `after` showing the new one. */
function followMap(typed: Readonly<Record<string, string>>, before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): Record<string, string> {
  const out = { ...typed };
  for (const chain of Object.keys({ ...before, ...after })) if (before[chain] !== after[chain]) out[chain] = after[chain] ?? '';
  return out;
}

/**
 * TM4 ticks after the saved endpoints changed from `before` to `after`: for every chain whose endpoint changed (union of
 * both maps) the tick shows whether the endpoint now in use is session-only; every other tick is the user's unsaved
 * choice and stays.
 */
function reconcileTicks(ticked: Readonly<Record<string, boolean>>, before: SettingsData, after: SettingsData): Record<string, boolean> {
  const next: Record<string, boolean> = { ...ticked };
  for (const slot of ['primary', 'secondary'] as const) {
    const was = slot === 'primary' ? before.rpcUrls : before.rpcUrlsSecondary;
    const now = slot === 'primary' ? after.rpcUrls : after.rpcUrlsSecondary;
    for (const chainId of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (was[chainId] === now[chainId]) continue;
      const key = `${slot}:${chainId}`;
      const url = now[chainId];
      if (url !== undefined && url !== '' && isRpcSessionOnly(slot, chainId, url)) next[key] = true;
      else delete next[key];
    }
  }
  return next;
}

/** Chains whose saved endpoint in `slot` is kept for this tab session only (TM4). */
function sessionOnlyMarks(slot: RpcSlot, map: Readonly<Record<string, string>>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [chainId, url] of Object.entries(map)) if (url !== '' && isRpcSessionOnly(slot, chainId, url)) out[chainId] = true;
  return out;
}

/** Whether two endpoint maps differ. An emptied field is the same as one never filled. */
function urlsChanged(draft: Readonly<Record<string, string>>, filled: Readonly<Record<string, string>>): boolean {
  return Object.keys({ ...filled, ...draft }).some((chain) => (draft[chain] ?? '') !== (filled[chain] ?? ''));
}

/** Whether any option other than an endpoint map differs. */
function optionsChanged<T extends object>(draft: T, filled: T): boolean {
  return (Object.keys({ ...filled, ...draft }) as (keyof T)[]).some((key) => typeof draft[key] !== 'object' && !Object.is(draft[key], filled[key]));
}

function rpcDraftChanged(
  slot: RpcSlot, draft: Readonly<Record<string, string>>, saved: Readonly<Record<string, string>>, ticks: Readonly<Record<string, boolean>>,
): boolean {
  return Object.keys({ ...saved, ...draft }).some((chain) => {
    const url = saved[chain] ?? '';
    if ((draft[chain] ?? '') !== url) return true;
    return url !== '' && (ticks[`${slot}:${chain}`] === true) !== isRpcSessionOnly(slot, chain, url);
  });
}

/** Why an RPC test failed. Only a closed set of reasons, an HTTP status and a wait reach the page. */
function rpcTestFailure(err: unknown): DisplayMessage {
  const failure = rpcFailure(err);
  switch (failure?.kind) {
    case 'timeout': return { key: 'torNetwork.failure.timeout' };
    case 'network': return { key: 'torNetwork.failure.unreachable' };
    case 'unusable': return { key: 'torNetwork.failure.unusable' };
    case 'http': return { key: 'torNetwork.failure.http', values: { status: String(failure.status) } };
    case 'rate-limited': {
      const seconds = Math.ceil((failure.retryAfterMs ?? 0) / 1000);
      if (seconds === 0) return { key: 'torNetwork.failure.rateLimited' };
      return seconds < 120
        ? { key: 'torNetwork.failure.rateLimitedSeconds', values: { count: seconds } }
        : { key: 'torNetwork.failure.rateLimitedMinutes', values: { count: Math.ceil(seconds / 60) } };
    }
    case undefined: return err instanceof Error && err.name === 'ChainAdapterError' ? { key: 'settings.rpc.failed' } : captureUserMessage(err);
  }
}

export function Settings(): ReactNode {
  const app = useApp();
  const services = useServices();
  // Settings is also rendered directly by component tests; those isolated renders intentionally use source English.
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const s = app.settings;
  const validation = useSettingsValidation();
  const [rpc, setRpc] = useState<Record<string, string>>({ ...s.rpcUrls });
  const [rpc2, setRpc2] = useState<Record<string, string>>({ ...s.rpcUrlsSecondary });
  // TM4: chains whose endpoint the user keeps for this page session only (never written to localStorage or exported).
  const [sessionOnly, setSessionOnly] = useState<Record<string, boolean>>(() => {
    const out: Record<string, boolean> = {};
    for (const [slot, map] of [['primary', s.rpcUrls], ['secondary', s.rpcUrlsSecondary]] as const) {
      for (const [k, v] of Object.entries(map)) if (isRpcSessionOnly(slot, k, v)) out[`${slot}:${k}`] = true;
    }
    return out;
  });
  const uid = useId();
  const [relayer, setRelayer] = useState(s.relayerUrl);
  const [minSec, setMinSec] = useState(s.delayMinSec);
  const [maxSec, setMaxSec] = useState(s.delayMaxSec);
  const [lock, setLock] = useState(s.lockTimeoutMin);
  const [theme, setTheme] = useState<SettingsData['theme']>(s.theme);
  const [clipboardDelaySec, setClipboardDelaySec] = useState(s.invoiceLinkClipboardDelaySec);
  const [autoClear, setAutoClear] = useState(s.autoClearFragment);
  const [pins, setPins] = useState(s.pinnedSigners.join('\n'));
  const pinnedSigners = useMemo(() => [...new Set(pins.split('\n').map((line) => line.trim().toLowerCase()).filter(Boolean))], [pins]);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warn'; text: DisplayMessage } | undefined>(undefined);
  const [checks, setChecks] = useState<Record<string, DisplayMessage>>({});
  // A save that would lower a protection waits here for an explicit confirmation (no silent downgrades).
  const saveButton = useRef<HTMLButtonElement>(null);
  const [downgradeFocus, setDowngradeFocus] = useState(0);
  // A public summary intentionally omits endpoint URLs. Invalidate even an identical summary if a field changed.
  const revision = useMemo(() => ({}), [s, rpc, rpc2, sessionOnly, relayer, minSec, maxSec, lock, theme, clipboardDelaySec, autoClear, pins]);
  const [downgrade, setDowngrade] = useState<{ readonly list: readonly Downgrade[]; readonly revision: object }>();
  const pendingTests = useRef(new Map<string, AbortController>());
  const dirty = rpcDraftChanged('primary', rpc, s.rpcUrls, sessionOnly) || rpcDraftChanged('secondary', rpc2, s.rpcUrlsSecondary, sessionOnly) ||
    relayer !== s.relayerUrl || minSec !== s.delayMinSec || maxSec !== s.delayMaxSec ||
    lock !== s.lockTimeoutMin || theme !== s.theme || autoClear !== s.autoClearFragment ||
    clipboardDelaySec !== s.invoiceLinkClipboardDelaySec || pins !== s.pinnedSigners.join('\n');
  const [scanDirty, setScanDirty] = useState(false);
  const saveScan = useRef<() => boolean>(null);

  // The saved values this form last followed. Another tab's save is shown wherever it changed one, so that saving this
  // form cannot put the old value back; fields it did not change keep what was typed.
  const followed = useRef(s);
  useEffect(() => {
    const before = followed.current;
    if (before === s) return;
    followed.current = s;
    setDowngrade(undefined);
    let changed = false;
    const follow = <K extends keyof SettingsData>(key: K, show: (value: SettingsData[K]) => void): void => {
      if (JSON.stringify(before[key]) === JSON.stringify(s[key])) return;
      changed = true;
      show(s[key]);
    };
    follow('rpcUrls', (to) => { setRpc((typed) => followMap(typed, before.rpcUrls, to)); });
    follow('rpcUrlsSecondary', (to) => { setRpc2((typed) => followMap(typed, before.rpcUrlsSecondary, to)); });
    // TM4: where a saved endpoint changed, the tick shows whether the endpoint now in use is session-only, never a stale
    // choice; elsewhere the user's unsaved tick stays. Never dropping a tick blindly keeps a resurfacing session-only
    // endpoint from being written to storage by the next ordinary save.
    if (JSON.stringify(before.rpcUrls) !== JSON.stringify(s.rpcUrls) || JSON.stringify(before.rpcUrlsSecondary) !== JSON.stringify(s.rpcUrlsSecondary)) {
      setSessionOnly((ticked) => reconcileTicks(ticked, before, s));
    }
    follow('relayerUrl', setRelayer);
    follow('delayMinSec', setMinSec);
    follow('delayMaxSec', setMaxSec);
    follow('lockTimeoutMin', setLock);
    follow('theme', setTheme);
    follow('invoiceLinkClipboardDelaySec', setClipboardDelaySec);
    follow('autoClearFragment', setAutoClear);
    follow('pinnedSigners', (to) => { setPins(to.join('\n')); });
    if (changed) setMessage({ kind: 'warn', text: { key: 'settings.changedElsewhere' } });
  }, [s]);

  const invalidateTest = (key: string): void => {
    pendingTests.current.get(key)?.abort();
    pendingTests.current.delete(key);
    setChecks((current) => { const next = { ...current }; delete next[key]; return next; });
  };

  // A settings change or navigation revokes pending requests, even before a retry is sent.
  const clearValidation = validation.clear;
  useEffect(() => {
    const pending = pendingTests.current;
    clearValidation();
    setChecks({});
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    };
  }, [s, clearValidation]);

  const onSave = (e: FormEvent): void => {
    e.preventDefault();
    // While a downgrade waits for its confirmation, submitting the form again (Enter in a field) never saves.
    if (downgrade !== undefined) {
      setDowngradeFocus((n) => n + 1);
      return;
    }
    save(undefined);
  };

  /**
   * Validates and saves; a save that lowers a protection is saved only with `confirmed` matching exactly that list.
   * True only when the settings are stored.
   */
  const save = (confirmed: string | undefined): boolean => {
    let field = '';
    validation.clear();
    setMessage(undefined);
    try {
      const readUrls = (values: Record<string, string>, kind: RpcSlot): Record<string, string> => {
        const saved = kind === 'primary' ? s.rpcUrls : s.rpcUrlsSecondary;
        const urls: Record<string, string> = {};
        for (const [chainId, url] of Object.entries(values)) {
          if (url.trim() === '') continue;
          field = `${kind}-${chainId}`;
          // An inactive chain without a row cannot be repaired here. Preserve only its unchanged migration blocker.
          const keep = saved[chainId] === url && !services.chains.some((c) => String(c.chainId) === chainId) &&
            findChain(Number(chainId))?.enabled !== true && storedRpcBlocker(url, kind === 'secondary') === url;
          urls[chainId] = keep ? url : checkRpcUrl(url);
        }
        return urls;
      };
      const rpcUrls = readUrls(rpc, 'primary');
      const rpcUrlsSecondary = readUrls(rpc2, 'secondary');
      field = 'relayer';
      const relayerUrl = checkRelayerUrl(relayer);
      field = !Number.isInteger(minSec) || minSec < 0 || minSec > 86400 ? 'minSec' : 'maxSec';
      checkDelayRange(minSec, maxSec);
      field = 'lock';
      const lockTimeoutMin = lock;
      if (!Number.isInteger(lockTimeoutMin) || lockTimeoutMin < 1 || lockTimeoutMin > 240) throw new UserFacingError({ key: 'settings.error.lock' });
      // i18n-use: settings.error.pins settings.error.pinLimit
      field = 'pins';
      if (pinnedSigners.length > MAX_DEVICE_SETTINGS_PINNED_SIGNERS) {
        throw new UserFacingError({ key: 'settings.error.pinLimit', values: { limit: String(MAX_DEVICE_SETTINGS_PINNED_SIGNERS) } });
      }
      if (pinnedSigners.some((pin) => !/^(?:02|03)[0-9a-f]{64}$/.test(pin))) throw new UserFacingError({ key: 'settings.error.pins' });
      field = '';
      const next: SettingsData = {
        rpcUrls, rpcUrlsSecondary, relayerUrl, delayMinSec: minSec, delayMaxSec: maxSec,
        lockTimeoutMin, theme, autoClearFragment: autoClear, invoiceLinkClipboardDelaySec: clipboardDelaySec, pinnedSigners,
      };
      const weaker = [
        ...sessionOnlyDowngrades(
          { primary: sessionOnlyMarks('primary', s.rpcUrls), secondary: sessionOnlyMarks('secondary', s.rpcUrlsSecondary) },
          next,
          (slot, chainId) => sessionOnly[`${slot}:${chainId}`] === true,
          (chainId) => services.chains.find((c) => String(c.chainId) === chainId)?.name ?? chainId,
        ),
        ...preferenceDowngrades(s, next),
        ...clipboardDowngrades(s, next),
      ];
      if (weaker.length > 0 && confirmed !== downgradeIdentity(weaker)) {
        setMessage(undefined);
        setDowngrade({ list: weaker, revision });
        return false;
      }
      // Retention choices are committed only after the whole form validated AND updateSettings found no newer save from
      // another tab (it runs `commit` after that check): a rejected or refused form never changes a session-only
      // decision, and the refused form's endpoint never reaches the adopted settings.
      const saved = app.updateSettings(next, () => {
        for (const [slot, map] of [['primary', rpcUrls], ['secondary', rpcUrlsSecondary]] as const) {
          const known = slot === 'primary' ? rpc : rpc2;
          for (const k of Object.keys(known)) setRpcSessionOnly(slot, k, sessionOnly[`${slot}:${k}`] === true ? map[k] : undefined);
        }
      });
      followed.current = next;
      // Compare subsequent edits against the normalized values that were actually applied.
      setRpc(rpcUrls);
      setRpc2(rpcUrlsSecondary);
      setRelayer(relayerUrl);
      setPins(pinnedSigners.join('\n'));
      setMessage(saved ? { kind: 'ok', text: { key: 'settings.saved' } } : { kind: 'warn', text: { key: app.isSettingsSaveUnconfirmed?.() ? 'settings.saveUnconfirmed' : 'settings.storageUnavailable' } });
      if (saved) app.announce(t('settings.announce'));
      return saved;
    } catch (err) {
      const text = captureUserMessage(err);
      if (!validation.reject(field, text)) setMessage({ kind: 'error', text });
      return false;
    }
  };

  /** Save and leave: the same saves as the two buttons. A refusal or confirm step of either form keeps the user here. */
  const saveBeforeLeaving = (): boolean => {
    if (dirty) {
      // The reason is shown next to this button. A rejected field or a confirm step then takes the focus itself.
      saveButton.current?.focus();
      if (!save(undefined)) return false;
    }
    return !scanDirty || saveScan.current?.() === true;
  };

  const confirmDowngrade = (): void => {
    const shown = downgrade;
    saveButton.current?.focus();
    setDowngrade(undefined);
    // Re-validated against the form as it is now: a different set of downgrades is shown again, never saved.
    if (shown !== undefined) save(shown.revision === revision ? downgradeIdentity(shown.list) : undefined);
  };

  /** Cancel: nothing is saved and every lowered field shows its saved value again; other unsaved edits stay. */
  const cancelDowngrade = (): void => {
    saveButton.current?.focus();
    for (const d of downgrade?.list ?? []) {
      if (d.kind === 'lock') setLock(s.lockTimeoutMin);
      else if (d.kind === 'autoClear') setAutoClear(s.autoClearFragment);
      else if (d.kind === 'delays') { setMinSec(s.delayMinSec); setMaxSec(s.delayMaxSec); }
      else if (d.kind === 'clipboard') setClipboardDelaySec(s.invoiceLinkClipboardDelaySec);
      else if (d.kind === 'sessionOnly') { const key = `${d.slot}:${d.chainId}`; setSessionOnly((ticked) => ({ ...ticked, [key]: true })); }
    }
    setDowngrade(undefined);
    setMessage({ kind: 'warn', text: { key: 'settings.downgrade.cancelled' } });
  };

  const rpcTest = (chainId: number, slot: RpcSlot): ReactNode => {
    const chain = services.chains.find((c) => c.chainId === chainId);
    const url = (slot === 'primary' ? rpc : rpc2)[String(chainId)] ?? '';
    if (chain === undefined || (slot === 'secondary' && url.trim() === '')) return null;
    const key = `${slot}-${String(chainId)}`;
    const label = t(slot === 'primary' ? 'settings.rpc.test' : 'settings.rpc.testSecondary', { chain: chain.name });
    const test = async (): Promise<void> => {
      pendingTests.current.get(key)?.abort();
      const controller = new AbortController();
      pendingTests.current.set(key, controller);
      const report = (result: DisplayMessage): void => {
        if (!controller.signal.aborted) setChecks((current) => ({ ...current, [key]: result }));
      };
      report({ key: 'settings.rpc.checking' });
      try {
        const selection = savedRpcSelection();
        await services.createRpc(chain, checkRpcUrl(url), settingsRpcOptions(selection, controller.signal));
        if (!sameRpcSelection(selection)) { report({ key: 'settings.changedElsewhere' }); return; }
        report({ key: 'settings.rpc.connected' });
      } catch (err) {
        report(rpcTestFailure(err));
      } finally {
        if (pendingTests.current.get(key) === controller) pendingTests.current.delete(key);
      }
    };
    return (
      <div className="rpc-test-row">
        <button type="button" className="btn" aria-describedby={`${uid}-rpc-test-notice`} onClick={() => { void test(); }}>{label}</button>
        <p role="status" aria-label={label} className="hint">{displayMessage(checks[key] ?? '', t)}</p>
      </div>
    );
  };

  const sessionToggle = (slot: RpcSlot, chainId: string, chain: string, value: string, saved: string | undefined): ReactNode => {
    if (value.trim() === '') return null;
    const key = `${slot}:${chainId}`;
    const stored = saved !== undefined && saved === value && !isRpcSessionOnly(slot, chainId, value);
    return (
      <div className="stack">
        {rpcUrlLooksSecret(value) && <Notice kind="warn">{t(stored ? 'settings.rpc.secretStored' : 'settings.rpc.secretWarning')}</Notice>}
        <div className="check">
          <input id={`${uid}-so-${slot}-${chainId}`} type="checkbox" checked={sessionOnly[key] === true} onChange={(e) => { setSessionOnly({ ...sessionOnly, [key]: e.target.checked }); }} />
          <label htmlFor={`${uid}-so-${slot}-${chainId}`}>{t(slot === 'primary' ? 'settings.rpc.sessionOnly' : 'settings.rpc.sessionOnlySecondary', { chain })}</label>
        </div>
      </div>
    );
  };

  return (
    <section aria-labelledby="set-h">
      <h2 id="set-h">{t('settings.title')}</h2>
      {i18n !== undefined && <LanguagePicker />}
      <Notice kind="info">
        {t('settings.notice.plaintext')}
      </Notice>
      <Notice kind="warn" title={t('settings.outside.title')}>
        {t('settings.outside.body')}
      </Notice>
      {/* #287 item 4: device-local, default-off preferences for closing on-screen previews; they save immediately. */}
      <MetadataRetentionControls manual={false} />
      <MetadataRetentionControls scope="proof" manual={false} />
      <form onSubmit={onSave} onChange={validation.clear} className="stack" noValidate>
        <fieldset>
          <legend>{t('settings.rpc.legend')}</legend>
          <p className="hint">{t('settings.rpc.hint')}</p>
          <p className="hint" id={`${uid}-rpc-test-notice`}>{t('settings.rpc.testDisclosure')}</p>
          {services.chains.map((c) => (
            <div key={c.chainId} className="rpc-row">
              <Field error={validation.fieldError(`primary-${String(c.chainId)}`)} label={t('settings.rpc.url', { chain: c.name })} help={{ label: t('help.about', { control: t('settings.rpc.url', { chain: c.name }) }), text: t('help.rpc') }}>
                {(id, describedBy) => <input id={id} {...validation.control(`primary-${String(c.chainId)}`)} aria-describedby={describedBy} type="url" autoComplete="off" dir="ltr" spellCheck={false} value={rpc[String(c.chainId)] ?? ''} onChange={(e) => { invalidateTest(`primary-${String(c.chainId)}`); setRpc({ ...rpc, [String(c.chainId)]: e.target.value }); }} />}
              </Field>
              {sessionToggle('primary', String(c.chainId), c.name, rpc[String(c.chainId)] ?? '', s.rpcUrls[String(c.chainId)])}
              <Field error={validation.fieldError(`secondary-${String(c.chainId)}`)} label={t('settings.rpc.secondary.label', { chain: c.name })} hint={t('settings.rpc.secondary.hint')}>
                {(id, d) => <input id={id} {...validation.control(`secondary-${String(c.chainId)}`)} aria-describedby={d} type="url" autoComplete="off" dir="ltr" spellCheck={false} value={rpc2[String(c.chainId)] ?? ''} onChange={(e) => { invalidateTest(`secondary-${String(c.chainId)}`); setRpc2({ ...rpc2, [String(c.chainId)]: e.target.value }); }} />}
              </Field>
              {sessionToggle('secondary', String(c.chainId), c.name, rpc2[String(c.chainId)] ?? '', s.rpcUrlsSecondary[String(c.chainId)])}
              {rpcTest(c.chainId, 'primary')}
              {rpcTest(c.chainId, 'secondary')}
            </div>
          ))}
        </fieldset>
        <fieldset>
          <legend>{t('settings.relayer.legend')}</legend>
          <Field error={validation.fieldError('relayer')} label={t('settings.relayer.label')} hint={t('settings.relayer.hint')}>
            {(id, d) => <input id={id} {...validation.control('relayer')} aria-describedby={d} type="url" autoComplete="off" spellCheck={false} value={relayer} onChange={(e) => { setRelayer(e.target.value); }} />}
          </Field>
        </fieldset>
        <fieldset>
          <legend>{t('settings.delay.legend')}</legend>
          <Field error={validation.fieldError('minSec')} label={t('settings.delay.min')}>{(id, d) => <input id={id} aria-describedby={d} {...validation.control('minSec')} type="number" min={0} value={Number.isNaN(minSec) ? '' : minSec} onChange={(e) => { setMinSec(e.target.valueAsNumber); }} />}</Field>
          <Field error={validation.fieldError('maxSec')} label={t('settings.delay.max')}>{(id, d) => <input id={id} aria-describedby={d} {...validation.control('maxSec')} type="number" min={0} value={Number.isNaN(maxSec) ? '' : maxSec} onChange={(e) => { setMaxSec(e.target.valueAsNumber); }} />}</Field>
          {Number.isFinite(minSec) && Number.isFinite(maxSec) && <p className="hint">{t('settings.delay.range', { min: minSec, max: maxSec })}</p>}
        </fieldset>
        <fieldset>
          <legend>{t('settings.safety.legend')}</legend>
          <Field error={validation.fieldError('lock')} label={t('settings.lock.idleLabel')} hint={t('settings.lock.keysHint')}>
            {(id, d) => <input id={id} {...validation.control('lock')} aria-describedby={d} type="number" min={1} max={240} value={Number.isNaN(lock) ? '' : lock} onChange={(e) => { setLock(e.target.valueAsNumber); }} />}
          </Field>
          {Number.isFinite(lock) && <p className="hint">{t('settings.lock.summary', { minutes: lock })}</p>}
          <Field label={t('settings.theme.label')}>
            {(id) => (
              <select id={id} value={theme} onChange={(e) => { setTheme(e.target.value as SettingsData['theme']); }}>
                <option value="system">{t('settings.theme.system')}</option>
                <option value="light">{t('settings.theme.light')}</option>
                <option value="dark">{t('settings.theme.dark')}</option>
              </select>
            )}
          </Field>
          <div className="check">
            <input id="autoclear" type="checkbox" checked={autoClear} onChange={(e) => { setAutoClear(e.target.checked); }} />
            <label htmlFor="autoclear">{t('settings.autoclear.label')}</label>
          </div>
          <Field label={t('settings.invoiceClipboard.label')} hint={t('settings.invoiceClipboard.hint')}>
            {(id, describedBy) => (
              <select id={id} aria-describedby={describedBy} value={clipboardDelaySec}
                onChange={(e) => { setClipboardDelaySec(invoiceLinkClipboardDelay(Number(e.target.value))); }}>
                <option value={0}>{t('settings.invoiceClipboard.off')}</option>
                {INVOICE_LINK_CLIPBOARD_DELAYS_SEC.map((seconds) => (
                  <option key={seconds} value={seconds}>{t('settings.invoiceClipboard.seconds', { seconds })}</option>
                ))}
              </select>
            )}
          </Field>
          <Field error={validation.fieldError('pins')} label={t('settings.pins.label')} hint={t('settings.pins.hint')}>
            {(id, d) => <textarea id={id} {...validation.control('pins')} aria-describedby={d} rows={3} spellCheck={false} value={pins} onChange={(e) => { setPins(e.target.value); }} />}
          </Field>
          <p className="hint">{t('settings.pins.count', { count: pinnedSigners.length })}</p>
        </fieldset>
        {downgrade !== undefined && <DowngradeConfirm list={downgrade.list} focusRequest={downgradeFocus} t={t} onConfirm={confirmDowngrade} onCancel={cancelDowngrade} />}
        <button ref={saveButton} type="submit" className="btn btn-primary">{t('settings.save')}</button>
        {dirty && <p role="status">{t('settings.unsaved')}</p>}
        {message !== undefined && (message.kind !== 'ok' || !dirty) && <Notice kind={message.kind}>{displayMessage(message.text, t)}</Notice>}
      </form>
      <ScanPrivacySection saveRef={saveScan} onDirty={setScanDirty} />
      <SettingsLeaveGuard dirty={dirty || scanDirty} reviewed={revision} save={saveBeforeLeaving} />
      <SettingsExchangeSection onApplied={(next, applied) => {
        // Only the form fields of applied sections follow the import; other unsaved edits stay as typed.
        followed.current = next;
        setDowngrade(undefined);
        if (applied.preferences === true) { setMinSec(next.delayMinSec); setMaxSec(next.delayMaxSec); setLock(next.lockTimeoutMin); setTheme(next.theme); setAutoClear(next.autoClearFragment); }
        if (applied.rpcUrls === true) setRpc({ ...next.rpcUrls });
        if (applied.rpcUrlsSecondary === true) setRpc2({ ...next.rpcUrlsSecondary });
        // Imported endpoints replace session-only ones: updateSettings dropped their marks, the ticks follow.
        setSessionOnly((ticked) => reconcileTicks(ticked, app.settings, next));
        if (applied.relayerUrl === true) setRelayer(next.relayerUrl);
        if ((applied.addSigners ?? []).length > 0 || applied.removeSigners === true) setPins(next.pinnedSigners.join('\n'));
        setMessage(undefined);
      }} />
    </section>
  );
}

// i18n-use: settings.exchange.section.preferences settings.exchange.section.rpcUrls settings.exchange.section.rpcUrlsSecondary settings.exchange.section.relayerUrl settings.exchange.section.pinnedSigners settings.exchange.yes settings.exchange.no
const SECTION_LABEL: Readonly<Record<ExchangeSection, MessageKey>> = {
  preferences: 'settings.exchange.section.preferences',
  rpcUrls: 'settings.exchange.section.rpcUrls',
  rpcUrlsSecondary: 'settings.exchange.section.rpcUrlsSecondary',
  relayerUrl: 'settings.exchange.section.relayerUrl',
  pinnedSigners: 'settings.exchange.section.pinnedSigners',
};
const THEME_LABEL: Readonly<Record<SettingsData['theme'], MessageKey>> = { system: 'settings.theme.system', light: 'settings.theme.light', dark: 'settings.theme.dark' };
const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url; } };
const fingerprint = (key: string): string => shortHex(key, 10, 8);

/**
 * My-devices transfer. Export: explicit section checklist (preferences preselected) with an exact listing of the
 * payload. Import: parse, per-section current-vs-imported review with endpoint and trust sections unticked, a second
 * confirmation for relayer and signer changes, then one validated save. Scanning alone never applies anything, and
 * no imported endpoint is contacted while reviewing.
 */
function SettingsExchangeSection({ onApplied }: { readonly onApplied: (next: SettingsData, applied: SettingsExchangeSelection) => void }): ReactNode {
  const app = useApp();
  const services = useServices();
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const s = app.settings;
  const uid = useId();
  const chainIds = useMemo(() => services.chains.map((c) => c.chainId), [services.chains]);
  const chainLabel = (chainId: string): string => services.chains.find((c) => String(c.chainId) === chainId)?.name ?? chainId;
  const [sections, setSections] = useState<readonly ExchangeSection[]>(DEFAULT_EXPORT_SECTIONS);
  const [transfer, setTransfer] = useState<string | undefined>();
  const [exportError, setExportError] = useState<DisplayMessage | undefined>();
  const [preview, setPreview] = useState<SettingsExchangePreview | undefined>();
  const [selection, setSelection] = useState<SettingsExchangeSelection>({});
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warn'; text: DisplayMessage } | undefined>(undefined);

  // A saved-settings change invalidates both an imported review and an already displayed export.
  useEffect(() => { setPreview(undefined); setTransfer(undefined); setExportError(undefined); setConfirming(false); }, [s, chainIds]);

  const prefsValue = (p: SharedSettings): string => t('settings.exchange.prefsValue', {
    min: p.delayMinSec, max: p.delayMaxSec, minutes: p.lockTimeoutMin, theme: t(THEME_LABEL[p.theme]),
    autoclear: t(p.autoClearFragment ? 'settings.exchange.yes' : 'settings.exchange.no'),
  });
  const relayerValue = (url: string): string => (url === '' ? t('settings.exchange.none') : url);
  const included = buildSettingsExport(s, sections, chainIds);
  const listing: string[] = [];
  const item = (section: ExchangeSection, value: string): void => { listing.push(t('settings.exchange.item', { label: t(SECTION_LABEL[section]), value })); };
  if (included.preferences !== undefined) item('preferences', prefsValue(included.preferences));
  for (const section of ['rpcUrls', 'rpcUrlsSecondary'] as const) {
    for (const [chainId, url] of Object.entries(included[section] ?? {})) item(section, t('settings.exchange.chainHost', { chain: chainLabel(chainId), chainId, host: hostOf(url) }));
  }
  if (included.relayerUrl !== undefined) item('relayerUrl', included.relayerUrl === '' ? t('settings.exchange.noRelayer') : hostOf(included.relayerUrl));
  for (const key of included.pinnedSigners ?? []) item('pinnedSigners', fingerprint(key));
  const endpointsIncluded = included.rpcUrls !== undefined || included.rpcUrlsSecondary !== undefined || (included.relayerUrl ?? '') !== '';

  const toggleSection = (section: ExchangeSection, on: boolean): void => {
    setSections((current) => (on ? [...current.filter((x) => x !== section), section] : current.filter((x) => x !== section)));
    setTransfer(undefined); setExportError(undefined);
  };
  const onExport = (): void => {
    try { setTransfer(exportSettingsExchange(s, sections, chainIds)); setExportError(undefined); }
    catch (err) { setTransfer(undefined); setExportError(captureUserMessage(err)); }
  };

  const select = (patch: SettingsExchangeSelection): void => { setSelection((current) => ({ ...current, ...patch })); setConfirming(false); };
  const discard = (): void => { setPreview(undefined); setConfirming(false); };
  const doApply = (): void => {
    if (preview === undefined) return;
    let next: SettingsData;
    let saved: boolean;
    // Validate everything first, then one save call; any failure leaves settings and form fields untouched.
    try {
      next = applySettingsExchange(app.settings, preview, selection);
      // An imported code carries no session-only choice; updateSettings drops marks for endpoints it replaces.
      saved = app.updateSettings(next, () => undefined);
    } catch (err) {
      setConfirming(false);
      setMessage({ kind: 'error', text: err instanceof UserFacingError ? captureUserMessage(err) : { key: 'settings.exchange.applyFailed' } });
      return;
    }
    onApplied(next, selection);
    setPreview(undefined); setConfirming(false);
    setMessage(saved ? { kind: 'ok', text: { key: 'settings.saved' } } : { kind: 'warn', text: { key: app.isSettingsSaveUnconfirmed?.() ? 'settings.saveUnconfirmed' : 'settings.storageUnavailable' } });
  };
  const onApply = (): void => {
    if (preview !== undefined && needsTrustConfirmation(preview, selection) && !confirming) { setConfirming(true); return; }
    doApply();
  };

  const sectionToggle = (section: 'preferences' | 'rpcUrls' | 'rpcUrlsSecondary' | 'relayerUrl'): ReactNode => (
    <div className="check">
      <input id={`${uid}-apply-${section}`} type="checkbox" checked={selection[section] === true} onChange={(e) => { select({ [section]: e.target.checked }); }} />
      <label htmlFor={`${uid}-apply-${section}`}>{t('settings.exchange.applySection', { section: t(SECTION_LABEL[section]) })}</label>
    </div>
  );
  const unchanged = <p className="hint">{t('settings.exchange.unchanged')}</p>;
  const table = (rows: readonly { readonly key: string; readonly label: string; readonly current: string; readonly incoming: string; readonly changed: boolean }[]): ReactNode => (
    <table>
      <thead><tr><th scope="col">{t('settings.exchange.column.setting')}</th><th scope="col">{t('settings.exchange.column.current')}</th><th scope="col">{t('settings.exchange.column.incoming')}</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.key}><th scope="row">{r.label}</th><td dir="ltr">{r.current}</td><td dir="ltr">{r.incoming}{!r.changed && <> ({t('settings.exchange.unchanged')})</>}</td></tr>
      ))}</tbody>
    </table>
  );
  const mapSection = (section: 'rpcUrls' | 'rpcUrlsSecondary'): ReactNode => {
    const diff = preview?.[section];
    if (diff === undefined) return null;
    return (
      <fieldset key={section}>
        <legend>{t(SECTION_LABEL[section])}</legend>
        {table(diff.entries.map((e) => ({ key: e.chainId, label: t('settings.exchange.chainHost', { chain: chainLabel(e.chainId), chainId: e.chainId, host: hostOf(e.incoming) }),
          current: e.current ?? t('settings.exchange.none'), incoming: e.incoming, changed: e.changed })))}
        <p className="hint">{t('settings.exchange.rpcMergeHint')}</p>
        {diff.changed ? sectionToggle(section) : unchanged}
      </fieldset>
    );
  };
  const signers = preview?.pinnedSigners;
  const adds = selection.addSigners ?? [];
  const canApply = preview !== undefined && selectionChangesSomething(preview, selection);

  return (
    <section className="panel" aria-labelledby="settings-transfer-h">
      <h3 id="settings-transfer-h">{t('settings.exchange.title')}</h3>
      <p>{t('settings.exchange.description')}</p>
      <fieldset>
        <legend>{t('settings.exchange.exportLegend')}</legend>
        <p className="hint">{t('settings.exchange.exportHint')}</p>
        {EXCHANGE_SECTIONS.map((section) => {
          const available = exportSectionAvailable(s, section, chainIds);
          const withheld = withheldFromExport(s, section, chainIds);
          const id = `${uid}-export-${section}`;
          return (
            <div className="check" key={section}>
              <input id={id} type="checkbox" disabled={!available} checked={available && sections.includes(section)} aria-describedby={available ? undefined : `${id}-empty`} onChange={(e) => { toggleSection(section, e.target.checked); }} />
              <label htmlFor={id}>{t(SECTION_LABEL[section])}</label>
              {!available && withheld.length === 0 && <span id={`${id}-empty`} className="hint"> {t('settings.exchange.nothingSaved')}</span>}
              {withheld.length > 0 && (
                <span id={available ? undefined : `${id}-empty`} className="hint">
                  {' '}{section === 'relayerUrl' ? t('settings.exchange.withheldRelayer') : t('settings.exchange.withheldSecret', { chains: withheld.map((c) => chainLabel(c)).join(', ') })}
                </span>
              )}
            </div>
          );
        })}
        <h4>{t('settings.exchange.includedHeading')}</h4>
        {listing.length === 0 ? <p>{t('settings.exchange.includedNothing')}</p> : <ul aria-label={t('settings.exchange.includedHeading')}>{listing.map((line, i) => <li key={i} dir="auto">{line}</li>)}</ul>}
        {endpointsIncluded && <Notice kind="warn">{t('settings.exchange.privacyWarning')}</Notice>}
        <button type="button" className="btn" disabled={listing.length === 0} onClick={onExport}>{t('settings.exchange.export')}</button>
        {exportError !== undefined && <Notice kind="error">{displayMessage(exportError, t)}</Notice>}
      </fieldset>
      {transfer !== undefined && <><QrFrame kind="device" text={transfer} caption={t('settings.exchange.title')} allowExport={!sections.some((x) => x === 'rpcUrls' || x === 'rpcUrlsSecondary' || x === 'relayerUrl')} /><button type="button" className="btn" onClick={() => { setTransfer(undefined); }}>{t('settings.exchange.hide')}</button></>}
      <CameraImporter label={t('settings.exchange.import')} scopeKey={s} onInputChange={discard} onText={(text, signal) => {
        const incoming = parseSettingsExchange(text, chainIds);
        if (signal.aborted) return false;
        const next = previewSettingsExchange(app.settings, incoming, chainIds);
        setPreview(next); setSelection(defaultExchangeSelection(next)); setConfirming(false); setMessage(undefined); return true;
      }} />
      {preview !== undefined && <div>
        <h4>{t('settings.exchange.review')}</h4>
        <p className="hint">{t('settings.exchange.reviewHint')}</p>
        {!preview.changed && <p role="status">{t('settings.exchange.noChanges')}</p>}
        {preview.preferences !== undefined && <fieldset>
          <legend>{t(SECTION_LABEL.preferences)}</legend>
          {table([{ key: 'preferences', label: t(SECTION_LABEL.preferences), current: prefsValue(preview.preferences.current), incoming: prefsValue(preview.preferences.incoming), changed: preview.preferences.changed }])}
          {preview.preferences.changed ? sectionToggle('preferences') : unchanged}
        </fieldset>}
        {mapSection('rpcUrls')}
        {mapSection('rpcUrlsSecondary')}
        {preview.relayerUrl !== undefined && <fieldset>
          <legend>{t(SECTION_LABEL.relayerUrl)}</legend>
          {table([{ key: 'relayer', label: t(SECTION_LABEL.relayerUrl), current: relayerValue(preview.relayerUrl.current), incoming: relayerValue(preview.relayerUrl.incoming), changed: preview.relayerUrl.changed }])}
          <p className="hint">{t('settings.exchange.relayerTrustHint')}</p>
          {preview.relayerUrl.changed ? sectionToggle('relayerUrl') : unchanged}
        </fieldset>}
        {signers !== undefined && <fieldset>
          <legend>{t(SECTION_LABEL.pinnedSigners)}</legend>
          <p className="hint">{t('settings.exchange.signersTrustHint')}</p>
          <p>{t('settings.exchange.signersUnchanged', { count: signers.unchanged })}</p>
          {signers.added.map((key) => (
            <div className="check" key={key}>
              <input id={`${uid}-pin-${key}`} type="checkbox" checked={adds.includes(key)} onChange={(e) => { select({ addSigners: e.target.checked ? [...adds, key] : adds.filter((k) => k !== key) }); }} />
              <label htmlFor={`${uid}-pin-${key}`} title={key}>{t('settings.exchange.signerAdd', { fingerprint: fingerprint(key) })}</label>
            </div>
          ))}
          {signers.removed.length > 0 && <>
            <ul>{signers.removed.map((key) => <li key={key} title={key}>{t('settings.exchange.signerRemoved', { fingerprint: fingerprint(key) })}</li>)}</ul>
            <div className="check">
              <input id={`${uid}-unpin`} type="checkbox" checked={selection.removeSigners === true} onChange={(e) => { select({ removeSigners: e.target.checked }); }} />
              <label htmlFor={`${uid}-unpin`}>{t('settings.exchange.signersRemove', { count: signers.removed.length })}</label>
            </div>
          </>}
          {!signers.changed && unchanged}
        </fieldset>}
        {confirming && <div role="alertdialog" aria-labelledby={`${uid}-confirm-h`} aria-describedby={`${uid}-confirm-d`} className="panel">
          <h4 id={`${uid}-confirm-h`}>{t('settings.exchange.confirmTitle')}</h4>
          <p id={`${uid}-confirm-d`}>{t('settings.exchange.confirmBody')}</p>
          <ul>
            {(['rpcUrls', 'rpcUrlsSecondary'] as const).flatMap((section) => selection[section] === true ? (preview[section]?.entries ?? []).filter((e) => e.changed).map((e) => (
              <li key={`${section}-${e.chainId}`} dir="auto">{t('settings.exchange.confirmRpc', { section: t(SECTION_LABEL[section]), chain: chainLabel(e.chainId), chainId: e.chainId, from: e.current === undefined ? t('settings.exchange.none') : hostOf(e.current), to: hostOf(e.incoming) })}</li>
            )) : [])}
            {selection.preferences === true && weakensPreferences(preview.preferences) && preview.preferences !== undefined && <li>{t('settings.exchange.confirmWeaker', { value: prefsValue(preview.preferences.incoming) })}</li>}
            {selection.relayerUrl === true && preview.relayerUrl?.changed === true && <li dir="auto">{t('settings.exchange.confirmRelayer', { from: relayerValue(preview.relayerUrl.current), to: relayerValue(preview.relayerUrl.incoming) })}</li>}
            {adds.map((key) => <li key={`add-${key}`} title={key}>{t('settings.exchange.confirmPin', { fingerprint: fingerprint(key) })}</li>)}
            {selection.removeSigners === true && (signers?.removed ?? []).map((key) => <li key={`rm-${key}`} title={key}>{t('settings.exchange.confirmUnpin', { fingerprint: fingerprint(key) })}</li>)}
          </ul>
          <button type="button" className="btn btn-primary" onClick={doApply}>{t('settings.exchange.confirm')}</button>
          <button type="button" className="btn" onClick={() => { setConfirming(false); }}>{t('settings.exchange.back')}</button>
        </div>}
        {preview.changed && !confirming && <>
          <button type="button" className="btn" disabled={!canApply} aria-describedby={canApply ? undefined : `${uid}-apply-hint`} onClick={onApply}>{t('settings.exchange.apply')}</button>
          {!canApply && <p id={`${uid}-apply-hint`} className="hint">{t('settings.exchange.selectSomething')}</p>}
        </>}
        <button type="button" className="btn" onClick={discard}>{t('settings.exchange.discard')}</button>
      </div>}
      {message !== undefined && <Notice kind={message.kind}>{displayMessage(message.text, t)}</Notice>}
    </section>
  );
}

/** The stored text of both scan option records, to notice that another tab saved since this form was filled. */
function scanOptionsText(): string {
  const read = (key: string): string | null | undefined => { try { return browserStorage()?.getItem(key); } catch { return undefined; } };
  return JSON.stringify([read(SCAN_PRIVACY_KEY), read(SCAN_LANES_KEY)]);
}

function directScanBlocked(s: ScanPrivacySettings): boolean {
  return s.unreadable !== true && s.transport === 'direct' && s.requireProxy;
}

/** Spec 10 / 05 options. Own storage key and own save, so the main settings form and its exchange format are unchanged. */
// i18n-use: settings.scanLanes.errFlood
function ScanPrivacySection({ saveRef, onDirty }: {
  /** Saves like the button does; true only when both option records are stored. */
  readonly saveRef: Ref<() => boolean>;
  readonly onDirty: (dirty: boolean) => void;
}): ReactNode {
  const app = useApp();
  const services = useServices();
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const validation = useSettingsValidation();
  // What this form was filled from: saving over a newer save could undo a private path or cover lookups turned on there.
  const filledFrom = useRef<string | undefined>(undefined);
  const [cfg, setCfg] = useState<ScanPrivacySettings>(() => {
    filledFrom.current = scanOptionsText();
    return loadScanPrivacy(browserStorage());
  });
  // The form previews edits. A refused or unsubmitted private-path choice cannot block an actual scan.
  const [savedDirectBlock, setSavedDirectBlock] = useState(directScanBlocked(cfg));
  const [filledCfg, setFilledCfg] = useState(cfg);
  const followStoredPrivacy = (): void => {
    const stored = loadScanPrivacy(browserStorage());
    setCfg(stored);
    setFilledCfg(stored);
    setSavedDirectBlock(directScanBlocked(stored));
  };
  // Spec 05 lane and privacy-set options: own key, saved by the same button.
  const [lanes, setLanes] = useState<ScanLaneSettings>(() => loadScanLanes(browserStorage()));
  const [filledLanes, setFilledLanes] = useState(lanes);
  const followStoredLanes = (): void => {
    const stored = loadScanLanes(browserStorage());
    setLanes(stored);
    setFilledLanes(stored);
  };
  // Edits since the form last showed the stored options. A save that was not stored keeps them unsaved.
  const dirty = urlsChanged(cfg.endpoints, filledCfg.endpoints) || urlsChanged(cfg.indexerUrls, filledCfg.indexerUrls) ||
    optionsChanged(cfg, filledCfg) || optionsChanged(lanes, filledLanes);
  useLayoutEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warn'; text: DisplayMessage } | undefined>(undefined);
  // A save that lowers scan privacy or cover waits for an explicit confirmation, with the saved values Cancel restores.
  const saveButton = useRef<HTMLButtonElement>(null);
  const [downgradeFocus, setDowngradeFocus] = useState(0);
  const revision = useMemo(() => ({}), [cfg, lanes]);
  const [downgrade, setDowngrade] = useState<{ readonly list: readonly Downgrade[]; readonly before: ScanPrivacySettings; readonly revision: object }>();
  const set = (patch: Partial<ScanPrivacySettings>): void => { setCfg((c) => ({ ...c, ...patch })); setMessage(undefined); };
  const setLane = (patch: Partial<ScanLaneSettings>): void => { setLanes((c) => ({ ...c, ...patch })); setMessage(undefined); };
  const num = (v: string): number => (v.trim() === '' ? Number.NaN : Number(v));

  const onSave = (e: FormEvent): void => {
    e.preventDefault();
    // While a downgrade waits for its confirmation, submitting the form again (Enter in a field) never saves.
    if (downgrade !== undefined) {
      setDowngradeFocus((n) => n + 1);
      return;
    }
    save(undefined);
  };

  const save = (confirmed: string | undefined): boolean => {
    validation.clear();
    if (scanOptionsText() !== filledFrom.current) {
      filledFrom.current = scanOptionsText();
      followStoredPrivacy();
      followStoredLanes();
      setMessage({ kind: 'warn', text: { key: 'settings.changedElsewhere' } });
      return false;
    }
    setMessage(undefined);
    let field = '';
    try {
      const endpoints: Record<string, string> = {};
      for (const [k, v] of Object.entries(cfg.endpoints)) {
        if (v.trim() === '') continue;
        field = `endpoint-${k}`;
        endpoints[k] = checkScanEndpoint(v, cfg.transport);
      }
      const indexerUrls: Record<string, string> = {};
      for (const [k, v] of Object.entries(cfg.indexerUrls)) {
        if (v.trim() === '') continue;
        field = cfg.source === 'indexer' ? `indexer-${k}` : 'source';
        indexerUrls[k] = checkIndexerUrl(v, cfg.transport);
      }
      const ok = (n: number, min: number, max: number): boolean => Number.isInteger(n) && n >= min && n <= max;
      field = 'window';
      if (!ok(cfg.windowBlocks, 0, 100_000)) throw new UserFacingError({ key: 'settings.scanPrivacy.errWindow' });
      field = !ok(cfg.jitterMinMs, 0, 10_000) ? 'jitterMin' : 'jitterMax';
      if (!ok(cfg.jitterMinMs, 0, 10_000) || !ok(cfg.jitterMaxMs, 0, 10_000) || cfg.jitterMinMs > cfg.jitterMaxMs) throw new UserFacingError({ key: 'settings.scanPrivacy.errDelays' });
      field = 'budget';
      if (!ok(cfg.openLaneBudget, 1, 100_000)) throw new UserFacingError({ key: 'settings.scanPrivacy.errBudget' });
      field = 'flood';
      if (!ok(lanes.floodPerBlock, 1, MAX_FLOOD_PER_BLOCK)) throw new UserFacingError({ key: 'settings.scanLanes.errFlood' });
      field = '';
      const next = { ...cfg, endpoints, indexerUrls };
      // The stored values match what this form was filled from (checked above): compare against them.
      const before = loadScanPrivacy(browserStorage());
      const weaker = scanPrivacyDowngrades(before, next, loadScanLanes(browserStorage()), lanes, services.chains);
      if (weaker.length > 0 && confirmed !== downgradeIdentity(weaker)) {
        setMessage(undefined);
        setDowngrade({ list: weaker, before, revision });
        return false;
      }
      const savedPrivacy = saveScanPrivacy(browserStorage(), next);
      // A successful save replaces settings that could not be read: show what is saved now, without the lock.
      if (savedPrivacy) followStoredPrivacy();
      else setCfg(next);
      const saved = savedPrivacy && saveScanLanes(browserStorage(), lanes);
      if (saved) followStoredLanes();
      filledFrom.current = scanOptionsText();
      setMessage(saved ? { kind: 'ok', text: { key: 'settings.scanPrivacy.saved' } } : { kind: 'warn', text: { key: 'settings.scanPrivacy.refused' } });
      return saved;
    } catch (err) {
      const text = captureUserMessage(err);
      if (!validation.reject(field, text)) setMessage({ kind: 'error', text });
      return false;
    }
  };
  useImperativeHandle(saveRef, () => () => {
    saveButton.current?.focus();
    return save(undefined);
  });

  const confirmDowngrade = (): void => {
    const shown = downgrade;
    saveButton.current?.focus();
    setDowngrade(undefined);
    // Re-validated against the form as it is now: a different set of downgrades is shown again, never saved.
    if (shown !== undefined) save(shown.revision === revision ? downgradeIdentity(shown.list) : undefined);
  };

  /** Cancel: nothing is saved and every lowered option shows its saved value again; other unsaved edits stay. */
  const cancelDowngrade = (): void => {
    const shown = downgrade;
    saveButton.current?.focus();
    setDowngrade(undefined);
    if (shown === undefined) return;
    const { before } = shown;
    for (const d of shown.list) {
      if (d.kind === 'transport') set({ transport: before.transport });
      else if (d.kind === 'requireProxy') set({ requireProxy: true });
      else if (d.kind === 'windows') set({ windowBlocks: before.windowBlocks });
      else if (d.kind === 'jitter') set({ jitterMinMs: before.jitterMinMs, jitterMaxMs: before.jitterMaxMs });
      else if (d.kind === 'matchCover') setLane({ matchCover: true });
    }
    setMessage({ kind: 'warn', text: { key: 'settings.downgrade.cancelled' } });
  };

  // Settings previews all visible chains, including session-only choices. A saved blocker stops
  // its own chain before the indexer, unless the private path skips the secondary altogether.
  const providers = services.chains.map(({ chainId }) => {
    const id = String(chainId);
    const secondary = app.settings.rpcUrlsSecondary[id];
    return {
      secondary,
      blocked: secondary !== undefined && storedRpcBlocker(secondary, true) !== undefined,
      indexer: cfg.indexerUrls[id]?.trim(),
    };
  });
  const indexers = providers.filter((p) => p.indexer);
  const disclosure = describeScanDisclosureMessages(cfg, {
    chains: services.chains,
    hasSecondary: providers.some((p) => p.secondary && !p.blocked),
    // Keep the warning while the user is choosing the first indexer.
    hasIndexer: indexers.length === 0 || (cfg.requireProxy && cfg.transport === 'local-proxy') || indexers.some((p) => !p.blocked),
  });

  return (
    <form onSubmit={onSave} onChange={validation.clear} className="stack" noValidate>
      <fieldset>
        <legend>{t('settings.scanPrivacy.legend')}</legend>
        <p className="hint">
          {t('settings.scanPrivacy.hint')}
        </p>
        <p className="hint">{t('settings.scanPrivacy.rpcTiming')}</p>
        <Field label={t('settings.scanPrivacy.transport')}>
          {(id) => (
            <select id={id} value={cfg.transport} onChange={(e) => { set({ transport: e.target.value as ScanTransportKind }); }}>
              <option value="direct">{t('settings.scanPrivacy.transportDirect')}</option>
              <option value="tor-browser">{t('settings.scanPrivacy.transportTor')}</option>
              <option value="local-proxy">{t('settings.scanPrivacy.transportProxy')}</option>
            </select>
          )}
        </Field>
        <div className="check">
          <input id="scan-require-proxy" type="checkbox" checked={cfg.requireProxy} onChange={(e) => { set({ requireProxy: e.target.checked }); }} />
          <label htmlFor="scan-require-proxy">{t('settings.scanPrivacy.requireProxy')}</label>
        </div>
        {services.chains.map((c) => (
          <Field error={validation.fieldError(`endpoint-${String(c.chainId)}`)} key={c.chainId} label={t('settings.scanPrivacy.endpoint', { chain: c.name })} hint={cfg.transport === 'local-proxy' ? t('settings.scanPrivacy.endpointRequired') : t('settings.scanPrivacy.endpointOptional')}>
            {(id, d) => <input id={id} {...validation.control(`endpoint-${String(c.chainId)}`)} aria-describedby={d} type="url" autoComplete="off" spellCheck={false} value={cfg.endpoints[String(c.chainId)] ?? ''} onChange={(e) => { set({ endpoints: { ...cfg.endpoints, [String(c.chainId)]: e.target.value } }); }} />}
          </Field>
        ))}
        <Field error={validation.fieldError('source')} label={t('settings.scanPrivacy.source')}>
          {(id, d) => (
            <select id={id} aria-describedby={d} {...validation.control('source')} value={cfg.source} onChange={(e) => { set({ source: e.target.value === 'indexer' ? 'indexer' : 'rpc' }); }}>
              <option value="rpc">{t('settings.scanPrivacy.sourceRpc')}</option>
              <option value="indexer">{t('settings.scanPrivacy.sourceIndexer')}</option>
            </select>
          )}
        </Field>
        {cfg.source === 'indexer' && services.chains.map((c) => (
          <Field error={validation.fieldError(`indexer-${String(c.chainId)}`)} key={c.chainId} label={t('settings.scanPrivacy.indexerUrl', { chain: c.name })}>
            {(id, d) => <input id={id} aria-describedby={d} {...validation.control(`indexer-${String(c.chainId)}`)} type="url" autoComplete="off" spellCheck={false} value={cfg.indexerUrls[String(c.chainId)] ?? ''} onChange={(e) => { set({ indexerUrls: { ...cfg.indexerUrls, [String(c.chainId)]: e.target.value } }); }} />}
          </Field>
        ))}
        <Field error={validation.fieldError('window')} label={t('settings.scanPrivacy.window')} hint={t('settings.scanPrivacy.windowHint')}>
          {(id, d) => <input id={id} {...validation.control('window')} aria-describedby={d} type="number" min={0} value={Number.isNaN(cfg.windowBlocks) ? '' : cfg.windowBlocks} onChange={(e) => { set({ windowBlocks: num(e.target.value) }); }} />}
        </Field>
        <Field error={validation.fieldError('jitterMin')} label={t('settings.scanPrivacy.jitterMin')}>{(id, d) => <input id={id} aria-describedby={d} {...validation.control('jitterMin')} type="number" min={0} value={Number.isNaN(cfg.jitterMinMs) ? '' : cfg.jitterMinMs} onChange={(e) => { set({ jitterMinMs: num(e.target.value) }); }} />}</Field>
        <Field error={validation.fieldError('jitterMax')} label={t('settings.scanPrivacy.jitterMax')}>{(id, d) => <input id={id} aria-describedby={d} {...validation.control('jitterMax')} type="number" min={0} value={Number.isNaN(cfg.jitterMaxMs) ? '' : cfg.jitterMaxMs} onChange={(e) => { set({ jitterMaxMs: num(e.target.value) }); }} />}</Field>
        <Field error={validation.fieldError('budget')} label={t('settings.scanPrivacy.budget')} hint={t('settings.scanPrivacy.budgetHint')}>
          {(id, d) => <input id={id} {...validation.control('budget')} aria-describedby={d} type="number" min={1} value={Number.isNaN(cfg.openLaneBudget) ? '' : cfg.openLaneBudget} onChange={(e) => { set({ openLaneBudget: num(e.target.value) }); }} />}
        </Field>
        <Field error={validation.fieldError('flood')} label={t('settings.scanLanes.flood')} hint={t('settings.scanLanes.floodHint')}>
          {(id, d) => <input id={id} {...validation.control('flood')} aria-describedby={d} type="number" min={1} max={MAX_FLOOD_PER_BLOCK} value={Number.isNaN(lanes.floodPerBlock) ? '' : lanes.floodPerBlock} onChange={(e) => { setLane({ floodPerBlock: num(e.target.value) }); }} />}
        </Field>
        <div className="check">
          <input id="scan-spam-score" type="checkbox" checked={lanes.spamScoring} onChange={(e) => { setLane({ spamScoring: e.target.checked }); }} />
          <label htmlFor="scan-spam-score">{t('settings.scanLanes.score')}</label>
        </div>
        <div className="check">
          <input id="scan-privacy-transfers" type="checkbox" checked={lanes.privacySetTransfers} onChange={(e) => { setLane({ privacySetTransfers: e.target.checked }); }} />
          <label htmlFor="scan-privacy-transfers">{t('settings.scanLanes.transfers')}</label>
        </div>
        <p className="hint">{t('settings.scanLanes.transfersHint', { blocks: String(PRIVACY_TRANSFER_WINDOW_BLOCKS) })}</p>
        {lanes.unreadable === true && <Notice kind="warn">{t('scanPrivacy.blocked.settingsUnreadable')}</Notice>}
        <div className="check">
          <input id="scan-match-cover" type="checkbox" checked={lanes.matchCover} onChange={(e) => { setLane({ matchCover: e.target.checked }); }} />
          <label htmlFor="scan-match-cover">{t('settings.scanLanes.matchCover')}</label>
        </div>
        <p className="hint">{t('settings.scanLanes.matchCoverHint')}</p>
        <h3>{t('settings.scanPrivacy.learnsHeading')}</h3>
        {savedDirectBlock && directScanBlocked(cfg) &&
          <Notice kind="warn">{t('scanPrivacy.blocked.requirePrivatePath')}</Notice>}
        <ul>
          {disclosure.map((row) => (
            <li key={row.party.key}><strong>{displayMessage(row.party, t)}:</strong> {displayMessage(row.learns, t)}</li>
          ))}
          {lanes.privacySetTransfers && <li><strong>{t('scanPrivacy.disclosure.rpcParty')}:</strong> {t('scanLanes.disclosure.transfers', { blocks: String(PRIVACY_TRANSFER_WINDOW_BLOCKS) })}</li>}
          {lanes.matchCover && <li><strong>{t('scanPrivacy.disclosure.rpcParty')}:</strong> {t('scanLanes.disclosure.matchCover')}</li>}
        </ul>
        <div className="actions">
          <button type="button" className="btn" onClick={() => { set(applyParanoidPreset(cfg)); }}>{t('settings.scanPrivacy.paranoid')}</button>
          <button ref={saveButton} type="submit" className="btn btn-primary">{t('settings.scanPrivacy.save')}</button>
        </div>
        {downgrade !== undefined && <DowngradeConfirm list={downgrade.list} focusRequest={downgradeFocus} t={t} onConfirm={confirmDowngrade} onCancel={cancelDowngrade} />}
        {message !== undefined && <Notice kind={message.kind}>{displayMessage(message.text, t)}</Notice>}
      </fieldset>
    </form>
  );
}
