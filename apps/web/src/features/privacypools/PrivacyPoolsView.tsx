/** The opt-in Privacy Pools V1 view (D1). Testnet only, experimental. Fails closed with the reason shown. */
import type { RpcClient } from '@ghostpay/chain-adapters';
import type { Vault } from '@ghostpay/external-pools';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Notice } from '../../components/Common';
import { subscribeAppLock } from '../../lib/appLock';
import type { DisplayMessage } from '../../lib/errors';
import { SCAN_PRIVACY_KEY, browserStorage, loadScanPrivacy, privatePathForbidsDirect } from '../../lib/scanPrivacy';
import { useServices } from '../../lib/services';
import { SETTINGS_KEY } from '../../lib/settings';
import { useApp } from '../../state';
import { PoolWorkspace } from './PoolWorkspace';
import { VaultGate } from './VaultGate';
import { poolAvailability, type Availability } from './availability';
import { TaskError } from './common';
import { poolEngine, type PoolEngine } from './engine';
import { usePoolText } from './hooks';
import { PrivatePathError, poolMessage } from './messages';
import { SEPOLIA } from './review';
import { PoolRuntimeContext } from './runtime';
import { useTabLock } from './useTabLock';

interface Loaded {
  readonly availability: Availability;
  readonly engine?: PoolEngine;
  readonly rpc?: RpcClient;
}

const requiresPrivatePath = (): boolean => privatePathForbidsDirect(loadScanPrivacy(browserStorage()));

