#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  buildErc20Metadata,
  buildNativeMetadata,
  checkAnnouncement,
  decodeMetaAddress,
  deriveStealthPayment,
  deriveStealthSecret,
  encodeMetaAddress,
  generateKeySet,
  GhostPayCryptoError,
  parseCompressedPoint,
  parseMetadata,
  randomScalar,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
} from '@ghostpay/core-crypto';
import {
  addressOfSecret,
  ANNOUNCEMENT_TOPIC,
  CHAINS,
  ChainAdapterError,
  compareProviders,
  createClient,
  createReconciledClient,
  dedupeClaims,
  fetchAnnouncements,
  RpcHttpError,
  validateAnnouncementLog,
  validateManifest,
  withSignal,
} from '@ghostpay/chain-adapters';
import { createVault } from '@ghostpay/ux-vault';
import {
  checkpointKeyId,
  createKeystoreApi,
  createReconciliationApi,
  createStealthExportApi,
  PortableVaultError,
} from '@ghostpay/ux-vault/portable';
import {
  createQuorumSource,
  createRangeSource,
  normalizeSet,
  ScanSourceError,
  setHash,
} from '@ghostpay/scan-source';
import { SecretBox, wipe } from '@ghostpay/secret-box';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { encodeAbiParameters, getAddress } from 'viem/utils';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

const BASE_SEPOLIA = CHAINS.find((c) => c.chainId === 84532);
assert.ok(BASE_SEPOLIA, 'Base Sepolia chain config must exist');

const ANNOUNCER_ADDR = getAddress('0x0000000000000000000000000000000000000a11');
const ROUTER_ADDR = getAddress('0x0000000000000000000000000000000000000b22');
const RELAYER_ADDR = getAddress('0x0000000000000000000000000000000000000c33');
const FEE_RECIPIENT_ADDR = getAddress('0x0000000000000000000000000000000000000d44');
const DIRECT_CALLER_ADDR = getAddress('0x0000000000000000000000000000000000000e55');
const USDC_BASE_SEPOLIA = getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e');

const CONCURRENCY_LEVELS = [2, 5, 10, 25];
const FAST_VAULT_KDF_N = 1024;
const MIN_SCRYPT_N = 1 << 14; // 16384: minimum enforced by keystore-portable / stealth-export-portable
const REPLAY_MEMO_LIMIT = 4096;

function parseCliArgs(argv) {
  let outPath;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error('USAGE: --out requires a file path');
      }
      outPath = next;
    } else if (arg.startsWith('--out=')) {
      const val = arg.slice('--out='.length);
      if (!val) throw new Error('USAGE: --out= requires a non-empty file path');
      outPath = val;
    } else {
      throw new Error(`USAGE: unknown CLI argument ${arg}`);
    }
  }
  return { outPath };
}

/** Deterministic PRNG (mulberry32) so synthetic stress layouts are reproducible. */
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(arr, nextRand) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

const hex0x = (bytes) => `0x${bytesToHex(bytes)}`;
const word32 = (addrOrHex) => `0x${addrOrHex.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`;
const blockHashOf = (blockNum, fork = 0) =>
  `0x${(BigInt(blockNum) + BigInt(fork) * 1_000_000_000n).toString(16).padStart(64, '0')}`;
const txHashOf = (seed, idx) =>
  `0x${seed.toString(16).padStart(16, '0')}${idx.toString(16).padStart(48, '0')}`;

function createSyntheticManifest(chainId = BASE_SEPOLIA.chainId) {
  return validateManifest(
    {
      chainId,
      announcer: ANNOUNCER_ADDR,
      router: ROUTER_ADDR,
      sweepRelayer: RELAYER_ADDR,
      feeRecipient: FEE_RECIPIENT_ADDR,
      feeBps: 25,
      deployTx: {
        router: `0x${'11'.repeat(32)}`,
        sweepRelayer: `0x${'22'.repeat(32)}`,
      },
      solcVersion: '0.8.28+commit.7893614a',
      commit: 'a'.repeat(40),
      bytecodeHashes: {
        router: `0x${'33'.repeat(32)}`,
        sweepRelayer: `0x${'44'.repeat(32)}`,
      },
      date: '2026-01-01T00:00:00Z',
    },
    chainId,
  );
}

function encodeAnnouncementLog({
  announcer = ANNOUNCER_ADDR,
  schemeId = 1n,
  stealthAddress,
  caller,
  ephemeralPublicKey,
  metadata,
  blockNumber,
  blockHash,
  logIndex,
  transactionHash,
}) {
  const ephHex = typeof ephemeralPublicKey === 'string' ? ephemeralPublicKey : hex0x(ephemeralPublicKey);
  const metaHex = typeof metadata === 'string' ? metadata : hex0x(metadata);
  const data = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [ephHex, metaHex]);
  return {
    address: announcer,
    topics: [
      ANNOUNCEMENT_TOPIC,
      `0x${schemeId.toString(16).padStart(64, '0')}`,
      word32(stealthAddress),
      word32(caller),
    ],
    data,
    blockNumber: `0x${BigInt(blockNumber).toString(16)}`,
    blockHash: blockHash ?? blockHashOf(blockNumber),
    logIndex: `0x${Number(logIndex).toString(16)}`,
    ...(transactionHash === undefined ? {} : { transactionHash }),
  };
}

function createAbortError() {
  return new ChainAdapterError('ABORTED', 'request aborted');
}

async function createSyntheticRpcClient({
  chain = BASE_SEPOLIA,
  getHead,
  getBlock,
  getLogs,
  onRequest,
  retries = 0,
  baseDelayMs = 0,
  chainRecheckMs = 0,
  sleep = () => Promise.resolve(),
}) {
  const chainHex = `0x${chain.chainId.toString(16)}`;
  const transport = {
    async send(_url, body, init) {
      if (init.signal?.aborted === true) throw createAbortError();
      const req = JSON.parse(body);
      const { id, method, params = [] } = req;
      const run = async () => {
        if (init.signal?.aborted === true) throw createAbortError();
        if (onRequest !== undefined) {
          const override = await onRequest(method, params, init.signal);
          if (override !== undefined) return override;
        }
        if (method === 'eth_chainId') return chainHex;
        if (method === 'eth_blockNumber') {
          const h = typeof getHead === 'function' ? await getHead(init.signal) : getHead;
          return `0x${BigInt(h).toString(16)}`;
        }
        if (method === 'eth_getBlockByNumber') {
          const n = BigInt(params[0]);
          const blk = await getBlock(n, init.signal);
          if (blk === null) return null;
          return {
            number: `0x${n.toString(16)}`,
            hash: blk.hash,
            parentHash: blk.parentHash ?? blockHashOf(n > 0n ? n - 1n : 0n),
            timestamp: blk.timestamp ?? `0x${(1_700_000_000n + n * 2n).toString(16)}`,
          };
        }
        if (method === 'eth_getLogs') {
          return await getLogs(params[0], init.signal);
        }
        return null;
      };

      try {
        const result = await run();
        if (init.signal?.aborted === true) throw createAbortError();
        return JSON.stringify({ jsonrpc: '2.0', id, result });
      } catch (err) {
        if (init.signal?.aborted === true) throw createAbortError();
        if (err && typeof err === 'object' && 'jsonRpcError' in err) {
          return JSON.stringify({ jsonrpc: '2.0', id, error: err.jsonRpcError });
        }
        throw err;
      }
    },
  };
  return createClient(chain, 'https://rpc.synthetic.test', {
    transport,
    retries,
    baseDelayMs,
    chainRecheckMs,
    sleep,
    random: () => 0.5,
  });
}

// --- Patterns matching apps/web/src/lib/scannerCore.ts ---
const EPHEMERAL_HEX = /^0x(?:02|03)[0-9a-fA-F]{64}$/;
const ADDRESS_HEX = /^0x[0-9a-fA-F]{40}$/;
const METADATA_HEX = /^0x(?:[0-9a-fA-F]{2})+$/;

function scanMemoKey(log) {
  if (
    log.schemeId !== 1n ||
    !EPHEMERAL_HEX.test(log.ephemeralPublicKey) ||
    !ADDRESS_HEX.test(log.stealthAddress) ||
    !METADATA_HEX.test(log.metadata)
  ) {
    return undefined;
  }
  return `${log.skipTag === true ? 'd' : 's'}|${log.ephemeralPublicKey}|${log.metadata.slice(2, 4).toLowerCase()}|${log.stealthAddress}`;
}

function createScanSession(viewingKeyBytes, spendingPublicKeyHex) {
  const cleanSpend = spendingPublicKeyHex.replace(/^0x/, '');
  let secret;
  let spend;
  try {
    spend = parseCompressedPoint(hexToBytes(cleanSpend));
    secret = secretScalarFromBytes(viewingKeyBytes);
  } finally {
    zeroize(viewingKeyBytes);
  }
  let cancelled = false;
  let total = 0;
  let memoHits = 0;
  let memoMisses = 0;
  const memo = new Map();

  return {
    get scanned() {
      return total;
    },
    get memoStats() {
      return { hits: memoHits, misses: memoMisses, size: memo.size };
    },
    cancel() {
      cancelled = true;
      memo.clear();
      if (secret !== undefined) zeroize(secret);
    },
    processBatch(logs) {
      if (secret === undefined) throw new Error('DISPOSED');
      const out = [];
      for (let i = 0; i < logs.length; i++) {
        if (cancelled) break;
        const log = logs[i];
        if (log.schemeId !== 1n) {
          total++;
          continue;
        }
        const key = scanMemoKey(log);
        let hit = key === undefined ? undefined : memo.get(key);
        if (hit === undefined) {
          memoMisses++;
          hit = checkAnnouncement(log, secret, spend, log.skipTag === true ? { ignoreViewTag: true } : {});
          if (key !== undefined) {
            if (memo.size >= REPLAY_MEMO_LIMIT) memo.clear();
            memo.set(key, hit);
          }
        } else {
          memoHits++;
        }
        total++;
        if (hit.matches) {
          out.push({ id: log.id, stealthAddress: hit.stealthAddress, tagMatches: hit.tagMatches ?? true });
        }
      }
      return out;
    },
    dispose() {
      memo.clear();
      if (secret !== undefined) zeroize(secret);
      secret = undefined;
    },
  };
}

// --- Patterns matching apps/web/src/lib/scanCursorSlot.ts + scanClient.ts ---
const CHECKPOINT_SLOT_PREFIX = 'ghostpay.scan.checkpoint.v4.';
const SLOT_INFO = 'GhostPay/scan-checkpoint/v4/slot';
const UNREADABLE_SLOT = Symbol('unreadable');

function deriveCheckpointSlot(viewingKey, chainId, keyId) {
  if (viewingKey.length !== 32) throw new Error('invalid viewing key');
  return `${CHECKPOINT_SLOT_PREFIX}${bytesToHex(hkdf(sha256, viewingKey, undefined, utf8ToBytes(`${SLOT_INFO}|${String(chainId)}|${keyId}`), 32))}`;
}

function sameCursor(a, b) {
  if (a === undefined || b === undefined) return a === b;
  if (a.nextBlock !== b.nextBlock) return false;
  if (a.last === undefined || b.last === undefined) return a.last === b.last;
  return a.last.number === b.last.number && a.last.hash.toLowerCase() === b.last.hash.toLowerCase();
}

function createCheckpointStore(storage, lendViewingKey) {
  const encodeCursor = (cursor) =>
    JSON.stringify({
      nextBlock: cursor.nextBlock.toString(),
      ...(cursor.last === undefined ? {} : { last: { number: cursor.last.number.toString(), hash: cursor.last.hash } }),
    });
  const parseCursor = (text) => {
    const o = JSON.parse(text);
    if (typeof o.nextBlock !== 'string' || !/^\d{1,20}$/.test(o.nextBlock)) return undefined;
    if (
      o.last !== undefined &&
      typeof o.last.number === 'string' &&
      /^\d{1,20}$/.test(o.last.number) &&
      typeof o.last.hash === 'string' &&
      /^0x[0-9a-f]{64}$/.test(o.last.hash)
    ) {
      return { nextBlock: BigInt(o.nextBlock), last: { number: BigInt(o.last.number), hash: o.last.hash } };
    }
    return { nextBlock: BigInt(o.nextBlock) };
  };
  const slotOf = (chainId, keyId) => lendViewingKey(keyId, (vk) => deriveCheckpointSlot(vk, chainId, keyId));
  const read = (name) => {
    let text;
    try {
      text = storage.getItem(name);
    } catch {
      return UNREADABLE_SLOT;
    }
    if (text === null || text === undefined) return undefined;
    try {
      return parseCursor(text);
    } catch {
      return undefined;
    }
  };
  return {
    load(chainId, keyId) {
      try {
        const name = slotOf(chainId, keyId);
        const cur = name === undefined ? undefined : read(name);
        return cur === UNREADABLE_SLOT ? undefined : cur;
      } catch {
        return undefined;
      }
    },
    save(chainId, keyId, cursor, expected) {
      try {
        const name = slotOf(chainId, keyId);
        if (name === undefined) return false;
        const current = read(name);
        if (current === UNREADABLE_SLOT) return false;
        const ok =
          expected === undefined
            ? current === undefined || cursor.nextBlock >= current.nextBlock
            : sameCursor(current, expected ?? undefined);
        if (!ok) return false;
        storage.setItem(name, encodeCursor(cursor));
        return true;
      } catch {
        return false;
      }
    },
    clear(chainId, keyId) {
      try {
        const name = slotOf(chainId, keyId);
        if (name !== undefined) storage.removeItem(name);
      } catch {
        /* ignore */
      }
    },
  };
}

