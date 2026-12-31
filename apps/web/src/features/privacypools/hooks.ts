/** Shared view state: one operation at a time, safe error text, and the seller vault step-up before signing. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../../i18n/context';
import type { DisplayMessage } from '../../lib/errors';
import { authorizeEncryptedVault, readEncryptedVault } from '../../lib/keyVault';
import { captureSessionGuard, getSessionBackup, subscribeSessionBackup } from '../../lib/session';
import { poolMessage } from './messages';

export const usePoolText = () => useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;

export interface BusyGate {
  readonly busy: boolean;
  /** Undefined while another operation holds the gate, so a double click can never send twice. */
  claim(): (() => void) | undefined;
}

export const BusyContext = createContext<BusyGate>({ busy: false, claim: () => () => undefined });

export function useBusyGate(): BusyGate {
  const [busy, setBusy] = useState(false);
  const held = useRef(false);
  const claim = useCallback(() => {
    if (held.current) return undefined;
    held.current = true;
    setBusy(true);
    return () => {
      held.current = false;
      setBusy(false);
    };
  }, []);
  return useMemo(() => ({ busy, claim }), [busy, claim]);
}

export function useTask() {
  const gate = useContext(BusyContext);
  const [error, setError] = useState<DisplayMessage>();
  const [running, setRunning] = useState(false);
  const run = useCallback(async (job: () => Promise<void>): Promise<void> => {
    const release = gate.claim();
    if (release === undefined) return;
    setError(undefined);
    setRunning(true);
    try {
      await job();
    } catch (e) {
      setError(poolMessage(e));
    } finally {
      setRunning(false);
      release();
    }
  }, [gate]);
  return { busy: gate.busy, running, error, run };
}

export type Task = ReturnType<typeof useTask>;

export interface StepUp {
  readonly needed: boolean;
  readonly password: string;
  setPassword(value: string): void;
  /** @returns A guard to call again right before each signature. */
  authorize(): Promise<() => void>;
}

/** Same rule as Sweep: keys tied to a saved seller vault need its password again before anything is signed. */
export function useStepUp(): StepUp {
  const tied = useSyncExternalStore(subscribeSessionBackup, getSessionBackup)?.vaultStepUp === true;
  const [saved, setSaved] = useState(false);
  const [password, setPassword] = useState('');
  useEffect(() => {
    let live = true;
    void readEncryptedVault().then(
      (record) => { if (live) setSaved(record !== undefined); },
      () => { if (live) setSaved(true); },
    );
    return () => { live = false; };
  }, []);
  const authorize = async (): Promise<() => void> => {
    const session = captureSessionGuard();
    const vaultGuard = await authorizeEncryptedVault(password);
    setPassword('');
    const assertCurrent = (): void => { session(); vaultGuard?.(); };
    assertCurrent();
    return assertCurrent;
  };
  return { needed: tied || saved, password, setPassword, authorize };
}