export default function PrivacyPoolsView(): ReactNode {
  const t = usePoolText();
  const app = useApp();
  const services = useServices();
  const runtime = useContext(PoolRuntimeContext);
  const [privatePathRequired, setPrivatePathRequired] = useState(requiresPrivatePath);
  const [consented, setConsented] = useState(false);
  const allowed = !privatePathRequired || consented;
  const consentGiven = useRef(false);
  /** Read at each request: another tab can require the private path while the workspace stays open. */
  const assertMayConnect = useCallback(() => {
    if (requiresPrivatePath() && !consentGiven.current) throw new PrivatePathError();
  }, []);
  const storage = useMemo(() => runtime.storage(), [runtime]);
  const [attempt, setAttempt] = useState(0);
  /** Counts saves from other tabs that can retire the RPC client. */
  const [saves, setSaves] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>();
  const [failed, setFailed] = useState<DisplayMessage>();
  const [rechecking, setRechecking] = useState(false);
  const [vault, setVault] = useState<Vault>();
  // Once taken, the tab lock is kept: another tab's save must not release it under an open vault or a restore.
  const tab = useTabLock(allowed || loaded !== undefined);
  /** What the shown engine was built from. */
  const built = useRef<{ readonly rpc: RpcClient | undefined; readonly attempt: number }>(undefined);
  const open = useRef<Vault | undefined>(undefined);
  /** Moves on with every lock and when the view closes. */
  const locks = useRef(0);
  const proverAbort = useRef<AbortController | null>(null);
  const getProverSignal = useCallback((): AbortSignal => {
    proverAbort.current ??= new AbortController();
    return proverAbort.current.signal;
  }, []);

  const lock = useCallback(() => {
    locks.current += 1;
    proverAbort.current?.abort();
    proverAbort.current = new AbortController();
    open.current?.lock();
    open.current = undefined;
    setVault(undefined);
  }, []);
  useEffect(() => subscribeAppLock(lock), [lock]);
  useEffect(() => () => {
    locks.current += 1;
    proverAbort.current?.abort();
    open.current?.lock();
  }, []);
  /** Taken before an unlock starts: a vault that arrives after a lock, or after the view closed, is locked and dropped. */
  const opening = useCallback(() => {
    const started = locks.current;
    return (next: Vault): void => {
      if (locks.current !== started) {
        next.lock();
        return;
      }
      open.current = next;
      setVault(next);
    };
  }, []);

  useEffect(() => {
    const onSaved = (event: StorageEvent): void => {
      if (event.key !== null && event.key !== SETTINGS_KEY && event.key !== SCAN_PRIVACY_KEY) return;
      // Another tab may now require the private path: no client for a direct connection is built without consent.
      setPrivatePathRequired(requiresPrivatePath());
      setSaves((n) => n + 1);
    };
    window.addEventListener('storage', onSaved);
    return () => { window.removeEventListener('storage', onSaved); };
  }, []);

  const rpcUrl = app.settings.rpcUrls[String(SEPOLIA)];
  const { getRpc } = app;
  useEffect(() => {
    if (!allowed || tab !== 'held') return undefined;
    let live = true;
    setFailed(undefined);
    const load = async (): Promise<Loaded | undefined> => {
      const { manifest } = runtime;
      const rpc = await getRpc(SEPOLIA);
      // The shell replaces a client it has revoked. With the same one, and no retry asked for, nothing is rebuilt.
      if (rpc !== undefined && rpc === built.current?.rpc && attempt === built.current.attempt) return undefined;
      if (rpc === undefined) return { availability: await poolAvailability({ manifest, chains: services.chains, adapter: undefined }) };
      const crypto = await runtime.createCrypto(services.fetchFn, services.baseUrl(), getProverSignal);
      const engine = poolEngine({
        manifest, rpc, crypto, fetchFn: services.fetchFn, assertMayConnect, nowMs: services.nowMs, ...(runtime.sources === undefined ? {} : { sources: runtime.sources }),
      });
      return { availability: await poolAvailability({ manifest, chains: services.chains, adapter: engine.adapter }), engine, rpc };
    };
    load().then(
      (next) => {
        if (!live || next === undefined) return;
        // An open workspace stays when the settings give no client: a running operation still has to report. Its old
        // client is revoked, so it sends nothing.
        if (next.rpc === undefined && open.current !== undefined) {
          setFailed({ key: 'privacyPools.unavailable.rpc' });
          return;
        }
        built.current = { rpc: next.rpc, attempt };
        setLoaded(next);
      },
      (e: unknown) => { if (live) setFailed(poolMessage(e)); },
    );
    return () => { live = false; };
  }, [allowed, tab, attempt, saves, rpcUrl, getRpc, runtime, services, assertMayConnect, getProverSignal]);

  const retry = (
    <button
      type="button"
      className="btn btn-secondary"
      onClick={() => {
        // With no workspace to keep, show that the check runs again.
        if (open.current === undefined) setLoaded(undefined);
        setAttempt((n) => n + 1);
      }}
    >
      {t('privacyPools.retry')}
    </button>
  );
  /** Only the deployment check again: the workspace and the unlocked vault stay as they are. */
  const recheck = (current: Loaded): void => {
    setRechecking(true);
    void poolAvailability({ manifest: runtime.manifest, chains: services.chains, adapter: current.engine!.adapter }).then(
      (availability) => { setLoaded((now) => (now === current ? { ...current, availability } : now)); },
      (e: unknown) => { setFailed(poolMessage(e)); },
    ).finally(() => { setRechecking(false); });
  };

  const consent = (
    <Notice kind="warn">
      <p>{t('privacyPools.privatePath.text')}</p>
      <button type="button" className="btn btn-secondary" onClick={() => { consentGiven.current = true; setConsented(true); }}>{t('privacyPools.privatePath.button')}</button>
    </Notice>
  );

  const body = (): ReactNode => {
    if (!allowed && vault === undefined) return consent;
    if (tab === 'unsupported') return <Notice kind="error">{t('privacyPools.unavailable.locks')}</Notice>;
    if (tab === 'blocked') return <Notice kind="warn">{t('privacyPools.vault.otherTab')}</Notice>;
    const failure = failed === undefined ? undefined : <><TaskError error={failed} />{retry}</>;
    if (failure !== undefined && vault === undefined) return failure;
    if (loaded === undefined) return <p role="status">{t('privacyPools.checking')}</p>;
    const { availability, engine, rpc } = loaded;
    const entry = engine?.entry;
    if (availability.status === 'blocked' || engine === undefined || rpc === undefined || entry === undefined) {
      return (
        <>
          <Notice kind="error" title={t('privacyPools.unavailable.title')}>
            {t(availability.status === 'blocked' ? availability.reason : 'privacyPools.unavailable.manifest')}
          </Notice>
          {retry}
        </>
      );
    }
    // Anything said above an open workspace leaves it mounted.
    return (
      <>
        {!allowed && consent}
        {failure}
        {availability.notice !== undefined && (
          <>
            <Notice kind="warn" title={t('privacyPools.unavailable.title')}>{t(availability.notice)}</Notice>
            <button type="button" className="btn btn-secondary" disabled={rechecking} onClick={() => { recheck(loaded); }}>{t('privacyPools.retry')}</button>
          </>
        )}
        {vault === undefined
          ? <VaultGate storage={storage} aside={() => runtime.aside()} kdf={runtime.kdf} opening={opening} />
          : <PoolWorkspace engine={engine} entry={entry} vault={vault} rpc={rpc} deposits={availability.deposits} relayedExit={availability.relayedExit} onLock={lock} />}
      </>
    );
  };

  return (
    <div className="stack">
      <h2>{t('privacyPools.title')}</h2>
      <p className="lead">{t('privacyPools.intro')}</p>
      <Notice kind="warn">{t('privacyPools.warning')}</Notice>
      {body()}
    </div>
  );
}
// i18n-use: privacyPools.unavailable.chain privacyPools.unavailable.manifest privacyPools.unavailable.rpc privacyPools.unavailable.deployment privacyPools.unavailable.sunset