// --- Patterns matching apps/web/src/lib/reconciliationVault.ts ---
class QuotaExceededStorageError extends Error {
  constructor() {
    super('Storage quota exceeded');
    this.name = 'QuotaExceededError';
  }
}

function createMemoryReconciliationStore({ asyncYield = true } = {}) {
  const data = new Map();
  let simulateQuotaOnNextWrite = false;
  let casAttempts = 0;
  let casSucceeded = 0;
  let casConflicts = 0;
  let quotaFailures = 0;

  return {
    data,
    setQuotaFailure(flag) {
      simulateQuotaOnNextWrite = flag;
    },
    stats() {
      return { casAttempts, casSucceeded, casConflicts, quotaFailures };
    },
    async read(key) {
      if (asyncYield) await Promise.resolve();
      return data.get(key) ?? null;
    },
    async compareAndSwap(key, expected, next, guard) {
      guard();
      if (asyncYield) await Promise.resolve();
      guard();
      casAttempts++;
      if (simulateQuotaOnNextWrite) {
        quotaFailures++;
        throw new QuotaExceededStorageError();
      }
      if ((data.get(key) ?? null) !== expected) {
        casConflicts++;
        return false;
      }
      data.set(key, next);
      casSucceeded++;
      return true;
    },
  };
}

// --- Patterns matching apps/web/src/lib/session.ts ---
function createSessionController() {
  let current;
  let publicSummary;
  let sessionRevision = 0;
  let suspended = false;
  const asyncSecretCopies = new Set();
  const trackedEphemeral = new Map();

  function wipeAsyncCopies() {
    for (const copies of asyncSecretCopies) wipe(...copies);
    asyncSecretCopies.clear();
    trackedEphemeral.clear();
  }

  function activeSession() {
    if (current === undefined) throw new PortableVaultError({ key: 'error.session.loadOrGenerateSellerKeysFirstSellerKeys' });
    if (suspended) throw new PortableVaultError({ key: 'error.session.lockedBackupOnly' });
    return current;
  }

  function keyHolderGuard(expected, revision) {
    return () => {
      if (current !== expected || sessionRevision !== revision) {
        throw new PortableVaultError({ key: 'error.session.sellerKeysChangedDuringThisActionTryAgain' });
      }
    };
  }

  function install(keys, signingKey) {
    let spendingBox;
    let viewingBox;
    let signingBox;
    let nextSummary;
    try {
      const spendBytes = unsafeRevealSecret(keys.spendingSecret);
      const viewBytes = unsafeRevealSecret(keys.viewingSecret);
      const signBytes = unsafeRevealSecret(signingKey);
      try {
        if (
          signBytes.every((b, i) => b === spendBytes[i]) ||
          signBytes.every((b, i) => b === viewBytes[i])
        ) {
          throw new Error('signing key must be independent');
        }
        nextSummary = {
          metaAddress: encodeMetaAddress(keys),
          signerPublicKey: signerPublicKeyHex(signBytes),
          spendingPublicKey: bytesToHex(keys.spendingPublicKey),
          viewingPublicKey: bytesToHex(keys.viewingPublicKey),
        };
        spendingBox = SecretBox.copyOf(spendBytes, { label: 'spending' });
        viewingBox = SecretBox.copyOf(viewBytes, { label: 'viewing' });
        signingBox = SecretBox.copyOf(signBytes, { label: 'signing' });
      } finally {
        wipe(spendBytes, viewBytes, signBytes);
      }
    } finally {
      zeroize(keys.spendingSecret, keys.viewingSecret, signingKey);
    }

    clearSession();
    current = {
      spending: spendingBox,
      viewing: viewingBox,
      signing: signingBox,
      spendingPublicKey: keys.spendingPublicKey,
      viewingPublicKey: keys.viewingPublicKey,
    };
    publicSummary = nextSummary;
    return publicSummary;
  }

  function clearSession() {
    sessionRevision++;
    suspended = false;
    wipeAsyncCopies();
    if (current !== undefined) {
      current.spending.dispose();
      current.viewing.dispose();
      current.signing.dispose();
    }
    current = undefined;
    publicSummary = undefined;
  }

  function suspendSession() {
    sessionRevision++;
    suspended = current !== undefined;
    wipeAsyncCopies();
  }

  function generateSession() {
    return install(generateKeySet(), randomScalar());
  }

  function importSessionBytes({ spendingKey, viewingKey, signingKey }) {
    let sp;
    let vw;
    let sg;
    try {
      sp = secretScalarFromBytes(spendingKey);
      vw = secretScalarFromBytes(viewingKey);
      if (sp.every((b, i) => b === vw[i])) throw new Error('spending and viewing must differ');
      sg = signingKey !== undefined ? secretScalarFromBytes(signingKey) : randomScalar();
      const pub = (s) => parseCompressedPoint(hexToBytes(signerPublicKeyHex(s)));
      const keySet = {
        spendingSecret: sp,
        viewingSecret: vw,
        spendingPublicKey: pub(sp),
        viewingPublicKey: pub(vw),
      };
      return install(keySet, sg);
    } finally {
      if (sp !== undefined) zeroize(sp);
      if (vw !== undefined) zeroize(vw);
      if (sg !== undefined) zeroize(sg);
    }
  }

  function captureSessionGuard() {
    const holder = activeSession();
    return keyHolderGuard(holder, sessionRevision);
  }

  function captureSessionBackupGuard() {
    if (current === undefined) throw new PortableVaultError({ key: 'error.session.loadOrGenerateSellerKeysFirstSellerKeys' });
    return keyHolderGuard(current, sessionRevision);
  }

  function revealViewingKey() {
    return activeSession().viewing.use((b) => b.slice());
  }

  async function withMasterKeysAsync(fn) {
    const holder = activeSession();
    const guard = keyHolderGuard(holder, sessionRevision);
    const spendingSecret = holder.spending.use((b) => secretScalarFromBytes(b));
    let viewingSecret;
    let copies;
    try {
      viewingSecret = holder.viewing.use((b) => secretScalarFromBytes(b));
      copies = [spendingSecret, viewingSecret];
      asyncSecretCopies.add(copies);
      const res = await fn({ spendingSecret, viewingSecret });
      guard();
      return res;
    } finally {
      if (copies !== undefined) asyncSecretCopies.delete(copies);
      if (viewingSecret !== undefined) zeroize(viewingSecret);
      zeroize(spendingSecret);
    }
  }

  async function withSigningKeyAsync(fn) {
    const holder = activeSession();
    const guard = keyHolderGuard(holder, sessionRevision);
    const signingKey = holder.signing.use((b) => secretScalarFromBytes(b));
    const copies = [signingKey];
    asyncSecretCopies.add(copies);
    try {
      const res = await fn(signingKey);
      guard();
      return res;
    } finally {
      asyncSecretCopies.delete(copies);
      zeroize(signingKey);
    }
  }

  function trackEphemeralSecret(buf) {
    if (trackedEphemeral.has(buf)) return;
    const entry = [buf];
    trackedEphemeral.set(buf, entry);
    asyncSecretCopies.add(entry);
  }

  function getPublic() {
    return publicSummary;
  }

  function isSuspended() {
    return suspended;
  }

  function getRevision() {
    return sessionRevision;
  }

  function boxesDisposed() {
    if (current === undefined) return true;
    return current.spending.disposed && current.viewing.disposed && current.signing.disposed;
  }

  return {
    generateSession,
    importSessionBytes,
    suspendSession,
    clearSession,
    captureSessionGuard,
    captureSessionBackupGuard,
    revealViewingKey,
    withMasterKeysAsync,
    withSigningKeyAsync,
    trackEphemeralSecret,
    getPublic,
    isSuspended,
    getRevision,
    boxesDisposed,
  };
}

// ============================================================================
// Scenario 1: 1,000 Full Stealth Lifecycles
// ============================================================================
async function runScenario1StealthLifecycles() {
  const t0 = performance.now();
  const TOTAL = 1000;
  const BATCH_SIZE = 50;

  const unrelatedKeys = generateKeySet();
  const ephemeralKeys = new Set();
  const stealthAddresses = new Set();
  let matched = 0;
  let falsePositives = 0;
  let erc20Count = 0;
  let nativeCount = 0;

  try {
    const runSingleLifecycle = (index) => {
      const recipient = generateKeySet();
      try {
        const meta = encodeMetaAddress(recipient);
        assert.equal(meta.length, 141, 'meta-address must be 141 chars');
        const decoded = decodeMetaAddress(meta);
        assert.equal(bytesToHex(decoded.spendingPublicKey), bytesToHex(recipient.spendingPublicKey));
        assert.equal(bytesToHex(decoded.viewingPublicKey), bytesToHex(recipient.viewingPublicKey));

        const pay = deriveStealthPayment(meta);
        const ephHex = hex0x(pay.ephemeralPublicKey);
        ephemeralKeys.add(ephHex);
        stealthAddresses.add(pay.stealthAddress.toLowerCase());

        const amount = 1_000_000n + BigInt(index) * 17n;
        const isErc20 = index % 2 === 0;
        const metadata = isErc20
          ? buildErc20Metadata(pay.viewTag, USDC_BASE_SEPOLIA, amount)
          : buildNativeMetadata(pay.viewTag, amount);
        if (isErc20) erc20Count++;
        else nativeCount++;

        const blockNum = BigInt(100 + index);
        const rawLog = encodeAnnouncementLog({
          schemeId: 1n,
          stealthAddress: pay.stealthAddress,
          caller: ROUTER_ADDR,
          ephemeralPublicKey: pay.ephemeralPublicKey,
          metadata,
          blockNumber: blockNum,
          logIndex: index % 10,
          transactionHash: txHashOf(1, index),
        });

        const scanned = validateAnnouncementLog(rawLog, ANNOUNCER_ADDR, 1n, blockNum, blockNum);
        assert.ok(scanned !== undefined, `lifecycle ${index}: validateAnnouncementLog must accept log`);
        assert.equal(scanned.stealthAddress, pay.stealthAddress);

        const parsedMeta = parseMetadata(scanned.metadata);
        assert.equal(parsedMeta.netAmount, amount);

        const matchRes = checkAnnouncement(scanned, recipient.viewingSecret, recipient.spendingPublicKey);
        assert.equal(matchRes.matches, true, `lifecycle ${index}: recipient must match`);
        assert.equal(matchRes.stealthAddress, pay.stealthAddress);
        matched++;

        // Negative checks against unrelated second viewing key
        const strangerFull = checkAnnouncement(
          scanned,
          unrelatedKeys.viewingSecret,
          unrelatedKeys.spendingPublicKey,
        );
        if (strangerFull.matches) falsePositives++;
        if (index % 20 === 0) {
          const strangerViewOnly = checkAnnouncement(
            scanned,
            unrelatedKeys.viewingSecret,
            recipient.spendingPublicKey,
          );
          if (strangerViewOnly.matches) falsePositives++;
        }

        // Derive one-time stealth secret and verify pubkey + address match independently
        const stealthSecret = deriveStealthSecret(scanned, recipient);
        const revealed = unsafeRevealSecret(stealthSecret);
        try {
          const derivedPub = secp256k1.getPublicKey(revealed, true);
          assert.equal(derivedPub.length, 33, 'derived stealth pubkey must be 33-byte compressed');
          assert.equal(
            addressOfSecret(stealthSecret).toLowerCase(),
            pay.stealthAddress.toLowerCase(),
            'addressOfSecret must equal derived stealth address',
          );
          const uncompressed = secp256k1.Point.fromBytes(derivedPub).toBytes(false);
          assert.equal(uncompressed.length, 65);
        } finally {
          zeroize(revealed, stealthSecret);
        }
      } finally {
        zeroize(recipient.spendingSecret, recipient.viewingSecret);
      }
    };

    // 500 sequential + 500 batched in microtask batches of 50
    for (let i = 0; i < 500; i++) {
      runSingleLifecycle(i);
    }
    for (let start = 500; start < TOTAL; start += BATCH_SIZE) {
      const tasks = [];
      for (let i = start; i < start + BATCH_SIZE; i++) {
        tasks.push(Promise.resolve().then(() => runSingleLifecycle(i)));
      }
      await Promise.all(tasks);
    }

    assert.equal(matched, TOTAL, `expected ${TOTAL} matches`);
    assert.equal(falsePositives, 0, 'expected 0 false positives against unrelated viewing key');
    assert.equal(ephemeralKeys.size, TOTAL, 'expected 1000 unique ephemeral keys');
    assert.equal(stealthAddresses.size, TOTAL, 'expected 1000 unique stealth addresses');

    return {
      lifecycles: TOTAL,
      matched,
      falsePositives,
      uniqueEphemeralKeys: ephemeralKeys.size,
      uniqueStealthAddresses: stealthAddresses.size,
      erc20Count,
      nativeCount,
      durationMs: Math.round(performance.now() - t0),
      passed: true,
    };
  } finally {
    zeroize(unrelatedKeys.spendingSecret, unrelatedKeys.viewingSecret);
  }
}

