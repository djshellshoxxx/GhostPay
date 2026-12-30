/** The opt-in Privacy Pools V1 view (D1). Testnet only, experimental. Fails closed with the reason shown. */
import type { RpcClient } from '@ghostpay/chain-adapters';
import type { Vault } from '@ghostpay/external-pools';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Notice } from '../../components/Common';
import { subscribeAppLock } from '../../lib/appLock';
import type { DisplayMessage } from '../../lib/errors';
import { browserStorage, loadScanPrivacy, privatePathForbidsDirect } from '../../lib/scanPrivacy';
import { useServices } from '../../lib/services';
import { useApp } from '../../state';
import { PoolWorkspace } from './PoolWorkspace';
import { VaultGate } from './VaultGate';
import { poolAvailability, type Availability } from './availability';
import { TaskError } from './common';
import { poolEngine, type PoolEngine } from './engine';
import { usePoolText } from './hooks';
import { poolMessage } from './messages';
import { SEPOLIA } from './review';
import { PoolRuntimeContext } from './runtime';
import { useTabLock } from './useTabLock';

interface Loaded {
  readonly availability: Availability;
  readonly engine?: PoolEngine;
  readonly rpc?: RpcClient;
}

export default function PrivacyPoolsView(): ReactNode {
  const t = usePoolText();
  const app = useApp();
  const services = useServices();
  const runtime = useContext(PoolRuntimeContext);
  const [privatePathRequired] = useState(() => privatePathForbidsDirect(loadScanPrivacy(browserStorage())));
  const [consented, setConsented] = useState(false);
  const allowed = !privatePathRequired || consented;
  const tab = useTabLock(allowed);
  const storage = useMemo(() => runtime.storage(), [runtime]);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>();
  const [failed, setFailed] = useState<DisplayMessage>();
  const [rechecking, setRechecking] = useState(false);
  const [vault, setVault] = useState<Vault>();
  const open = useRef<Vault | undefined>(undefined);
  /** Moves on with every lock and when the view closes. */
  const locks = useRef(0);

  const lock = useCallback(() => {
    locks.current += 1;
    open.current?.lock();
    open.current = undefined;
    setVault(undefined);
  }, []);
  useEffect(() => subscribeAppLock(lock), [lock]);
  useEffect(() => () => { locks.current += 1; open.current?.lock(); }, []);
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

  const rpcUrl = app.settings.rpcUrls[String(SEPOLIA)];
  const { getRpc } = app;
  useEffect(() => {
    if (!allowed || tab !== 'held') return undefined;
    let live = true;
    setLoaded(undefined);
    setFailed(undefined);
    const load = async (): Promise<Loaded> => {
      const { manifest } = runtime;
      const rpc = await getRpc(SEPOLIA);
      if (rpc === undefined) return { availability: await poolAvailability({ manifest, chains: services.chains, adapter: undefined }) };
      const crypto = await runtime.createCrypto(services.fetchFn, services.baseUrl());
      const engine = poolEngine({
        manifest, rpc, crypto, fetchFn: services.fetchFn, nowMs: services.nowMs, ...(runtime.sources === undefined ? {} : { sources: runtime.sources }),
      });
      return { availability: await poolAvailability({ manifest, chains: services.chains, adapter: engine.adapter }), engine, rpc };
    };
    load().then(
      (v) => { if (live) setLoaded(v); },
      (e: unknown) => { if (live) setFailed(poolMessage(e)); },
    );
    return () => { live = false; };
  }, [allowed, tab, attempt, rpcUrl, getRpc, runtime, services]);

  const retry = <button type="button" className="btn btn-secondary" onClick={() => { setAttempt((n) => n + 1); }}>{t('privacyPools.retry')}</button>;
  /** Only the deployment check again: the workspace and the unlocked vault stay as they are. */
  const recheck = (current: Loaded): void => {
    setRechecking(true);
    void poolAvailability({ manifest: runtime.manifest, chains: services.chains, adapter: current.engine!.adapter }).then(
      (availability) => { setLoaded((now) => (now === current ? { ...current, availability } : now)); },
      (e: unknown) => { setFailed(poolMessage(e)); },
    ).finally(() => { setRechecking(false); });
  };

  const body = (): ReactNode => {
    if (!allowed) {
      return (
        <Notice kind="warn">
          <p>{t('privacyPools.privatePath.text')}</p>
          <button type="button" className="btn btn-secondary" onClick={() => { setConsented(true); }}>{t('privacyPools.privatePath.button')}</button>
        </Notice>
      );
    }
    if (tab === 'unsupported') return <Notice kind="error">{t('privacyPools.unavailable.locks')}</Notice>;
    if (tab === 'blocked') return <Notice kind="warn">{t('privacyPools.vault.otherTab')}</Notice>;
    if (failed !== undefined) return <><TaskError error={failed} />{retry}</>;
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
    return (
      <>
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
