import { spawnSync } from 'node:child_process';
import { createCipheriv, createECDH, createHash, randomBytes, scryptSync } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveStealthPayment,
  deriveStealthSecret,
  encodeMetaAddress,
  generateKeySet,
  randomScalar,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
  type RandomSource,
  type SecretScalar,
  type StealthKeySet,
} from '@ghostpay/core-crypto';
import { canonicalize } from '@ghostpay/invoice-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createKeystoreApi,
  createStealthExportApi,
  PortableVaultError,
  type KeystoreFile,
  type StealthExportAnnouncement,
  type StealthKeypairHeader,
  type VerifiedStealthPayment,
} from './portable.js';

// Synthetic keys only. Real scrypt/AES-GCM/curve operations, with N=2^14 explicitly bounded for
// test workloads. This is interoperability and ownership evidence, not a production-cost benchmark,
// a guarantee of JS memory erasure, balance/finality evidence or a substitute for an independent audit.
const N = 1 << 14;
const PASS = 'harbor-monsoon-orchid-cobalt-zephyr-tundra';
const EXPORTED_AT = new Date('2026-12-05T12:34:56Z');
const CHAIN = 11155111;
const api = createStealthExportApi();
const legacy = createKeystoreApi();
const asHex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString('hex')}`;
const reveal = (key: SecretScalar): string => {
  const bytes = unsafeRevealSecret(key);
  try { return asHex(bytes); } finally { zeroize(bytes); }
};

function rng(seed: string): RandomSource {
  let counter = 0;
  return {
    getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array === null) return array;
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let offset = 0; offset < bytes.length; offset += 32) {
        const block = createHash('sha256').update(`${seed}:${counter++}`).digest();
        bytes.set(block.subarray(0, Math.min(32, bytes.length - offset)), offset);
      }
      return array;
    },
  };
}

function permute<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  const source = rng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const word = new Uint32Array(1);
    source.getRandomValues(word);
    const j = (word[0] as number) % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function publicOf(secret: Uint8Array): string {
  const curve = createECDH('secp256k1');
  curve.setPrivateKey(secret);
  return curve.getPublicKey('hex', 'compressed');
}

function seller(seed: string) {
  const keys = generateKeySet(rng(`recovery:receiver:${seed}`));
  const signing = randomScalar(rng(`recovery:signer:${seed}`));
  const secrets = {
    spendingKey: unsafeRevealSecret(keys.spendingSecret),
    viewingKey: unsafeRevealSecret(keys.viewingSecret),
    signingKey: unsafeRevealSecret(signing),
  };
  const meta = { metaAddress: encodeMetaAddress(keys), signer: publicOf(secrets.signingKey) };
  return {
    keys, secrets, meta,
    wipe: () => { zeroize(keys.spendingSecret, keys.viewingSecret, signing, ...Object.values(secrets)); },
  };
}

function events(keys: StealthKeySet, seed: string, count = 8): StealthExportAnnouncement[] {
  return Array.from({ length: count }, (_, i) => {
    const payment = deriveStealthPayment(encodeMetaAddress(keys), rng(`recovery:payment:${seed}:${i}`));
    // Half require deep recovery. The one-byte filter is not an authorization check.
    const tag = (payment.viewTag[0] as number) ^ (i % 2 === 0 ? 0 : 0x40);
    return {
      schemeId: 1n, stealthAddress: payment.stealthAddress,
      ephemeralPublicKey: asHex(payment.ephemeralPublicKey), metadata: asHex(Uint8Array.of(tag)),
      blockHash: asHex(createHash('sha256').update(`recovery:block:${seed}:${i}`).digest()),
      blockNumber: BigInt(100 + i), logIndex: i,
    };
  });
}

function verified(keys: Pick<StealthKeySet, 'viewingSecret' | 'spendingSecret'>, event: StealthExportAnnouncement): VerifiedStealthPayment {
  return api.buildVerifiedPayment({ keys, announcement: event, chainId: CHAIN, exportedAt: EXPORTED_AT });
}

// The child can read only its temporary directory. It receives the existing independent reference
// reader, its two pinned noble dependencies and the export file. No GhostPay package or browser state
// is available. This is a fresh-process interoperability check, not a browser/download UX test.
let isolated = '';
let reader = '';
let nextFile = 0;
const originalReader = fileURLToPath(new URL('../../../scripts/recovery/stealth-export-recover.mjs', import.meta.url));
const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';

beforeAll(() => {
  isolated = mkdtempSync(join(tmpdir(), 'ghostpay-seeded-recovery-'));
  reader = join(isolated, 'recover.mjs');
  cpSync(originalReader, reader);
  const vendor = join(isolated, 'node_modules', '@noble');
  mkdirSync(vendor, { recursive: true });
  for (const [name, entry] of [['curves', '@noble/curves/secp256k1.js'], ['hashes', '@noble/hashes/sha3.js']] as const) {
    cpSync(dirname(fileURLToPath(import.meta.resolve(entry))), join(vendor, name), { recursive: true, dereference: true });
  }
  const denied = spawnSync(process.execPath, [permission, `--allow-fs-read=${isolated}`, '-e',
    "try { require('node:fs').readFileSync(process.argv[1]); process.exitCode = 1; } catch (error) { if (error.code !== 'ERR_ACCESS_DENIED') throw error; }",
    originalReader,
  ], { cwd: isolated, env: { PATH: '' }, encoding: 'utf8', timeout: 10_000 });
  expect(denied.error).toBeUndefined();
  expect(denied.status, denied.stderr).toBe(0);
});

afterAll(() => { if (isolated !== '') rmSync(isolated, { recursive: true, force: true }); });

interface RecoveryOutput {
  readonly metaAddress?: string;
  readonly count?: number;
  readonly payments?: readonly { readonly stealthAddress: string; readonly privateKey?: string }[];
  readonly announcements?: readonly {
    readonly stealthAddress: string; readonly owned: boolean; readonly privateKey?: string;
    readonly announcedViewTag: string; readonly derivedViewTag: string;
  }[];
}

function offline(text: string, flags: readonly string[], passphrase = PASS) {
  const path = join(isolated, `generated-${nextFile++}.json`);
  writeFileSync(path, text);
  return spawnSync(process.execPath, [permission, `--allow-fs-read=${isolated}`, reader, path, ...flags], {
    cwd: isolated, env: { PATH: '' }, input: `${passphrase}\n`, encoding: 'utf8', timeout: 15_000, maxBuffer: 512 * 1024,
  });
}

function recovered(text: string, flags: readonly string[]): { result: RecoveryOutput; output: string } {
  const child = offline(text, flags);
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  return { result: JSON.parse(child.stdout) as RecoveryOutput, output: child.stdout + child.stderr };
}

function scanFlags(announcements: readonly StealthExportAnnouncement[]): string[] {
  return announcements.flatMap(({ schemeId, stealthAddress, ephemeralPublicKey, metadata }) => [
    '--scan-announcement', JSON.stringify({ schemeId: String(schemeId), stealthAddress, ephemeralPublicKey, metadata }),
  ]);
}

/** Independent AES sealer creates authentic, deliberately inconsistent plaintext for identity checks. */
function sealSeller(template: KeystoreFile, body: Record<string, string>): string {
  const file = {
    ...template, kdfParams: { ...template.kdfParams, salt: randomBytes(16).toString('hex') }, iv: randomBytes(12).toString('hex'),
  };
  const { N: cost, r, p, salt } = file.kdfParams;
  const key = scryptSync(PASS.normalize('NFKC'), Buffer.from(salt, 'hex'), 32, { N: cost, r, p, maxmem: 2 ** 29 });
  const plain = Buffer.from(JSON.stringify(body));
  try {
    const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'hex'));
    cipher.setAAD(Buffer.from(`GhostPay.keystore.v1|${file.meta.metaAddress}|${file.meta.signer}|${cost}|${r}|${p}`));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('hex');
    return JSON.stringify({ ...file, ciphertext });
  } finally { zeroize(key, plain); }
}

function sealArchive(header: StealthKeypairHeader, privateKeys: readonly string[]): string {
  const fresh = {
    ...header, kdf: { ...header.kdf, salt: asHex(randomBytes(16)) }, cipher: { ...header.cipher, iv: asHex(randomBytes(12)) },
  };
  const { N: cost, r, p, salt } = fresh.kdf;
  const key = scryptSync(PASS.normalize('NFKC'), Buffer.from(salt.slice(2), 'hex'), 32, { N: cost, r, p, maxmem: 2 ** 29 });
  const plain = Buffer.from(JSON.stringify({ privateKeys }));
  try {
    const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(fresh.cipher.iv.slice(2), 'hex'));
    cipher.setAAD(Buffer.from(`GhostPay.stealth-keypair.v1\n${canonicalize(fresh)}`));
    return JSON.stringify({ ...fresh, ciphertext: asHex(Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])) });
  } finally { zeroize(key, plain); }
}

describe('seeded portable backup and independent recovery security stress', () => {
  it.each([20261205, 20261206, 0x19a2, 0x748b])('recovers newly generated seller, master and selected-payment backups without the original keys (seed %i)', async (seed) => {
    const original = seller(String(seed));
    const announcements = events(original.keys, String(seed));
    const meta = original.meta;
    const masterMarkers = Object.values(original.secrets).map((bytes) => Buffer.from(bytes).toString('hex'));
    const legacyText = await legacy.encryptKeystore(original.secrets, meta, PASS, { N });
    original.wipe();

    // Start from only an encrypted seller file and public announcements, then export recovery files.
    const restored = await createKeystoreApi().decryptKeystore(legacyText, PASS);
    const keys = { spendingSecret: secretScalarFromBytes(restored.spendingKey), viewingSecret: secretScalarFromBytes(restored.viewingKey) };
    const payments = announcements.map((event) => verified(keys, event));
    const expected = new Map(payments.map((payment) => [payment.record.stealthAddress, reveal(payment.secret)]));
    const selected = payments.slice(0, 5);
    let archiveText: string;
    let masterText: string;
    try {
      expect(publicOf(restored.signingKey)).toBe(meta.signer);
      const before = { spend: reveal(keys.spendingSecret), view: reveal(keys.viewingSecret) };
      [archiveText, masterText] = await Promise.all([
        api.encryptPaymentKeys(permute([...selected, selected[0] as VerifiedStealthPayment], `archive-order:${seed}`), { scope: 'selected', passphrase: PASS, N }),
        api.encryptMasterBackup(keys, { passphrase: PASS, exportedAt: EXPORTED_AT, N }),
      ]);
      expect({ spend: reveal(keys.spendingSecret), view: reveal(keys.viewingSecret) }).toEqual(before);
    } finally {
      zeroize(restored.spendingKey, restored.viewingKey, restored.signingKey, keys.spendingSecret, keys.viewingSecret, ...payments.map((payment) => payment.secret));
    }

    // A second fresh API instance restores all selected keys atomically and recovers the omitted
    // historic payments from the master pair. No original live key object survives above.
    const fresh = createStealthExportApi();
    const archive = await fresh.decryptPaymentKeys(archiveText, PASS, { expectedChainId: CHAIN });
    const master = await fresh.decryptMasterBackup(masterText, PASS);
    try {
      expect(archive.header.count).toBe(5);
      expect(master.header.metaAddress).toBe(meta.metaAddress);
      expect(Object.keys(master).sort()).toEqual(['header', 'spendingSecret', 'viewingSecret']);
      for (const event of announcements) {
        const key = deriveStealthSecret(event, master, { ignoreViewTag: true });
        try { expect(reveal(key)).toBe(expected.get(event.stealthAddress)); } finally { zeroize(key); }
      }
      for (const payment of archive.payments) expect(reveal(payment.secret)).toBe(expected.get(payment.record.stealthAddress));
      for (const event of announcements.slice(5)) expect(archive.payments.some((payment) => payment.record.stealthAddress === event.stealthAddress)).toBe(false);
    } finally { zeroize(master.spendingSecret, master.viewingSecret, ...archive.payments.map((payment) => payment.secret)); }

    const scan = scanFlags(announcements);
    for (const text of [legacyText, masterText]) {
      const { result, output } = recovered(text, ['--expected-meta-address', meta.metaAddress, ...scan, '--reveal-private-keys']);
      expect(result.metaAddress).toBe(meta.metaAddress);
      expect(result.announcements).toHaveLength(8);
      for (const [i, found] of (result.announcements ?? []).entries()) {
        expect(found.owned).toBe(true);
        expect(found.privateKey).toBe(expected.get(found.stealthAddress));
        expect(found.announcedViewTag === found.derivedViewTag).toBe(i % 2 === 0);
      }
      for (const marker of masterMarkers) expect(output).not.toContain(marker);
    }
    const { result: fromArchive, output } = recovered(archiveText, ['--expected-chain', String(CHAIN), '--reveal-private-keys']);
    expect(fromArchive.count).toBe(5);
    expect(fromArchive.payments?.map((payment) => payment.stealthAddress).sort()).toEqual(selected.map((payment) => payment.record.stealthAddress).sort());
    for (const payment of fromArchive.payments ?? []) expect(payment.privateKey).toBe(expected.get(payment.stealthAddress));
    for (const marker of masterMarkers) expect(output).not.toContain(marker);

    // Context refusal is checked by the independent reader before any passphrase is needed.
    const other = seller(`wrong-identity:${seed}`);
    try {
      const wrongIdentity = offline(masterText, ['--expected-meta-address', other.meta.metaAddress], '');
      expect(wrongIdentity.status).toBe(1);
      expect(wrongIdentity.stderr).toContain('wrongMetaAddress');
      expect(wrongIdentity.stdout).toBe('');
      const wrongChain = offline(archiveText, ['--expected-chain', '1'], '');
      expect(wrongChain.status).toBe(1);
      expect(wrongChain.stderr).toContain('wrongChain');
      expect(wrongChain.stdout).toBe('');
    } finally { other.wipe(); }
  });

  describe('120 scheduled seller unlocks across four identities', () => {
    const sellers: ReturnType<typeof seller>[] = [];
    let jobs: { owner: number; text: string; password: string; good: boolean }[] = [];
    beforeAll(async () => {
      sellers.push(...Array.from({ length: 4 }, (_, i) => seller(`concurrent:${i}`)));
      const files = await Promise.all(sellers.map((profile) => legacy.encryptKeystore(profile.secrets, profile.meta, PASS, { N })));
      jobs = sellers.flatMap((profile, owner) => {
        const text = files[owner] as string;
        const file = JSON.parse(text) as KeystoreFile;
        const other = sellers[(owner + 1) % sellers.length] as ReturnType<typeof seller>;
        const body = Object.fromEntries(Object.entries(profile.secrets).map(([name, bytes]) => [name, Buffer.from(bytes).toString('hex')]));
        return [
          { owner, text, password: PASS, good: true },
          { owner, text, password: `${PASS}-wrong`, good: false },
          { owner, text: JSON.stringify({ ...file, meta: other.meta }), password: PASS, good: false },
          { owner, text: sealSeller(file, { ...body, spendingKey: Buffer.from(other.secrets.spendingKey).toString('hex') }), password: PASS, good: false },
          { owner, text: sealSeller(file, { ...body, signingKey: body['viewingKey'] as string }), password: PASS, good: false },
        ];
      });
    }, 60_000);
    afterAll(() => { for (const profile of sellers) profile.wipe(); });

    it.each([0, 1, 2, 3, 4, 5])('isolates 20 unlocks with wrong passwords, header swaps and authentic key-role confusion (schedule %i)', async (schedule) => {
      expect(jobs).toHaveLength(20);
      const order = permute(jobs, `unlock-order:20261205:${schedule}`);
      // Explicit four-operation memory/concurrency bound. Separately bounded schedules retain the
      // full 120-operation workload under coverage without one large test exceeding its deadline.
      for (let offset = 0; offset < order.length; offset += 4) {
        const group = order.slice(offset, offset + 4);
        const results = await Promise.allSettled(group.map((job) => createKeystoreApi().decryptKeystore(job.text, job.password)));
        for (const [i, result] of results.entries()) {
          const job = group[i] as (typeof group)[number];
          const profile = sellers[job.owner] as ReturnType<typeof seller>;
          expect(result.status).toBe(job.good ? 'fulfilled' : 'rejected');
          if (result.status === 'fulfilled') {
            try {
              for (const role of ['spendingKey', 'viewingKey', 'signingKey'] as const) expect(result.value[role]).toEqual(profile.secrets[role]);
            } finally { zeroize(result.value.spendingKey, result.value.viewingKey, result.value.signingKey); }
          } else {
            expect(result.reason).toBeInstanceOf(PortableVaultError);
            const error = result.reason as PortableVaultError;
            expect(error.message).not.toContain(PASS);
            for (const owner of sellers) for (const bytes of Object.values(owner.secrets)) expect(error.message).not.toContain(Buffer.from(bytes).toString('hex'));
          }
        }
      }
    });
  });

  describe('authentic archive bodies bound to three independent recipients', () => {
    const sellers: ReturnType<typeof seller>[] = [];
    const allPayments: VerifiedStealthPayment[][] = [];
    let files: string[] = [];
    beforeAll(async () => {
      sellers.push(...Array.from({ length: 3 }, (_, i) => seller(`archive-boundary:${i}`)));
      for (const [i, profile] of sellers.entries()) allPayments.push(events(profile.keys, `archive-boundary:${i}`, 5).map((event) => verified(profile.keys, event)));
      files = await Promise.all(allPayments.map((payments) => api.encryptPaymentKeys(payments, { scope: 'all-discovered', passphrase: PASS, N })));
    }, 60_000);
    afterAll(() => {
      for (const payments of allPayments) zeroize(...payments.map((payment) => payment.secret));
      for (const profile of sellers) profile.wipe();
    });

    it.each([0, 1, 2])('refuses all seven transplanted or reordered private-key bodies atomically (recipient %i)', async (owner) => {
      expect(files).toHaveLength(3);
      const text = files[owner] as string;
      const header = api.inspectPaymentKeys(text);
      const byAddress = new Map((allPayments[owner] as VerifiedStealthPayment[]).map((payment) => [payment.record.stealthAddress, reveal(payment.secret)]));
      const own = header.payments.map((record) => byAddress.get(record.stealthAddress) as string);
      const foreign = reveal((allPayments[(owner + 1) % sellers.length] as VerifiedStealthPayment[])[0]!.secret);
      const corruptions = own.map((_, at) => own.map((key, i) => i === at ? foreign : key));
      corruptions.push([...own.slice(1), own[0] as string], [...own].reverse());
      expect(corruptions).toHaveLength(7);
      for (const privateKeys of permute(corruptions, `archive-corruption:${owner}`)) {
        const forged = sealArchive(header, privateKeys);
        await expect(createStealthExportApi().decryptPaymentKeys(forged, PASS, { expectedChainId: CHAIN })).rejects.toMatchObject({ code: 'error.stealthExport.keyDoesNotMatch' });
        const independent = offline(forged, ['--expected-chain', String(CHAIN), '--reveal-private-keys']);
        expect(independent.status).toBe(1);
        expect(independent.stderr).toContain('keyDoesNotMatch');
        expect(independent.stdout).toBe('');
      }
      const clean = await createStealthExportApi().decryptPaymentKeys(text, PASS, { expectedChainId: CHAIN });
      try {
        expect(clean.payments).toHaveLength(5);
        for (const payment of clean.payments) expect(reveal(payment.secret)).toBe(byAddress.get(payment.record.stealthAddress));
      } finally { zeroize(...clean.payments.map((payment) => payment.secret)); }
    });
  });
});