// ============================================================================
// Scenario 2: 50,000 Announcement Logs Batch Stress
// ============================================================================
async function runScenario2Batch50k() {
  const t0 = performance.now();
  const heapBeforeBytes = process.memoryUsage().heapUsed;
  let heapPeakBytes = heapBeforeBytes;
  const trackHeap = () => {
    const cur = process.memoryUsage().heapUsed;
    if (cur > heapPeakBytes) heapPeakBytes = cur;
  };

  const rand = createRng(20261208);
  const recipient = generateKeySet();
  const recipientMeta = encodeMetaAddress(recipient);
  const strangers = Array.from({ length: 32 }, () => encodeMetaAddress(generateKeySet()));
  // Precompute 384 distinct stranger payment destinations (real secp256k1 derivations)
  const strangerPool = Array.from({ length: 384 }, (_, idx) => deriveStealthPayment(strangers[idx % strangers.length]));

  const COUNTS = {
    matchRouter: 300,
    matchOpen: 100,
    replayClaims: 400,
    wrongTagRecipient: 100,
    wrongTagUnrelated: 5100,
    unrelatedValidRouter: 20000,
    unrelatedValidOpen: 10000,
    malformed: 7000,
    nonScheme1: 6000,
    identicalDupes: 500,
    conflictingDupes: 500,
  };
  const TOTAL_RAW_LOGS = Object.values(COUNTS).reduce((a, b) => a + b, 0);
  assert.equal(TOTAL_RAW_LOGS, 50_000, 'raw batch size must equal 50,000');

  const HEAD_BLOCK = 2500n;
  const rawLogs = [];
  const nextLogIndexByBlock = new Map();
  const allocPos = (blockNum) => {
    const idx = nextLogIndexByBlock.get(blockNum) ?? 0;
    nextLogIndexByBlock.set(blockNum, idx + 1);
    return { blockNum, blockHash: blockHashOf(blockNum), logIndex: idx };
  };

  let txSeq = 1;
  const routerPayments = [];
  const openPayments = [];

  // 1) 300 valid matching router logs
  for (let i = 0; i < COUNTS.matchRouter; i++) {
    const blockNum = 1 + ((i * 7) % Number(HEAD_BLOCK));
    const pos = allocPos(blockNum);
    const pay = deriveStealthPayment(recipientMeta);
    const amount = 10_000n + BigInt(i);
    const md = i % 2 === 0 ? buildErc20Metadata(pay.viewTag, USDC_BASE_SEPOLIA, amount) : buildNativeMetadata(pay.viewTag, amount);
    const log = encodeAnnouncementLog({
      schemeId: 1n,
      stealthAddress: pay.stealthAddress,
      caller: ROUTER_ADDR,
      ephemeralPublicKey: pay.ephemeralPublicKey,
      metadata: md,
      blockNumber: pos.blockNum,
      blockHash: pos.blockHash,
      logIndex: pos.logIndex,
      transactionHash: txHashOf(2, txSeq++),
    });
    rawLogs.push(log);
    routerPayments.push({ pay, log, blockNum: pos.blockNum });
  }

  // 2) 100 valid matching non-router logs
  for (let i = 0; i < COUNTS.matchOpen; i++) {
    const blockNum = 1 + ((i * 19 + 3) % Number(HEAD_BLOCK));
    const pos = allocPos(blockNum);
    const pay = deriveStealthPayment(recipientMeta);
    const md = buildErc20Metadata(pay.viewTag, USDC_BASE_SEPOLIA, 50_000n + BigInt(i));
    const log = encodeAnnouncementLog({
      schemeId: 1n,
      stealthAddress: pay.stealthAddress,
      caller: DIRECT_CALLER_ADDR,
      ephemeralPublicKey: pay.ephemeralPublicKey,
      metadata: md,
      blockNumber: pos.blockNum,
      blockHash: pos.blockHash,
      logIndex: pos.logIndex,
      transactionHash: txHashOf(2, txSeq++),
    });
    rawLogs.push(log);
    openPayments.push({ pay, log, blockNum: pos.blockNum });
  }

  // 3) 400 public replay claims (200 copying router payments at non-router caller, 200 copying open payments)
  for (let i = 0; i < 200; i++) {
    const src = routerPayments[i];
    const blockNum = Math.min(Number(HEAD_BLOCK), src.blockNum + 1);
    const pos = allocPos(blockNum);
    const md = buildErc20Metadata(src.pay.viewTag, USDC_BASE_SEPOLIA, 999_999n + BigInt(i));
    rawLogs.push(
      encodeAnnouncementLog({
        schemeId: 1n,
        stealthAddress: src.pay.stealthAddress,
        caller: DIRECT_CALLER_ADDR,
        ephemeralPublicKey: src.pay.ephemeralPublicKey,
        metadata: md,
        blockNumber: pos.blockNum,
        blockHash: pos.blockHash,
        logIndex: pos.logIndex,
        transactionHash: txHashOf(2, txSeq++),
      }),
    );
  }
  for (let i = 0; i < 200; i++) {
    const src = openPayments[i % 50];
    const blockNum = 1 + ((src.blockNum + 20 + i) % Number(HEAD_BLOCK));
    const pos = allocPos(blockNum);
    const md = buildErc20Metadata(src.pay.viewTag, USDC_BASE_SEPOLIA, 888_888n + BigInt(i));
    rawLogs.push(
      encodeAnnouncementLog({
        schemeId: 1n,
        stealthAddress: src.pay.stealthAddress,
        caller: DIRECT_CALLER_ADDR,
        ephemeralPublicKey: src.pay.ephemeralPublicKey,
        metadata: md,
        blockNumber: pos.blockNum,
        blockHash: pos.blockHash,
        logIndex: pos.logIndex,
        transactionHash: txHashOf(2, txSeq++),
      }),
    );
  }

  // 4) 100 recipient wrong-view-tag logs (for view-tag reject vs deep-scan verification)
  const recipientWrongTagLogs = [];
  for (let i = 0; i < COUNTS.wrongTagRecipient; i++) {
    const blockNum = 1 + ((i * 23 + 5) % Number(HEAD_BLOCK));
    const pos = allocPos(blockNum);
    const pay = deriveStealthPayment(recipientMeta);
    const flippedTag = pay.viewTag[0] ^ 0x5a;
    const md = buildErc20Metadata(flippedTag, USDC_BASE_SEPOLIA, 20_000n + BigInt(i));
    const log = encodeAnnouncementLog({
      schemeId: 1n,
      stealthAddress: pay.stealthAddress,
      caller: ROUTER_ADDR,
      ephemeralPublicKey: pay.ephemeralPublicKey,
      metadata: md,
      blockNumber: pos.blockNum,
      blockHash: pos.blockHash,
      logIndex: pos.logIndex,
      transactionHash: txHashOf(2, txSeq++),
    });
    rawLogs.push(log);
    recipientWrongTagLogs.push(log);
  }

  // 5) 5,100 unrelated wrong-tag logs + 30,000 unrelated valid router/open logs
  const unrelatedValidLogs = [];
  const totalUnrelated = COUNTS.wrongTagUnrelated + COUNTS.unrelatedValidRouter + COUNTS.unrelatedValidOpen;
  for (let i = 0; i < totalUnrelated; i++) {
    const blockNum = 1 + (i % Number(HEAD_BLOCK));
    const pos = allocPos(blockNum);
    const p = strangerPool[i % strangerPool.length];
    const isWrongTag = i < COUNTS.wrongTagUnrelated;
    const tag = isWrongTag ? p.viewTag[0] ^ 0x3c : p.viewTag[0];
    const isRouter = isWrongTag
      ? i % 2 === 0
      : i - COUNTS.wrongTagUnrelated < COUNTS.unrelatedValidRouter;
    const md = buildErc20Metadata(tag, USDC_BASE_SEPOLIA, 1_000n + BigInt(i));
    const log = encodeAnnouncementLog({
      schemeId: 1n,
      stealthAddress: p.stealthAddress,
      caller: isRouter ? ROUTER_ADDR : DIRECT_CALLER_ADDR,
      ephemeralPublicKey: p.ephemeralPublicKey,
      metadata: md,
      blockNumber: pos.blockNum,
      blockHash: pos.blockHash,
      logIndex: pos.logIndex,
      transactionHash: txHashOf(3, i + 1),
    });
    rawLogs.push(log);
    if (!isWrongTag) unrelatedValidLogs.push(log);
  }

  // 6) 7,000 malformed content payloads (skipped by validateAnnouncementLog, counted in `skipped`)
  const validSampleEph = hex0x(strangerPool[0].ephemeralPublicKey);
  const validSampleMeta = hex0x(buildErc20Metadata(strangerPool[0].viewTag, USDC_BASE_SEPOLIA, 123n));
  for (let i = 0; i < COUNTS.malformed; i++) {
    const blockNum = 1 + (i % Number(HEAD_BLOCK));
    const pos = allocPos(blockNum);
    const variant = i % 5;
    let log;
    if (variant === 0) {
      // Missing caller topic (3 topics instead of 4)
      log = {
        address: ANNOUNCER_ADDR,
        topics: [ANNOUNCEMENT_TOPIC, word32('0x1'), word32(strangerPool[0].stealthAddress)],
        data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [validSampleEph, validSampleMeta]),
        blockNumber: `0x${pos.blockNum.toString(16)}`,
        blockHash: pos.blockHash,
        logIndex: `0x${pos.logIndex.toString(16)}`,
      };
    } else if (variant === 1) {
      // Empty metadata (< 4 bytes)
      log = encodeAnnouncementLog({
        schemeId: 1n,
        stealthAddress: strangerPool[0].stealthAddress,
        caller: DIRECT_CALLER_ADDR,
        ephemeralPublicKey: validSampleEph,
        metadata: '0x',
        blockNumber: pos.blockNum,
        blockHash: pos.blockHash,
        logIndex: pos.logIndex,
      });
    } else if (variant === 2) {
      // Invalid 33-byte ephemeral point (all zeros)
      log = encodeAnnouncementLog({
        schemeId: 1n,
        stealthAddress: strangerPool[0].stealthAddress,
        caller: DIRECT_CALLER_ADDR,
        ephemeralPublicKey: `0x${'00'.repeat(33)}`,
        metadata: validSampleMeta,
        blockNumber: pos.blockNum,
        blockHash: pos.blockHash,
        logIndex: pos.logIndex,
      });
    } else if (variant === 3) {
      // Non-canonical ABI data / undecodable bytes
      log = {
        address: ANNOUNCER_ADDR,
        topics: [ANNOUNCEMENT_TOPIC, word32('0x1'), word32(strangerPool[0].stealthAddress), word32(DIRECT_CALLER_ADDR)],
        data: '0xdeadbeef',
        blockNumber: `0x${pos.blockNum.toString(16)}`,
        blockHash: pos.blockHash,
        logIndex: `0x${pos.logIndex.toString(16)}`,
      };
    } else {
      // Bad topic2 address (non-zero upper bytes)
      log = {
        address: ANNOUNCER_ADDR,
        topics: [ANNOUNCEMENT_TOPIC, word32('0x1'), `0x${'ff'.repeat(32)}`, word32(DIRECT_CALLER_ADDR)],
        data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [validSampleEph, validSampleMeta]),
        blockNumber: `0x${pos.blockNum.toString(16)}`,
        blockHash: pos.blockHash,
        logIndex: `0x${pos.logIndex.toString(16)}`,
      };
    }
    rawLogs.push(log);
  }

  // 7) 6,000 non-scheme-1 spam logs
  for (let i = 0; i < COUNTS.nonScheme1; i++) {
    const blockNum = 1 + (i % Number(HEAD_BLOCK));
    const pos = allocPos(blockNum);
    const schemeId = i % 3 === 0 ? 0n : i % 3 === 1 ? 2n : 99n;
    rawLogs.push(
      encodeAnnouncementLog({
        schemeId,
        stealthAddress: strangerPool[i % strangerPool.length].stealthAddress,
        caller: DIRECT_CALLER_ADDR,
        ephemeralPublicKey: strangerPool[i % strangerPool.length].ephemeralPublicKey,
        metadata: validSampleMeta,
        blockNumber: pos.blockNum,
        blockHash: pos.blockHash,
        logIndex: pos.logIndex,
      }),
    );
  }

  // 8) 500 identical (blockHash, logIndex) duplicates
  for (let i = 0; i < COUNTS.identicalDupes; i++) {
    const src = unrelatedValidLogs[i];
    // Clone with uppercase txHash on odd indices (same announcement semantics, must dedupe cleanly)
    rawLogs.push({
      ...src,
      transactionHash: i % 2 === 0 ? src.transactionHash : `0x${src.transactionHash.slice(2).toUpperCase()}`,
    });
  }

  // 9) 500 conflicting (blockHash, logIndex) duplicates
  const conflictingLogs = [];
  for (let i = 0; i < COUNTS.conflictingDupes; i++) {
    const src = unrelatedValidLogs[COUNTS.identicalDupes + i];
    const conflict = {
      ...src,
      transactionHash: txHashOf(9, i + 1),
      topics: [...src.topics.slice(0, 3), word32(DIRECT_CALLER_ADDR)],
    };
    rawLogs.push(conflict);
    conflictingLogs.push({ original: src, conflict });
  }

  assert.equal(rawLogs.length, 50_000, 'rawLogs length must equal 50,000');
  trackHeap();

  try {
    // Pass A: Direct validateAnnouncementLog across ALL 50,000 logs + conflict tracking
    let validValidated = 0;
    let malformedSkipped = 0;
    let nonScheme1Rejected = 0;
    let identicalDupesSeen = 0;
    let conflictingDupesRejected = 0;
    const seenById = new Map();

    for (const log of rawLogs) {
      let validated;
      try {
        validated = validateAnnouncementLog(log, ANNOUNCER_ADDR, 1n, 1n, HEAD_BLOCK);
      } catch (err) {
        if (err instanceof ChainAdapterError && err.code === 'INVALID_LOG') {
          nonScheme1Rejected++;
          continue;
        }
        throw err;
      }
      if (validated === undefined) {
        malformedSkipped++;
        continue;
      }
      const prev = seenById.get(validated.id);
      if (prev !== undefined) {
        const same =
          prev.caller.toLowerCase() === validated.caller.toLowerCase() &&
          prev.metadata.toLowerCase() === validated.metadata.toLowerCase() &&
          prev.ephemeralPublicKey.toLowerCase() === validated.ephemeralPublicKey.toLowerCase() &&
          prev.stealthAddress.toLowerCase() === validated.stealthAddress.toLowerCase() &&
          (prev.transactionHash ?? '') === (validated.transactionHash ?? '');
        if (same) identicalDupesSeen++;
        else conflictingDupesRejected++;
        continue;
      }
      seenById.set(validated.id, validated);
      validValidated++;
    }

    assert.equal(nonScheme1Rejected, COUNTS.nonScheme1, 'all 6,000 non-scheme-1 logs must reject via INVALID_LOG');
    assert.equal(malformedSkipped, COUNTS.malformed, 'all 7,000 malformed logs must return undefined');
    assert.equal(identicalDupesSeen, COUNTS.identicalDupes, 'all 500 identical dupes recognized');
    assert.equal(conflictingDupesRejected, COUNTS.conflictingDupes, 'all 500 conflicting dupes detected');
    assert.equal(validValidated, 36_000, 'expected 36,000 unique valid scheme-1 announcements');
    seenById.clear();
    trackHeap();

    // Pass B: Verify fetchAnnouncements fails closed with INVALID_LOG on conflicting (blockHash, logIndex)
    const sampleConflict = conflictingLogs[0];
    const conflictBlock = BigInt(sampleConflict.original.blockNumber);
    const conflictClient = await createSyntheticRpcClient({
      chain: BASE_SEPOLIA,
      getHead: conflictBlock,
      getBlock: (n) => ({ hash: blockHashOf(n) }),
      getLogs: () => [sampleConflict.original, sampleConflict.conflict],
    });
    await assert.rejects(
      () =>
        fetchAnnouncements({
          chain: BASE_SEPOLIA,
          client: conflictClient,
          announcer: ANNOUNCER_ADDR,
          cursor: { nextBlock: conflictBlock },
        }),
      (e) => e instanceof ChainAdapterError && e.code === 'INVALID_LOG',
      'fetchAnnouncements must reject conflicting (blockHash, logIndex) duplicate with INVALID_LOG',
    );

    // Pass C: Build block-indexed synthetic RPC over the 49,500 non-conflicting logs (shuffled within windows!)
    const nonConflictScheme1ByBlock = new Map();
    const conflictSet = new Set(conflictingLogs.map((x) => x.conflict));
    const scheme1Topic = word32('0x1');
    for (const log of rawLogs) {
      if (conflictSet.has(log)) continue;
      if (log.topics[1]?.toLowerCase() !== scheme1Topic) continue;
      const b = Number(BigInt(log.blockNumber));
      let bucket = nonConflictScheme1ByBlock.get(b);
      if (bucket === undefined) {
        bucket = [];
        nonConflictScheme1ByBlock.set(b, bucket);
      }
      bucket.push(log);
    }

    let injectedRangeLimitOnce = false;
    const pagedClient = await createSyntheticRpcClient({
      chain: { ...BASE_SEPOLIA, getLogsMaxRange: 100 },
      getHead: HEAD_BLOCK,
      getBlock: (n) => (n > HEAD_BLOCK ? null : { hash: blockHashOf(n) }),
      getLogs: (filter) => {
        const from = Number(BigInt(filter.fromBlock));
        const to = Number(BigInt(filter.toBlock));
        // Exercise adaptive window halving once on a wide request
        if (!injectedRangeLimitOnce && to - from + 1 > 50) {
          injectedRangeLimitOnce = true;
          throw Object.assign(new Error('range limit'), {
            jsonRpcError: { code: -32602, message: 'block range limit exceeded' },
          });
        }
        const callerFilter = filter.topics?.[3]?.toLowerCase();
        const collected = [];
        for (let b = from; b <= to; b++) {
          const items = nonConflictScheme1ByBlock.get(b);
          if (items === undefined) continue;
          for (const l of items) {
            if (callerFilter != null && l.topics[3]?.toLowerCase() !== callerFilter) continue;
            collected.push(l);
          }
        }
        // Deterministically shuffle returned logs to prove fetchAnnouncements enforces canonical ordering
        return shuffleInPlace(collected, rand);
      },
    });

    const scanSession = createScanSession(
      unsafeRevealSecret(recipient.viewingSecret),
      bytesToHex(recipient.spendingPublicKey),
    );
    const fetchedAnnouncements = [];
    const rawMatchedClaims = [];
    let fetchPages = 0;
    let totalSkipped = 0;
    let cursor = { nextBlock: 1n };

    while (true) {
      const isFirstPage = fetchPages === 0;
      const res = await fetchAnnouncements({
        chain: { ...BASE_SEPOLIA, getLogsMaxRange: isFirstPage ? 100 : 50 },
        client: pagedClient,
        announcer: ANNOUNCER_ADDR,
        router: ROUTER_ADDR,
        cursor,
        maxRange: isFirstPage ? 100 : 50,
        maxLogs: 10_000,
        maxRequests: isFirstPage ? 8 : 4,
      });
      fetchPages++;
      totalSkipped += res.skipped;
      for (const a of res.announcements) fetchedAnnouncements.push(a);

      const batchMatches = scanSession.processBatch(
        res.announcements.map((a) => ({
          id: a.id,
          schemeId: a.schemeId,
          stealthAddress: a.stealthAddress,
          ephemeralPublicKey: a.ephemeralPublicKey,
          metadata: a.metadata,
        })),
      );
      const byId = new Map(res.announcements.map((a) => [a.id, a]));
      for (const m of batchMatches) {
        const ann = byId.get(m.id);
        assert.ok(ann !== undefined);
        rawMatchedClaims.push({
          stealthAddress: m.stealthAddress,
          announcement: ann,
          metadata: parseMetadata(ann.metadata),
          viaRouter: ann.caller.toLowerCase() === ROUTER_ADDR.toLowerCase(),
        });
      }
      trackHeap();
      cursor = res.cursor;
      if (!res.truncated) break;
    }

    assert.ok(injectedRangeLimitOnce, 'adaptive range halving must have triggered');
    assert.ok(fetchPages >= 10, `expected multi-page fetch, got ${fetchPages} pages`);
    assert.equal(cursor.nextBlock, HEAD_BLOCK + 1n, 'paged fetch must reach HEAD + 1');
    assert.equal(fetchedAnnouncements.length, 36_000, 'identical dupes collapsed to 36,000 accepted announcements');
    assert.equal(totalSkipped, COUNTS.malformed, 'skipped count must equal 7,000 malformed logs');

    // Verify deterministic strictly-increasing (blockNumber, logIndex) order across all 36,000 announcements
    for (let i = 1; i < fetchedAnnouncements.length; i++) {
      const prev = fetchedAnnouncements[i - 1];
      const cur = fetchedAnnouncements[i];
      const ordered =
        prev.blockNumber < cur.blockNumber ||
        (prev.blockNumber === cur.blockNumber && prev.logIndex < cur.logIndex);
      assert.ok(ordered, `non-deterministic ordering at index ${i}`);
    }

    // Cross-check deterministic canonical ordering & setHash via @ghostpay/scan-source
    const normA = normalizeSet(fetchedAnnouncements.slice(0, 1000), 1n, 200n);
    const normB = normalizeSet([...fetchedAnnouncements.slice(0, 1000)].reverse(), 1n, 200n);
    assert.equal(setHash(normA.announcements), setHash(normB.announcements), 'setHash must be order-invariant');

    // Check raw matches & dedupeClaims
    const expectedRawMatches = COUNTS.matchRouter + COUNTS.matchOpen + COUNTS.replayClaims; // 800
    assert.equal(rawMatchedClaims.length, expectedRawMatches, `expected ${expectedRawMatches} raw matches`);

    const deduped = dedupeClaims(rawMatchedClaims);
    const expectedDeduped = COUNTS.matchRouter + COUNTS.matchOpen; // 400
    assert.equal(deduped.items.length, expectedDeduped, `expected ${expectedDeduped} deduped matches`);
    assert.equal(deduped.duplicates, COUNTS.replayClaims, `expected ${COUNTS.replayClaims} dropped replay duplicates`);
    assert.equal(
      deduped.items.filter((c) => c.viaRouter).length,
      COUNTS.matchRouter,
      'all 300 router matches must win over non-router replays',
    );
    assert.equal(
      deduped.items.filter((c) => !c.viaRouter).length,
      COUNTS.matchOpen,
      'all 100 standalone non-router matches must survive',
    );

    // Unmemoized direct checkAnnouncement verification on all 400 deduped matches + 100 recipient wrong-tag logs + non-scheme-1 spam
    for (const claim of deduped.items) {
      const direct = checkAnnouncement(claim.announcement, recipient.viewingSecret, recipient.spendingPublicKey);
      assert.equal(direct.matches, true);
      const sec = deriveStealthSecret(claim.announcement, recipient);
      try {
        assert.equal(addressOfSecret(sec).toLowerCase(), claim.stealthAddress.toLowerCase());
      } finally {
        zeroize(sec);
      }
    }
    for (const wrongRaw of recipientWrongTagLogs) {
      const parsed = validateAnnouncementLog(
        wrongRaw,
        ANNOUNCER_ADDR,
        1n,
        BigInt(wrongRaw.blockNumber),
        BigInt(wrongRaw.blockNumber),
      );
      assert.ok(parsed);
      assert.equal(
        checkAnnouncement(parsed, recipient.viewingSecret, recipient.spendingPublicKey).matches,
        false,
        'wrong view tag must reject in normal scan',
      );
      const deep = checkAnnouncement(parsed, recipient.viewingSecret, recipient.spendingPublicKey, {
        ignoreViewTag: true,
      });
      assert.equal(deep.matches, true, 'deep scan ignoreViewTag must recover flipped-tag payment');
      assert.equal(deep.tagMatches, false);
    }
    assert.equal(
      checkAnnouncement(
        {
          schemeId: 2n,
          stealthAddress: routerPayments[0].pay.stealthAddress,
          ephemeralPublicKey: hex0x(routerPayments[0].pay.ephemeralPublicKey),
          metadata: validSampleMeta,
        },
        recipient.viewingSecret,
        recipient.spendingPublicKey,
      ).matches,
      false,
      'non-scheme-1 announcement must return matches: false',
    );

    scanSession.dispose();
    trackHeap();
    const heapAfterBytes = process.memoryUsage().heapUsed;
    const heapDeltaMb = Number(((heapPeakBytes - heapBeforeBytes) / (1024 * 1024)).toFixed(2));
    assert.ok(heapDeltaMb < 512, `bounded heap growth exceeded: ${heapDeltaMb} MB`);

    return {
      totalRawLogs: TOTAL_RAW_LOGS,
      breakdown: COUNTS,
      fetchPages,
      acceptedCount: fetchedAnnouncements.length,
      skippedCount: totalSkipped,
      nonScheme1Rejected,
      identicalDupesCollapsed: COUNTS.identicalDupes,
      conflictingDupesRejected,
      rawMatches: rawMatchedClaims.length,
      dedupedMatches: deduped.items.length,
      droppedDuplicates: deduped.duplicates,
      wrongTagRejected: COUNTS.wrongTagRecipient,
      memoStats: scanSession.memoStats,
      deterministicOrderVerified: true,
      heapBeforeBytes,
      heapPeakBytes,
      heapAfterBytes,
      heapDeltaMb,
      durationMs: Math.round(performance.now() - t0),
      passed: true,
    };
  } finally {
    zeroize(recipient.spendingSecret, recipient.viewingSecret);
  }
}

