import { createClient, type ChainConfig, type RpcClient } from '@ghostpay/chain-adapters';
import { PassphrasePolicyError, VerificationUnavailableError, WrongPassphraseError, invoiceDigest, openFragment } from '@ghostpay/invoice-schema';
import { detectRuntime } from '@ghostpay/settlement-provider';
import { createRuntimeClient, runtimeSupportView, signRailgunRequest, type RuntimeSupportView } from '@ghostpay/settlement-railgun';
import { toHex } from 'viem';
import { clearAttemptLocked, readAttempts } from '../../../lib/duplicateAttemptJournal';
import { extractFragment } from '../../../lib/fragment';
import { trustView } from '../../../lib/pay';
import type { Services } from '../../../lib/services';
import { getSessionPublic, withSigningKey } from '../../../lib/session';
import { connectWallet, observeConnectedWallet, pollReceipt, sendViaWallet, walletAttemptKey } from '../../../lib/wallet';
import type { WalletDisclosureGate } from '../../../lib/walletDisclosure';
import type { AppState } from '../../../state';
import { LOCAL_CHAIN } from '../config/local-config';
import { runtimePin } from '../config/runtime-pin';
import type { InvoiceDeps, JsonRpc, RailgunControllerDeps } from '../contract';
import { RuntimeHostError, createRuntimeStarter } from '../runtime/frame';
import { createVault, deleteAllRailgunData, exportRailgunBackup, importRailgunBackup, openVault, vaultExists, withRailgunTabLock } from '../storage';

/** What the flow uses of the app. */
export interface AppSide {
  readonly app: Pick<AppState, 'fragment' | 'settings' | 'getRpc'>;
  readonly services: Pick<Services, 'nowMs' | 'fetchFn' | 'discoverWallets'>;
  readonly disclosure: WalletDisclosureGate;
}

const SEPOLIA = 11155111;
/** The longest wait that a browser timer can hold, in milliseconds. A longer one would end at once. */
const MAX_TIMER = 2_147_483_647;
const LOCAL: ChainConfig = Object.freeze({
  chainId: LOCAL_CHAIN, name: 'Local test chain', nativeSymbol: 'ETH', nativeDecimals: 18, testnet: true, enabled: false, finalityDepth: 1, getLogsMaxRange: 10_000, blockTimeMs: 1_000,
});

/**
 * What the browser lacks. The policy of the app page forbids to compile WebAssembly and to start a worker from a blob, and it stays that
 * way. Only the runtime frame may do both, and it checks that by itself at each start. So the app page asks only whether they exist.
 */
function probe(): Promise<RuntimeSupportView> {
  const report = detectRuntime();
  const gone = (['webassembly', 'web-worker'] as const).filter((f) => !report[f]);
  return Promise.resolve(runtimeSupportView(['bigint', 'crypto-random', 'crypto-subtle', ...gone], report));
}

/** The local chain, only at the own origin. The client checks the chain id before the first answer. */
function localRpc(path: '/rpc'): JsonRpc {
  let client: Promise<RpcClient> | null = null;
  const open = (): Promise<RpcClient> => {
    const opening = createClient(LOCAL, new URL(path, window.location.origin).href, { allowInsecureLocalhost: true });
    client = opening;
    opening.catch(() => { client = null; });
    return opening;
  };
  return { request: async (method, params, signal) => (await (client ?? open())).request(method, params, signal) };
}

function waitFor(ms: number, run: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const next = (left: number): void => {
    timer = setTimeout(() => { if (left > MAX_TIMER) next(left - MAX_TIMER); else run(); }, Math.min(left, MAX_TIMER));
  };
  next(ms);
  return () => { clearTimeout(timer); };
}

const openInvoice = (side: () => AppSide): InvoiceDeps['open'] => async (text, passphrase) => {
  const { fragment: own, settings: { pinnedSigners } } = side().app;
  if (text === null && own === undefined) return { status: 'missing' };
  const fragment = text === null ? own : extractFragment(text);
  if (fragment === undefined) return { status: 'invalid' };
  try {
    let opened = await openFragment(fragment, { pinnedSigners });
    if (opened.status === 'needsPassphrase' && passphrase !== null) opened = await openFragment(fragment, { pinnedSigners, passphrase });
    if (opened.status !== 'ok') return { status: 'needs-passphrase' };
    const { parsed } = opened;
    const { signer, chainId, token, amountPolicy, expiresAt } = parsed.invoice;
    const { kind } = trustView(parsed, pinnedSigners);
    return {
      status: 'ok', trust: kind === 'trusted-seller' ? 'pinned' : kind === 'valid-signature' ? 'valid-not-pinned' : 'invalid',
      facts: { digest: toHex(invoiceDigest(parsed.invoice)), signatureValid: parsed.verification.signatureValid, signer, chainId, token, amountPolicy, expiresAt },
    };
  } catch (e) {
    // No invoice is locked with a passphrase that the policy refuses, so such a one is only wrong.
    if (e instanceof WrongPassphraseError || e instanceof PassphrasePolicyError) return { status: 'wrong-passphrase' };
    return { status: e instanceof VerificationUnavailableError ? 'unavailable' : 'invalid' };
  }
};

/** Connects the flow to the app. `side` gives the values of the current render, so a new render needs no new controller. */
export function createRailgunDeps(side: () => AppSide): RailgunControllerDeps {
  const pin: unknown = import.meta.env.VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256;
  const configured = typeof pin === 'string' ? pin : undefined;
  const readFile: RailgunControllerDeps['host']['fetch'] = (path, init) => side().services.fetchFn(path, { ...init, cache: 'no-store' });
  return {
    host: { hostname: window.location.hostname, fetch: readFile, runtimePin: configured, probe },
    runtime: {
      start: async () => {
        const checked = runtimePin(configured);
        if (checked === null) throw new RuntimeHostError('no-runtime');
        return createRuntimeStarter({ window, fetch: readFile, pin: checked, locks: () => navigator.locks })();
      },
      createClient: createRuntimeClient, localRpc,
    },
    storage: { withTabLock: withRailgunTabLock, vaultExists, createVault, openVault, deleteAll: deleteAllRailgunData, exportBackup: exportRailgunBackup, importBackup: importRailgunBackup },
    wallet: {
      discover: () => side().services.discoverWallets(), connect: connectWallet, observe: observeConnectedWallet, send: sendViaWallet, pollReceipt, disclosure: (...a) => side().disclosure(...a),
      attemptKey: walletAttemptKey, readAttempts, clearAttempt: clearAttemptLocked,
    },
    invoice: { open: openInvoice(side) },
    seller: {
      signer: () => getSessionPublic()?.signerPublicKey ?? null,
      sign: async (body) => withSigningKey((key) => signRailgunRequest(body, key)),
    },
    sepoliaRpc: () => side().app.getRpc(SEPOLIA),
    clock: {
      now: () => Math.floor(side().services.nowMs() / 1000), after: waitFor, visible: () => document.visibilityState === 'visible',
      onVisibility: (listener) => {
        document.addEventListener('visibilitychange', listener);
        return () => { document.removeEventListener('visibilitychange', listener); };
      },
    },
    // Owner decision OD-18 is open. Until then a wallet whose payment records are lost can be looked at, and it cannot spend.
    // `railgun.restore.viewOnly`, `railgun.block.journalLost`, `railgun.backup.text`, `railgun.backup.rollback`, `railgun.backup.browser` and
    // `railgun.danger.understood` tell the user so without a condition: change them with this value (V4-FIXAPP-4).
    policy: { allowAcceptedJournalLoss: false },
  };
}