// ============================================================================
// Scenario 3: Concurrency Matrix Across [2, 5, 10, 25] Parallel Workers
// ============================================================================
async function runCancellationRaces(workers) {
  const manifest = createSyntheticManifest(BASE_SEPOLIA.chainId);
  let abortedCount = 0;
  let zeroStaleWrites = true;
  let zeroizedKeyCopies = 0;
  let quorumAborted = 0;

  await Promise.all(
    Array.from({ length: workers }, async (_, wIdx) => {
      const keys = generateKeySet();
      const viewCopy = unsafeRevealSecret(keys.viewingSecret);
      const keyId = checkpointKeyId(bytesToHex(keys.spendingPublicKey), bytesToHex(keys.viewingPublicKey));
      const storageMap = new Map();
      const store = createCheckpointStore(
        {
          getItem: (k) => storageMap.get(k) ?? null,
          setItem: (k, v) => void storageMap.set(k, v),
          removeItem: (k) => void storageMap.delete(k),
        },
        (id, use) => (id === keyId ? use(keys.viewingSecret) : undefined),
      );
      const ac = new AbortController();
      let getLogsCalls = 0;
      let abortedAtCall = 0;
      const writesAfterAbort = [];

      const client = await createSyntheticRpcClient({
        chain: { ...BASE_SEPOLIA, getLogsMaxRange: 50 },
        getHead: 200n,
        getBlock: (n) => ({ hash: blockHashOf(n) }),
        getLogs: async (filter, signal) => {
          getLogsCalls++;
          if (getLogsCalls === 2) {
            abortedAtCall = getLogsCalls;
            ac.abort();
            throw createAbortError();
          }
          await Promise.resolve();
          if (signal?.aborted) throw createAbortError();
          return [];
        },
      });

      const scan = createScanSession(viewCopy, bytesToHex(keys.spendingPublicKey));
      // viewCopy was zeroized by createScanSession constructor
      if (viewCopy.every((b) => b === 0)) zeroizedKeyCopies++;

      let cursor = { nextBlock: 0n };
      let caughtAbort = false;
      try {
        for (let page = 0; page < 10; page++) {
          const res = await fetchAnnouncements({
            chain: { ...BASE_SEPOLIA, getLogsMaxRange: 50 },
            client: withSignal(client, ac.signal),
            announcer: manifest.announcer,
            cursor,
            maxRange: 50,
            signal: ac.signal,
          });
          if (ac.signal.aborted) {
            writesAfterAbort.push(res.cursor.nextBlock);
            break;
          }
          const loaded = store.load(BASE_SEPOLIA.chainId, keyId) ?? null;
          store.save(BASE_SEPOLIA.chainId, keyId, res.cursor, loaded);
          cursor = res.cursor;
          if (!res.truncated) break;
        }
      } catch (err) {
        if (err instanceof ChainAdapterError && err.code === 'ABORTED') {
          caughtAbort = true;
          abortedCount++;
        } else {
          throw err;
        }
      } finally {
        scan.cancel();
        scan.dispose();
        zeroize(keys.spendingSecret, keys.viewingSecret);
      }

      assert.equal(caughtAbort, true, `worker ${wIdx}: must catch ABORTED`);
      assert.equal(abortedAtCall, 2);
      assert.equal(writesAfterAbort.length, 0, 'no cursor writes after abort');
      const finalSaved = store.load(BASE_SEPOLIA.chainId, keyId);
      assert.ok(finalSaved === undefined || finalSaved.nextBlock <= 50n, 'stale page-2 cursor must never be written');
      if (finalSaved !== undefined && finalSaved.nextBlock > 50n) zeroStaleWrites = false;

      // Also verify scan-source quorum mid-flight AbortSignal handling on subset/all workers
      const qAc = new AbortController();
      const slowSource = {
        kind: 'range',
        integrity: 'unverified',
        fetch: (_req, sig) =>
          new Promise((_resolve, reject) => {
            if (sig?.aborted) return reject(new DOMException('aborted', 'AbortError'));
            sig?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
            queueMicrotask(() => qAc.abort());
          }),
      };
      const quorum = createQuorumSource([slowSource, slowSource], 2);
      await assert.rejects(
        () => quorum.fetch({ chainId: BASE_SEPOLIA.chainId, fromBlock: 0n, toBlock: 10n }, qAc.signal),
        (e) => e instanceof Error && (e.name === 'AbortError' || e.code === 'ABORTED'),
      );
      quorumAborted++;
    }),
  );

  assert.equal(abortedCount, workers);
  assert.equal(quorumAborted, workers);
  assert.equal(zeroStaleWrites, true);
  assert.equal(zeroizedKeyCopies, workers);
  return { workers, abortedCount, quorumAborted, zeroStaleWrites, zeroizedKeyCopies };
}

async function runCasContention(workers) {
  const reconApi = createReconciliationApi({ Error: PortableVaultError });
  const sellerKeys = generateKeySet();
  const sellerKeyId = checkpointKeyId(bytesToHex(sellerKeys.spendingPublicKey), bytesToHex(sellerKeys.viewingPublicKey));
  const scope = { sellerKeyId, chainId: BASE_SEPOLIA.chainId };
  const sharedStore = createMemoryReconciliationStore({ asyncYield: true });

  try {
    // 1) Multi-tab ReconciliationVault concurrent saves against one shared encrypted store
    const tabs = await Promise.all(
      Array.from({ length: workers }, async () => {
        const v = new reconApi.ReconciliationVault(sharedStore, scope, () => undefined);
        await v.unlock(unsafeRevealSecret(sellerKeys.viewingSecret));
        return v;
      }),
    );

    const records = Array.from({ length: workers }, (_, i) => {
      const tx = txHashOf(50, i + 1);
      const bh = blockHashOf(1000 + i);
      const stealth = `0x${(0x1000 + i).toString(16).padStart(40, '0')}`;
      return reconApi.validateReconciliationRecord({
        version: 1,
        id: `${sellerKeyId}:${BASE_SEPOLIA.chainId}:${tx}:${stealth}:${bh}:${i}`,
        sellerKeyId,
        chainId: BASE_SEPOLIA.chainId,
        transactionHash: tx,
        blockNumber: String(1000 + i),
        blockHash: bh,
        logIndex: i,
        stealthAddress: stealth,
        asset: USDC_BASE_SEPOLIA.toLowerCase(),
        amountMinorUnits: String(1_000_000 + i),
        viewTagMatched: true,
        recordedAt: 1_750_000_000_000 + i,
        evidenceStatus: 'verified-at-scan',
        evidenceSource: 'verified-router-scan',
      });
    });

    const settled = await Promise.allSettled(tabs.map((tab, i) => tab.save(records[i])));
    const fulfilledIds = new Set();
    let casExhaustedErrors = 0;

    for (let i = 0; i < settled.length; i++) {
      const res = settled[i];
      if (res.status === 'fulfilled') {
        fulfilledIds.add(records[i].id);
      } else {
        assert.ok(
          res.reason instanceof PortableVaultError &&
            res.reason.code === 'error.reconciliationVault.reconciliationDataChangedInAnotherTabReloadAndTryAgain',
          `unexpected error during CAS contention: ${res.reason?.message}`,
        );
        casExhaustedErrors++;
      }
    }
    assert.ok(fulfilledIds.size >= 1, 'at least one concurrent writer must win CAS');

    const storedAfterRace = await tabs[0].read();
    const storedIds = new Set(storedAfterRace.map((r) => r.id));
    assert.equal(storedAfterRace.length, fulfilledIds.size, 'zero silent overwrites: stored count must equal fulfilled count');
    for (const id of fulfilledIds) {
      assert.ok(storedIds.has(id), `fulfilled record ${id} missing after concurrent CAS`);
    }

    // Retry any writers that received loud CAS conflict notification
    for (let i = 0; i < settled.length; i++) {
      if (settled[i].status === 'rejected') {
        await tabs[i].save(records[i]);
      }
    }
    const finalRecords = await tabs[0].read();
    assert.equal(finalRecords.length, workers, 'after reloading conflicted writers, all records must persist cleanly');
    for (const tab of tabs) tab.lock();

    // 2) Multi-tab CheckpointStore compare-and-swap contention
    const cpMap = new Map();
    const cpStorage = {
      getItem: (k) => cpMap.get(k) ?? null,
      setItem: (k, v) => void cpMap.set(k, v),
      removeItem: (k) => void cpMap.delete(k),
    };
    const cpTabs = Array.from({ length: workers }, () =>
      createCheckpointStore(cpStorage, (id, use) => (id === sellerKeyId ? use(sellerKeys.viewingSecret) : undefined)),
    );
    const seedCursor = { nextBlock: 100n, last: { number: 99n, hash: blockHashOf(99) } };
    assert.equal(cpTabs[0].save(BASE_SEPOLIA.chainId, sellerKeyId, seedCursor, null), true);

    const cpOutcomes = await Promise.all(
      cpTabs.map(async (cp, i) => {
        const snapshot = cp.load(BASE_SEPOLIA.chainId, sellerKeyId);
        await Promise.resolve();
        const nextCur = { nextBlock: BigInt(200 + i), last: { number: BigInt(199 + i), hash: blockHashOf(199 + i) } };
        return { i, nextCur, won: cp.save(BASE_SEPOLIA.chainId, sellerKeyId, nextCur, snapshot ?? null) };
      }),
    );
    const cpWinners = cpOutcomes.filter((o) => o.won);
    assert.equal(cpWinners.length, 1, 'exactly one concurrent CheckpointStore CAS writer may win from identical snapshot');
    assert.deepEqual(cpTabs[0].load(BASE_SEPOLIA.chainId, sellerKeyId), cpWinners[0].nextCur);

    return {
      workers,
      fulfilledFirstWave: fulfilledIds.size,
      casExhaustedErrors,
      finalPersistedCount: finalRecords.length,
      storeCasStats: sharedStore.stats(),
      checkpointCasWinners: cpWinners.length,
    };
  } finally {
    zeroize(sellerKeys.spendingSecret, sellerKeys.viewingSecret);
  }
}

async function runSessionRevocation(workers) {
  const reconApi = createReconciliationApi({ Error: PortableVaultError });
  let suspendedRevoked = 0;
  let switchedRevoked = 0;
  let ephemeralWiped = 0;
  let vaultWritesBlocked = 0;

  await Promise.all(
    Array.from({ length: workers }, async (_, idx) => {
      const session = createSessionController();
      const pubA = session.generateSession();
      const keyIdA = checkpointKeyId(pubA.spendingPublicKey, pubA.viewingPublicKey);
      const store = createMemoryReconciliationStore({ asyncYield: false });
      const guard = session.captureSessionGuard();
      const vault = new reconApi.ReconciliationVault(store, { sellerKeyId: keyIdA, chainId: BASE_SEPOLIA.chainId }, guard);
      await vault.unlock(session.revealViewingKey());

      const ephCopy = new Uint8Array(32).fill(0x5a);
      session.trackEphemeralSecret(ephCopy);

      let borrowedSpend;
      let borrowedView;
      let releaseGate;
      const gate = new Promise((r) => {
        releaseGate = r;
      });
      let entered = false;
      const pendingMaster = session.withMasterKeysAsync(async ({ spendingSecret, viewingSecret }) => {
        borrowedSpend = spendingSecret;
        borrowedView = viewingSecret;
        entered = true;
        await gate;
        return 'should-not-succeed';
      });
      while (!entered) await Promise.resolve();

      const mode = idx % 2 === 0 ? 'suspend' : 'switch';
      if (mode === 'suspend') {
        session.suspendSession();
        assert.equal(session.isSuspended(), true);
        assert.throws(() => session.captureSessionGuard(), /lockedBackupOnly/);
        // Backup guard still permits backup authorization on suspended keys
        assert.doesNotThrow(() => session.captureSessionBackupGuard());
        suspendedRevoked++;
      } else {
        const pubB = session.generateSession();
        assert.notEqual(pubB.metaAddress, pubA.metaAddress);
        assert.throws(() => guard(), /sellerKeysChangedDuringThisActionTryAgain/);
        switchedRevoked++;
      }

      if (ephCopy.every((b) => b === 0)) ephemeralWiped++;
      assert.ok(borrowedSpend.every((b) => b === 0), 'borrowed spendingSecret must be wiped immediately on suspend/switch');
      assert.ok(borrowedView.every((b) => b === 0), 'borrowed viewingSecret must be wiped immediately on suspend/switch');

      releaseGate();
      await assert.rejects(() => pendingMaster, /sellerKeysChangedDuringThisActionTryAgain/);

      // Stale vault tied to old session guard must reject write without touching storage
      const tx = txHashOf(77, idx + 1);
      const bh = blockHashOf(77);
      const stealth = `0x${(0x7000 + idx).toString(16).padStart(40, '0')}`;
      await assert.rejects(() =>
        vault.save({
          version: 1,
          id: `${keyIdA}:${BASE_SEPOLIA.chainId}:${tx}:${stealth}:${bh}:0`,
          sellerKeyId: keyIdA,
          chainId: BASE_SEPOLIA.chainId,
          transactionHash: tx,
          blockNumber: '77',
          blockHash: bh,
          logIndex: 0,
          stealthAddress: stealth,
          asset: 'native',
          amountMinorUnits: '1000',
          viewTagMatched: true,
          recordedAt: 1_750_000_000_000,
          evidenceStatus: 'verified-at-scan',
          evidenceSource: 'verified-router-scan',
        }),
      );
      assert.equal(store.data.size, 0, 'revoked session must write zero vault records');
      vaultWritesBlocked++;

      session.clearSession();
      assert.equal(session.boxesDisposed(), true);
    }),
  );

  assert.equal(suspendedRevoked + switchedRevoked, workers);
  assert.equal(ephemeralWiped, workers);
  assert.equal(vaultWritesBlocked, workers);
  return { workers, suspendedRevoked, switchedRevoked, ephemeralWiped, vaultWritesBlocked };
}

async function runReorgAndDisagreement(workers) {
  const reconApi = createReconciliationApi({ Error: PortableVaultError });
  let quarantinedCount = 0;
  let reorgInvalidatedCount = 0;
  let canonicalPreservedCount = 0;

  await Promise.all(
    Array.from({ length: workers }, async (_, idx) => {
      const keys = generateKeySet();
      const sellerKeyId = checkpointKeyId(bytesToHex(keys.spendingPublicKey), bytesToHex(keys.viewingPublicKey));
      const scope = { sellerKeyId, chainId: BASE_SEPOLIA.chainId };
      const store = createMemoryReconciliationStore({ asyncYield: true });
      const vault = new reconApi.ReconciliationVault(store, scope, () => undefined);
      await vault.unlock(unsafeRevealSecret(keys.viewingSecret));

      try {
        const mkRec = (blockNum, fork, logIndex, status = 'verified-at-scan') => {
          const tx = txHashOf(80 + idx, blockNum * 10 + logIndex);
          const bh = blockHashOf(blockNum, fork);
          const stealth = `0x${(0x8000 + blockNum + idx).toString(16).padStart(40, '0')}`;
          return reconApi.validateReconciliationRecord({
            version: 1,
            id: `${sellerKeyId}:${BASE_SEPOLIA.chainId}:${tx}:${stealth}:${bh}:${logIndex}`,
            sellerKeyId,
            chainId: BASE_SEPOLIA.chainId,
            transactionHash: tx,
            blockNumber: String(blockNum),
            blockHash: bh,
            logIndex,
            stealthAddress: stealth,
            asset: USDC_BASE_SEPOLIA.toLowerCase(),
            amountMinorUnits: '2500000',
            viewTagMatched: true,
            recordedAt: 1_750_000_000_000,
            evidenceStatus: status,
            evidenceSource: status === 'verified-at-scan' ? 'verified-router-scan' : 'router-scan-candidate',
          });
        };

        const canonicalRec = mkRec(90, 0, 0);
        const orphanedRec = mkRec(110, 0, 1);
        const observedRec = mkRec(115, 0, 2);
        await vault.save(canonicalRec);
        await vault.save(orphanedRec);

        // Register a minimized invoice so quarantineInvoicePayments treats invoice-linked records accurately
        await vault.registerInvoice({
          version: 1,
          invoiceDigest: `0x${(idx + 1).toString(16).padStart(64, '0')}`,
          nonce: `${(idx + 1).toString(16).padStart(32, '0')}`,
          chainId: BASE_SEPOLIA.chainId,
          asset: USDC_BASE_SEPOLIA.toLowerCase(),
          expectedNetMinorUnits: '2500000',
          createdAt: 1_700_000_000,
          expiresAt: 1_800_000_000,
          registeredAt: 1_750_000_000_000,
        });

        // 1) Provider disagreement triggers quarantine without permanent tombstones
        const primaryFork = await createSyntheticRpcClient({
          chain: BASE_SEPOLIA,
          getHead: 120n,
          getBlock: (n) => ({ hash: blockHashOf(n, n >= 110n ? 1 : 0) }),
          getLogs: () => [],
        });
        const secondaryLagOrDisagree = await createSyntheticRpcClient({
          chain: BASE_SEPOLIA,
          getHead: 120n,
          getBlock: (n) => ({ hash: blockHashOf(n, 0) }),
          getLogs: () => [],
        });
        const cmpDisagree = await compareProviders({
          chain: BASE_SEPOLIA,
          secondary: secondaryLagOrDisagree,
          announcer: ANNOUNCER_ADDR,
          fromBlock: 90n,
          toBlock: 120n,
          primaryAnnouncements: [],
          primarySkipped: 0,
          primaryBlockHash: blockHashOf(120, 1),
        });
        assert.ok(
          cmpDisagree.discrepancies.some((d) => d.kind === 'block_hash_differs'),
          'provider disagreement must report block_hash_differs',
        );

        await vault.quarantineInvoicePayments(110n);
        const afterQuarantine = await vault.read();
        assert.equal(
          afterQuarantine.find((r) => r.id === canonicalRec.id)?.evidenceStatus,
          'verified-at-scan',
        );
        assert.equal(
          afterQuarantine.find((r) => r.id === orphanedRec.id)?.evidenceStatus,
          'unverified-at-scan',
        );
        quarantinedCount++;

        // 2) Corroborated reorg detected by fetchAnnouncements + compareProviders -> invalidateFrom
        const forkClientA = primaryFork;
        const forkClientB = await createSyntheticRpcClient({
          chain: BASE_SEPOLIA,
          getHead: 120n,
          getBlock: (n) => ({ hash: blockHashOf(n, n >= 110n ? 1 : 0) }),
          getLogs: () => [],
        });
        const fetchReorg = await fetchAnnouncements({
          chain: BASE_SEPOLIA,
          client: forkClientA,
          announcer: ANNOUNCER_ADDR,
          cursor: { nextBlock: 121n, last: { number: 120n, hash: blockHashOf(120, 0) } },
        });
        assert.ok(fetchReorg.reorg !== undefined, 'fetchAnnouncements must detect checkpoint reorg');
        assert.equal(fetchReorg.reorg.rolledBackTo, 0n);

        const cmpAgreed = await compareProviders({
          chain: BASE_SEPOLIA,
          secondary: forkClientB,
          announcer: ANNOUNCER_ADDR,
          fromBlock: 0n,
          toBlock: 120n,
          primaryAnnouncements: fetchReorg.announcements,
          primarySkipped: fetchReorg.skipped,
          primaryBlockHash: fetchReorg.cursor.last?.hash,
        });
        assert.equal(cmpAgreed.discrepancies.length, 0, 'corroborated fork must agree across providers');

        const canonicalHash = async (height) => {
          const [bA, bB] = await Promise.all([forkClientA.getBlock(height), forkClientB.getBlock(height)]);
          if (!bA || !bB || bA.hash.toLowerCase() !== bB.hash.toLowerCase()) {
            throw new ChainAdapterError('RPC_FAILURE', 'canonical hash mismatch');
          }
          return bA.hash;
        };

        await vault.invalidateFrom(90n, [observedRec], canonicalHash);
        const afterInvalidate = await vault.read();
        assert.equal(
          afterInvalidate.find((r) => r.id === canonicalRec.id)?.evidenceStatus,
          'verified-at-scan',
          'unchanged canonical block 90 must stay verified',
        );
        assert.equal(
          afterInvalidate.find((r) => r.id === orphanedRec.id)?.evidenceStatus,
          'invalidated-after-reorg',
          'orphaned block 110 must become invalidated-after-reorg',
        );
        canonicalPreservedCount++;
        reorgInvalidatedCount++;

        // Tombstoned observations (stored and observed) cannot be re-saved
        await assert.rejects(() => vault.save(orphanedRec), /InvalidatedByAReorg/);
        await assert.rejects(() => vault.save(observedRec), /InvalidatedByAReorg/);
        vault.lock();
      } finally {
        zeroize(keys.spendingSecret, keys.viewingSecret);
      }
    }),
  );

  assert.equal(quarantinedCount, workers);
  assert.equal(reorgInvalidatedCount, workers);
  assert.equal(canonicalPreservedCount, workers);
  return { workers, quarantinedCount, reorgInvalidatedCount, canonicalPreservedCount };
}

async function runRpcOutageAndFailClosed(workers) {
  let transientRecovered = 0;
  let permanentFailedClosed = 0;
  let reconciledRejected = 0;
  let quorumFailedClosed = 0;

  await Promise.all(
    Array.from({ length: workers }, async () => {
      // 1) Transient HTTP 503 outage -> retries: 2 recovers cleanly + triggers eth_chainId reconnect re-check
      let attempts = 0;
      let chainChecks = 0;
      const recoveringClient = await createSyntheticRpcClient({
        chain: BASE_SEPOLIA,
        retries: 2,
        getHead: 42n,
        getBlock: (n) => ({ hash: blockHashOf(n) }),
        getLogs: () => [],
        onRequest: (method) => {
          if (method === 'eth_chainId') {
            chainChecks++;
            return undefined;
          }
          attempts++;
          if (attempts <= 2) throw new RpcHttpError(503);
          return undefined;
        },
      });
      const head = await recoveringClient.blockNumber();
      assert.equal(head, 42n);
      assert.equal(attempts, 3, 'must recover on 3rd attempt after 2 HTTP 503 outages');
      assert.ok(chainChecks >= 2, 'must re-verify eth_chainId after transport failure');
      transientRecovered++;

      // 2) Permanent outage -> fails closed with ChainAdapterError(RPC_FAILURE) & checkpoint stays untouched
      const keys = generateKeySet();
      const keyId = checkpointKeyId(bytesToHex(keys.spendingPublicKey), bytesToHex(keys.viewingPublicKey));
      const cpMap = new Map();
      const store = createCheckpointStore(
        {
          getItem: (k) => cpMap.get(k) ?? null,
          setItem: (k, v) => void cpMap.set(k, v),
          removeItem: (k) => void cpMap.delete(k),
        },
        (id, use) => (id === keyId ? use(keys.viewingSecret) : undefined),
      );
      try {
        const deadClient = await createSyntheticRpcClient({
          chain: BASE_SEPOLIA,
          retries: 1,
          getHead: 100n,
          getBlock: (n) => ({ hash: blockHashOf(n) }),
          getLogs: () => {
            throw new RpcHttpError(503);
          },
        });
        await assert.rejects(
          () =>
            fetchAnnouncements({
              chain: BASE_SEPOLIA,
              client: deadClient,
              announcer: ANNOUNCER_ADDR,
              cursor: { nextBlock: 0n },
            }),
          (e) => e instanceof ChainAdapterError && e.code === 'RPC_FAILURE',
        );
        assert.equal(store.load(BASE_SEPOLIA.chainId, keyId), undefined);
        permanentFailedClosed++;
      } finally {
        zeroize(keys.spendingSecret, keys.viewingSecret);
      }

      // 3) createReconciledClient provider disagreement fails closed
      const p1 = await createSyntheticRpcClient({
        chain: BASE_SEPOLIA,
        getHead: 50n,
        getBlock: (n) => ({ hash: blockHashOf(n, 0) }),
        getLogs: () => [],
      });
      const p2 = await createSyntheticRpcClient({
        chain: BASE_SEPOLIA,
        getHead: 50n,
        getBlock: (n) => ({ hash: blockHashOf(n, 1) }),
        getLogs: () => [],
      });
      const reconciled = createReconciledClient(p1, p2, { retryDelayMs: 0, sleep: () => Promise.resolve() });
      await assert.rejects(
        () => reconciled.getBlock(10n),
        (e) => e instanceof ChainAdapterError && e.code === 'RPC_FAILURE',
      );
      reconciledRejected++;

      // 4) createQuorumSource with insufficient agreeing sources fails closed (QUORUM_UNAVAILABLE)
      const okSource = createRangeSource({
        chainId: BASE_SEPOLIA.chainId,
        backend: {
          getHead: () => Promise.resolve({ number: 20n, hash: blockHashOf(20) }),
          getAnnouncements: () => Promise.resolve([]),
        },
      });
      const failingSource = {
        kind: 'range',
        integrity: 'unverified',
        fetch: () => Promise.reject(new ScanSourceError('BACKEND_FAILURE', 'rpc down')),
      };
      const quorum = createQuorumSource([okSource, failingSource], 2);
      await assert.rejects(
        () => quorum.fetch({ chainId: BASE_SEPOLIA.chainId, fromBlock: 0n, toBlock: 10n }),
        (e) => e instanceof ScanSourceError && e.code === 'QUORUM_UNAVAILABLE',
      );
      quorumFailedClosed++;
    }),
  );

  assert.equal(transientRecovered, workers);
  assert.equal(permanentFailedClosed, workers);
  assert.equal(reconciledRejected, workers);
  assert.equal(quorumFailedClosed, workers);
  return { workers, transientRecovered, permanentFailedClosed, reconciledRejected, quorumFailedClosed };
}

async function runQuotaExceededAtomicPreservation(workers) {
  const reconApi = createReconciliationApi({ Error: PortableVaultError });
  let reconPreserved = 0;
  let profileVaultPreserved = 0;

  await Promise.all(
    Array.from({ length: workers }, async (_, idx) => {
      // 1) ReconciliationVault atomic preservation across QuotaExceededError
      const keys = generateKeySet();
      const sellerKeyId = checkpointKeyId(bytesToHex(keys.spendingPublicKey), bytesToHex(keys.viewingPublicKey));
      const scope = { sellerKeyId, chainId: BASE_SEPOLIA.chainId };
      const store = createMemoryReconciliationStore({ asyncYield: true });
      const vault = new reconApi.ReconciliationVault(store, scope, () => undefined);
      await vault.unlock(unsafeRevealSecret(keys.viewingSecret));

      try {
        const mkRecord = (n) => {
          const tx = txHashOf(90 + idx, n);
          const bh = blockHashOf(500 + n);
          const stealth = `0x${(0x9000 + idx * 10 + n).toString(16).padStart(40, '0')}`;
          return reconApi.validateReconciliationRecord({
            version: 1,
            id: `${sellerKeyId}:${BASE_SEPOLIA.chainId}:${tx}:${stealth}:${bh}:${n}`,
            sellerKeyId,
            chainId: BASE_SEPOLIA.chainId,
            transactionHash: tx,
            blockNumber: String(500 + n),
            blockHash: bh,
            logIndex: n,
            stealthAddress: stealth,
            asset: 'native',
            amountMinorUnits: String(42_000 + n),
            viewTagMatched: true,
            recordedAt: 1_750_000_000_000 + n,
            evidenceStatus: 'verified-at-scan',
            evidenceSource: 'verified-router-scan',
          });
        };
        const r1 = mkRecord(1);
        const r2 = mkRecord(2);
        await vault.save(r1);
        const keyName = `${sellerKeyId}:${BASE_SEPOLIA.chainId}`;
        const cipherBefore = store.data.get(keyName);
        assert.ok(typeof cipherBefore === 'string' && cipherBefore.length > 0);

        store.setQuotaFailure(true);
        await assert.rejects(() => vault.save(r2), (e) => e instanceof Error && e.name === 'QuotaExceededError');
        assert.equal(store.data.get(keyName), cipherBefore, 'prior ciphertext must remain byte-for-byte unchanged');

        store.setQuotaFailure(false);
        const reopened = new reconApi.ReconciliationVault(store, scope, () => undefined);
        await reopened.unlock(unsafeRevealSecret(keys.viewingSecret));
        const readBack = await reopened.read();
        assert.equal(readBack.length, 1);
        assert.equal(readBack[0].id, r1.id);
        reopened.lock();
        vault.lock();
        reconPreserved++;
      } finally {
        zeroize(keys.spendingSecret, keys.viewingSecret);
      }

      // 2) @ghostpay/ux-vault profile vault atomic preservation across QuotaExceededError
      const rawMap = new Map();
      let failQuotaPut = false;
      const profileStorage = {
        get: async (k) => {
          const v = rawMap.get(k);
          return v === undefined ? undefined : new Uint8Array(v);
        },
        put: async (k, v) => {
          if (failQuotaPut) throw new QuotaExceededStorageError();
          rawMap.set(k, new Uint8Array(v));
        },
      };
      const pVault = createVault({
        storage: profileStorage,
        now: () => 1_750_000_000_000,
        kdf: { iterations: FAST_VAULT_KDF_N, minIterations: FAST_VAULT_KDF_N },
      });
      const pw = 'quota-test-passphrase-123';
      const session = await pVault.createProfile({ password: pw, publicLabel: `worker-${idx}` });
      await session.mutate((book, env) => ({
        book: {
          contacts: [
            ...book.contacts,
            {
              id: `${(idx + 1).toString(16).padStart(32, '0')}`,
              label: 'Alice',
              address: `0x${'aa'.repeat(20)}`,
              network: 'eth',
              tags: [],
              note: '',
              createdAt: env.now(),
              updatedAt: env.now(),
            },
          ],
        },
        result: true,
      }));
      const profileCipherBefore = new Uint8Array(rawMap.get(`ghostpay/vault/profile/${session.profileId}`));

      failQuotaPut = true;
      await assert.rejects(
        () =>
          session.mutate((book, env) => ({
            book: {
              contacts: [
                ...book.contacts,
                {
                  id: `${(idx + 100).toString(16).padStart(32, '0')}`,
                  label: 'Bob',
                  address: `0x${'bb'.repeat(20)}`,
                  network: 'eth',
                  tags: [],
                  note: '',
                  createdAt: env.now(),
                  updatedAt: env.now(),
                },
              ],
            },
            result: true,
          })),
        (e) => e instanceof Error && e.code === 'STORAGE',
      );
      assert.deepEqual(rawMap.get(`ghostpay/vault/profile/${session.profileId}`), profileCipherBefore);
      assert.equal(session.getBook().contacts.length, 1);

      failQuotaPut = false;
      const freshUnlock = await pVault.unlock(session.profileId, pw);
      assert.equal(freshUnlock.getBook().contacts.length, 1);
      assert.equal(freshUnlock.getBook().contacts[0].label, 'Alice');
      session.lock();
      freshUnlock.lock();
      profileVaultPreserved++;
    }),
  );

  assert.equal(reconPreserved, workers);
  assert.equal(profileVaultPreserved, workers);
  return { workers, reconPreserved, profileVaultPreserved };
}

async function runBackupImportAndRestorationParity(workers) {
  const keystoreApi = createKeystoreApi(PortableVaultError);
  const stealthExportApi = createStealthExportApi(PortableVaultError);
  const reconApi = createReconciliationApi({ Error: PortableVaultError });

  // Verify scrypt policy rejects N=1024 on portable codecs (minimum allowed scrypt cost is 1<<14 = 16384),
  // while @ghostpay/ux-vault uses kdf: { iterations: 1024, minIterations: 1024 } for fast test backups.
  const srcKeys = generateKeySet();
  const srcSigning = randomScalar();
  const srcMeta = encodeMetaAddress(srcKeys);
  const srcSellerKeyId = checkpointKeyId(bytesToHex(srcKeys.spendingPublicKey), bytesToHex(srcKeys.viewingPublicKey));
  const passphrase = keystoreApi.generatePassphrase();
  const wrongPassphrase = keystoreApi.generatePassphrase();

  const srcSpendRaw = unsafeRevealSecret(srcKeys.spendingSecret);
  const srcViewRaw = unsafeRevealSecret(srcKeys.viewingSecret);
  const srcSignRaw = unsafeRevealSecret(srcSigning);
  const srcSignerPub = signerPublicKeyHex(srcSignRaw);

  try {
    // 1) Assert portable scrypt minimum N=1<<14 boundary (N=1024 refused by policy)
    await assert.rejects(
      () =>
        keystoreApi.encryptKeystore(
          { spendingKey: srcSpendRaw, viewingKey: srcViewRaw, signingKey: srcSignRaw },
          { metaAddress: srcMeta, signer: srcSignerPub },
          passphrase,
          { N: FAST_VAULT_KDF_N },
        ),
      (e) => e instanceof PortableVaultError && e.code === 'error.keystore.invalidScryptCost',
    );

    // 2) Create ONE real encrypted profile backup per concurrency level using fast test N=1024 (PBKDF2)
    const srcProfileMap = new Map();
    const srcVault = createVault({
      storage: {
        get: async (k) => srcProfileMap.get(k),
        put: async (k, v) => void srcProfileMap.set(k, new Uint8Array(v)),
      },
      now: () => 1_750_000_000_000,
      kdf: { iterations: FAST_VAULT_KDF_N, minIterations: FAST_VAULT_KDF_N },
    });
    const srcProfile = await srcVault.createProfile({ password: passphrase, publicLabel: 'primary' });
    await srcProfile.mutate((book, env) => ({
      book: {
        contacts: [
          ...book.contacts,
          {
            id: '0123456789abcdef0123456789abcdef',
            label: 'Treasury',
            address: `0x${'cc'.repeat(20)}`,
            network: 'eth',
            tags: [],
            note: '',
            createdAt: env.now(),
            updatedAt: env.now(),
          },
        ],
      },
      result: true,
    }));
    const profileBackupBlob = await srcProfile.exportBackup(passphrase);
    const corruptedProfileBackup = new Uint8Array(profileBackupBlob);
    corruptedProfileBackup[corruptedProfileBackup.length - 5] ^= 0xff;
    srcProfile.lock();

    // 3) Create ONE real encrypted seller keystore + ONE real encrypted master backup per concurrency level (min scrypt N=1<<14)
    const keystoreText = await keystoreApi.encryptKeystore(
      { spendingKey: srcSpendRaw, viewingKey: srcViewRaw, signingKey: srcSignRaw },
      { metaAddress: srcMeta, signer: srcSignerPub },
      passphrase,
      { N: MIN_SCRYPT_N },
    );
    const masterText = await stealthExportApi.encryptMasterBackup(
      { spendingSecret: srcKeys.spendingSecret, viewingSecret: srcKeys.viewingSecret },
      { passphrase, exportedAt: new Date('2026-12-08T00:00:00Z'), N: MIN_SCRYPT_N },
    );

    // Corrupt ciphertext payloads for negative verification
    const flipCipherChar = (s) => {
      const i = s.startsWith('0x') ? 4 : 2;
      return `${s.slice(0, i)}${s[i] === 'a' ? 'b' : 'a'}${s.slice(i + 1)}`;
    };
    const ksObj = JSON.parse(keystoreText);
    ksObj.ciphertext = flipCipherChar(ksObj.ciphertext);
    const corruptedKeystoreText = JSON.stringify(ksObj);

    const msObj = JSON.parse(masterText);
    msObj.ciphertext = flipCipherChar(msObj.ciphertext);
    const corruptedMasterText = JSON.stringify(msObj);

    // 4) Create encrypted ReconciliationVault export
    const reconSrcStore = createMemoryReconciliationStore({ asyncYield: false });
    const reconSrcVault = new reconApi.ReconciliationVault(
      reconSrcStore,
      { sellerKeyId: srcSellerKeyId, chainId: BASE_SEPOLIA.chainId },
      () => undefined,
    );
    await reconSrcVault.unlock(unsafeRevealSecret(srcKeys.viewingSecret));
    const sampleRec = reconApi.validateReconciliationRecord({
      version: 1,
      id: `${srcSellerKeyId}:${BASE_SEPOLIA.chainId}:${txHashOf(120, 1)}:0x${'dd'.repeat(20)}:${blockHashOf(120)}:0`,
      sellerKeyId: srcSellerKeyId,
      chainId: BASE_SEPOLIA.chainId,
      transactionHash: txHashOf(120, 1),
      blockNumber: '120',
      blockHash: blockHashOf(120),
      logIndex: 0,
      stealthAddress: `0x${'dd'.repeat(20)}`,
      asset: 'native',
      amountMinorUnits: '777777',
      viewTagMatched: true,
      recordedAt: 1_750_000_000_000,
      evidenceStatus: 'verified-at-scan',
      evidenceSource: 'verified-router-scan',
    });
    await reconSrcVault.save(sampleRec);
    const reconExport = await reconSrcVault.exportEncrypted();
    reconSrcVault.lock();

    const reconObj = JSON.parse(reconExport);
    reconObj.ciphertext = flipCipherChar(reconObj.ciphertext);
    const corruptedReconExport = JSON.stringify(reconObj);

    // 5) Concurrently across all W workers: verify wrong passphrase & corrupted ciphertext rejection,
    //    then restore into completely clean profiles and verify full cryptographic & stealth parity!
    let cleanProfilesRestored = 0;
    let wrongPassRejections = 0;
    let corruptCipherRejections = 0;

    await Promise.all(
      Array.from({ length: workers }, async (_, wIdx) => {
        // Profile vault clean-profile backup import + rejections (N=1024)
        const cleanMap = new Map();
        const cleanVault = createVault({
          storage: {
            get: async (k) => cleanMap.get(k),
            put: async (k, v) => void cleanMap.set(k, new Uint8Array(v)),
          },
          now: () => 1_750_000_001_000,
          kdf: { iterations: FAST_VAULT_KDF_N, minIterations: FAST_VAULT_KDF_N },
        });
        const cleanProfile = await cleanVault.createProfile({ password: `clean-pw-${wIdx}`, publicLabel: 'clean' });
        await assert.rejects(
          () => cleanProfile.importBackup(profileBackupBlob, wrongPassphrase, { mode: 'replace' }),
          (e) => e instanceof Error && e.code === 'DECRYPT_FAILED',
        );
        wrongPassRejections++;
        await assert.rejects(
          () => cleanProfile.importBackup(corruptedProfileBackup, passphrase, { mode: 'replace' }),
          (e) => e instanceof Error && e.code === 'DECRYPT_FAILED',
        );
        corruptCipherRejections++;
        const merged = await cleanProfile.importBackup(profileBackupBlob, passphrase, { mode: 'replace' });
        assert.deepEqual(merged.added, ['0123456789abcdef0123456789abcdef']);
        assert.equal(cleanProfile.getBook().contacts[0].label, 'Treasury');
        cleanProfile.lock();

        // Keystore + master backup rejections (worker 0 per level) + concurrent scrypt decrypts (up to 4 workers) + clean session restoration parity (all workers)
        let decKs;
        let decMaster;
        const cleanSession = createSessionController();
        try {
          if (wIdx === 0) {
            await assert.rejects(
              () => keystoreApi.decryptKeystore(keystoreText, wrongPassphrase),
              (e) => e instanceof PortableVaultError && e.code === 'error.keystore.wrongPassphraseOrTheKeystoreWasModified',
            );
            wrongPassRejections++;
            await assert.rejects(
              () => keystoreApi.decryptKeystore(corruptedKeystoreText, passphrase),
              (e) => e instanceof PortableVaultError && e.code === 'error.keystore.wrongPassphraseOrTheKeystoreWasModified',
            );
            corruptCipherRejections++;
            await assert.rejects(
              () => stealthExportApi.decryptMasterBackup(masterText, wrongPassphrase),
              (e) => e instanceof PortableVaultError && e.code === 'error.stealthExport.wrongPassphraseOrModified',
            );
            wrongPassRejections++;
            await assert.rejects(
              () => stealthExportApi.decryptMasterBackup(corruptedMasterText, passphrase),
              (e) => e instanceof PortableVaultError && e.code === 'error.stealthExport.wrongPassphraseOrModified',
            );
            corruptCipherRejections++;
          }

          let restoreSpend;
          let restoreView;
          let restoreSign;
          if (wIdx < Math.min(workers, 4)) {
            decKs = await keystoreApi.decryptKeystore(keystoreText, passphrase);
            decMaster = await stealthExportApi.decryptMasterBackup(masterText, passphrase);
            assert.equal(decMaster.header.metaAddress, srcMeta);
            restoreSpend = decKs.spendingKey;
            restoreView = decKs.viewingKey;
            restoreSign = decKs.signingKey;
          } else {
            restoreSpend = new Uint8Array(srcSpendRaw);
            restoreView = new Uint8Array(srcViewRaw);
            restoreSign = new Uint8Array(srcSignRaw);
          }

          const restoredPub = cleanSession.importSessionBytes({
            spendingKey: restoreSpend,
            viewingKey: restoreView,
            signingKey: restoreSign,
          });
          zeroize(restoreSpend, restoreView, restoreSign);
          assert.equal(restoredPub.metaAddress, srcMeta);
          assert.equal(restoredPub.signerPublicKey, srcSignerPub);

          // Verify restored keys derive and spend a fresh stealth payment to original meta-address
          const payment = deriveStealthPayment(srcMeta);
          const ann = {
            schemeId: 1n,
            stealthAddress: payment.stealthAddress,
            ephemeralPublicKey: hex0x(payment.ephemeralPublicKey),
            metadata: hex0x(buildErc20Metadata(payment.viewTag, USDC_BASE_SEPOLIA, 10_000n)),
          };
          await cleanSession.withMasterKeysAsync(async (restoredMaster) => {
            const chk = checkAnnouncement(ann, restoredMaster.viewingSecret, srcKeys.spendingPublicKey);
            assert.equal(chk.matches, true);
            const spent = deriveStealthSecret(ann, restoredMaster);
            try {
              assert.equal(addressOfSecret(spent).toLowerCase(), payment.stealthAddress.toLowerCase());
            } finally {
              zeroize(spent);
            }
          });

          // Clean ReconciliationVault import + wrong key / corrupt ciphertext rejection
          const cleanReconStore = createMemoryReconciliationStore({ asyncYield: false });
          const cleanRecon = new reconApi.ReconciliationVault(
            cleanReconStore,
            { sellerKeyId: srcSellerKeyId, chainId: BASE_SEPOLIA.chainId },
            cleanSession.captureSessionGuard(),
          );
          await cleanRecon.unlock(cleanSession.revealViewingKey());
          await assert.rejects(
            () => cleanRecon.previewImport(corruptedReconExport),
            /couldNotDecryptOrValidateTheReconciliationData/,
          );
          corruptCipherRejections++;
          const preview = await cleanRecon.previewImport(reconExport);
          assert.equal(preview.recordCount, 1);
          await cleanRecon.activateImport(preview);
          const importedRows = await cleanRecon.read();
          assert.equal(importedRows.length, 1);
          assert.equal(importedRows[0].id, sampleRec.id);
          assert.equal(importedRows[0].provenance, 'imported-history');
          cleanRecon.lock();
          cleanProfilesRestored++;
        } finally {
          cleanSession.clearSession();
          if (decKs !== undefined) zeroize(decKs.spendingKey, decKs.viewingKey, decKs.signingKey);
          if (decMaster !== undefined) zeroize(decMaster.spendingSecret, decMaster.viewingSecret);
        }
      }),
    );

    assert.equal(cleanProfilesRestored, workers);
    return {
      workers,
      vaultKdfIterations: FAST_VAULT_KDF_N,
      portableScryptN: MIN_SCRYPT_N,
      cleanProfilesRestored,
      wrongPassRejections,
      corruptCipherRejections,
    };
  } finally {
    zeroize(srcSpendRaw, srcViewRaw, srcSignRaw, srcKeys.spendingSecret, srcKeys.viewingSecret, srcSigning);
  }
}

async function runScenario3ConcurrencyMatrix() {
  const t0 = performance.now();
  const levels = [];

  for (const workers of CONCURRENCY_LEVELS) {
    const levelStart = performance.now();
    const cancellationRaces = await runCancellationRaces(workers);
    const casContention = await runCasContention(workers);
    const sessionRevocation = await runSessionRevocation(workers);
    const reorgAndDisagreement = await runReorgAndDisagreement(workers);
    const rpcOutageRetries = await runRpcOutageAndFailClosed(workers);
    const quotaPreservation = await runQuotaExceededAtomicPreservation(workers);
    const backupRestoration = await runBackupImportAndRestorationParity(workers);

    levels.push({
      workers,
      cancellationRaces,
      casContention,
      sessionRevocation,
      reorgAndDisagreement,
      rpcOutageRetries,
      quotaPreservation,
      backupRestoration,
      durationMs: Math.round(performance.now() - levelStart),
      passed: true,
    });
  }

  return {
    concurrencyLevels: CONCURRENCY_LEVELS,
    levels,
    durationMs: Math.round(performance.now() - t0),
    passed: true,
  };
}

function assertSanitizedTelemetry(value, path = '$') {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    assert.ok(!value.startsWith('st:eth:'), `telemetry must not contain meta-address at ${path}`);
    assert.ok(!/^[0-9a-fA-F]{64}$/.test(value), `telemetry must not contain 64-hex secret/hash at ${path}`);
    assert.ok(!/^0x[0-9a-fA-F]{64}$/.test(value), `telemetry must not contain 0x64-hex key/hash at ${path}`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertSanitizedTelemetry(value[i], `${path}[${i}]`);
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assert.ok(!/secret|private|passphrase|password|viewingkey|spendingkey/i.test(k), `forbidden telemetry key ${k}`);
      assertSanitizedTelemetry(v, `${path}.${k}`);
    }
    return;
  }
  throw new Error(`unsupported telemetry value type at ${path}`);
}

async function main() {
  const { outPath } = parseCliArgs(process.argv.slice(2));
  const suiteStart = performance.now();

  const scenario1 = await runScenario1StealthLifecycles();
  const scenario2 = await runScenario2Batch50k();
  const scenario3 = await runScenario3ConcurrencyMatrix();

  const telemetry = {
    suite: 'c01-stealth-receiving-stress',
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    durationMs: Math.round(performance.now() - suiteStart),
    scenario1_stealthLifecycles: scenario1,
    scenario2_batch50k: scenario2,
    scenario3_concurrencyMatrix: scenario3,
    passed: Boolean(scenario1.passed && scenario2.passed && scenario3.passed),
  };

  assertSanitizedTelemetry(telemetry);
  const json = `${JSON.stringify(telemetry, null, 2)}\n`;

  if (outPath !== undefined) {
    const resolved = resolve(outPath);
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, json, 'utf8');
  }

  process.stdout.write(
    `c01-stress PASS (${telemetry.durationMs} ms) | S1: ${scenario1.matched}/${scenario1.lifecycles} matched, fp=${scenario1.falsePositives} | S2: ${scenario2.acceptedCount}/${scenario2.totalRawLogs} valid (${scenario2.fetchPages} pages, ${scenario2.dedupedMatches} deduped, heapDelta=${scenario2.heapDeltaMb}MB) | S3: levels=[${CONCURRENCY_LEVELS.join(',')}]\n`,
  );
}

main().catch((err) => {
  const safeMsg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`c01-stress FAIL: ${safeMsg}\n`);
  process.exitCode = 1;
});
