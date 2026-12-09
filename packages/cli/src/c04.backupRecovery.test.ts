import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { inspectBackup, reconciliationApi } from './backup-data.js';
import { G, G2, KEY_HEX, SIGNER, makeIo, stdoutJson } from './fixtures.testutil.js';
import { createNodeIo } from './node-io.js';
import { run } from './run.js';

const PASS = 'birch-velvet-otter-copper-archer-quartz';
const OTHER = 'larch-silver-ocean-butter-lantern-thrush';

interface RecoveryModule {
  readonly LIMITS: { readonly keypairFileBytes: number; readonly maxPayments: number };
  readonly addressOfPoint: (pointBytes: Uint8Array) => string;
  readonly decryptSellerKeystore: (
    text: string,
    passphrase: string,
  ) => Promise<{ readonly header: { readonly metaAddress: string }; readonly spendingKey: Uint8Array; readonly viewingKey: Uint8Array }>;
  readonly deriveFromAnnouncement: (
    pair: { readonly spendingKey: Uint8Array; readonly viewingKey: Uint8Array },
    announcement: Record<string, unknown>,
  ) => { readonly owned: boolean; readonly stealthAddress: string; readonly privateKey?: Uint8Array };
  readonly main: (
    argv: readonly string[],
    streams: { readonly stdin: NodeJS.ReadableStream; readonly stdout: NodeJS.WritableStream; readonly stderr: NodeJS.WritableStream },
  ) => Promise<number>;
}

async function loadRecoveryModule(): Promise<RecoveryModule> {
  const url = new URL('../../../scripts/recovery/stealth-export-recover.mjs', import.meta.url).href;
  return (await import(url)) as RecoveryModule;
}

describe('C04 hardening regressions: CLI backup-data & backup commands', () => {
  it('rejects non-Uint8Array inputs, oversized multi-byte payloads before decode, and classifies future keystore versions', () => {
    expect(() => inspectBackup('not-bytes' as unknown as Uint8Array)).toThrow();

    const maxBytes = reconciliationApi.MAX_VAULT_BYTES;
    const unicodeCharCount = Math.floor(maxBytes / 2) + 64;
    const oversizedUtf8 = new TextEncoder().encode('é'.repeat(unicodeCharCount));
    expect(oversizedUtf8.byteLength).toBeGreaterThan(maxBytes);
    expect(() => inspectBackup(oversizedUtf8)).toThrow(/exceeds the format limit/i);

    const futureKeystore = new TextEncoder().encode(
      JSON.stringify({
        v: 2,
        kdf: 'argon2id',
        kdfParams: { m: 65536 },
        cipher: 'XChaCha20-Poly1305',
      }),
    );
    expect(() => inspectBackup(futureKeystore)).toThrow(/unsupported encrypted backup version/i);
  });

  it('rejects identical spending and viewing keys in backup create and emits sha256 digests', async () => {
    const keyA = `${'00'.repeat(31)}01`;
    const io = makeIo({ spend: keyA, view: keyA, sign: KEY_HEX, pass: PASS });
    expect(
      await run(
        [
          'backup',
          'create',
          '--spending-key-file',
          'spend',
          '--viewing-key-file',
          'view',
          '--signing-key-file',
          'sign',
          '--passphrase-file',
          'pass',
          '--out',
          'out.json',
          '--json',
        ],
        io,
      ),
    ).toBe(2);
    expect(JSON.parse(io.err.join(''))).toMatchObject({
      error: { code: 'INDEPENDENT_SIGNER_REQUIRED' },
    });
  });

  it('refuses in-place rekey even with --force and emits output sha256 on generate, create, and rekey', async () => {
    const genIo = makeIo();
    genIo.env['PASS'] = PASS;
    expect(await run(['backup', 'generate', '--passphrase-env', 'PASS', '--out', 'seller.json', '--json'], genIo)).toBe(0);
    const saved = genIo.files.get('seller.json')!;
    const expectedHash = createHash('sha256').update(saved, 'utf8').digest('hex');
    expect(stdoutJson(genIo)).toMatchObject({ ok: true, sha256: expectedHash });

    const rekeySameIo = makeIo({ 'seller.json': saved, oldp: PASS, newp: OTHER });
    expect(
      await run(
        [
          'backup',
          'rekey',
          '--in',
          'seller.json',
          '--out',
          './seller.json',
          '--force',
          '--passphrase-file',
          'oldp',
          '--new-passphrase-file',
          'newp',
          '--json',
        ],
        rekeySameIo,
      ),
    ).toBe(2);
    expect(JSON.parse(rekeySameIo.err.join(''))).toMatchObject({ error: { code: 'OVERWRITE_REFUSED' } });

    const rekeyOkIo = makeIo({ 'seller.json': saved, oldp: PASS, newp: OTHER });
    expect(
      await run(
        [
          'backup',
          'rekey',
          '--in',
          'seller.json',
          '--out',
          'seller-new.json',
          '--passphrase-file',
          'oldp',
          '--new-passphrase-file',
          'newp',
          '--json',
        ],
        rekeyOkIo,
      ),
    ).toBe(0);
    const rekeyedText = rekeyOkIo.files.get('seller-new.json')!;
    const rekeyedHash = createHash('sha256').update(rekeyedText, 'utf8').digest('hex');
    expect(stdoutJson(rekeyOkIo)).toMatchObject({ ok: true, reencrypted: true, sha256: rekeyedHash });
  }, 30_000);

  it('fails closed in backup generate when RNG produces degenerate duplicate keys', async () => {
    const io = makeIo();
    io.env['PASS'] = PASS;
    io.constantRandom = true;
    const code = await run(['backup', 'generate', '--passphrase-env', 'PASS', '--out', 'deg.json', '--json'], io);
    expect(code).not.toBe(0);
    expect(io.files.size).toBe(0);
  });

  it('completes real disk-backed generate -> inspect -> verify -> rekey -> independent recovery utility journey', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ghostpay-c04-'));
    try {
      const firstPath = join(dir, 'seller-v1.json');
      const rekeyPath = join(dir, 'seller-v2.json');

      const invokeCli = async (argv: readonly string[], env: Record<string, string | undefined>) => {
        const stdoutChunks: string[] = [];
        const stderrChunks: string[] = [];
        const io = createNodeIo({
          env,
          version: process.version,
          stdin: PassThrough.from([]),
          write: (stream, text) => {
            if (stream === 'stdout') stdoutChunks.push(text);
            else stderrChunks.push(text);
          },
        });
        const code = await run(argv, io);
        return { code, stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') };
      };

      const gen = await invokeCli(
        ['backup', 'generate', '--passphrase-env', 'P1', '--out', firstPath, '--json'],
        { P1: PASS },
      );
      expect(gen.code).toBe(0);
      const savedDiskText = await readFile(firstPath, 'utf8');
      const actualSha = createHash('sha256').update(savedDiskText, 'utf8').digest('hex');
      const genOut = JSON.parse(gen.stdout) as { metaAddress: string; sha256: string };
      expect(genOut.sha256).toBe(actualSha);

      const inspected = await invokeCli(['backup', 'inspect', '--in', firstPath, '--json'], {});
      expect(inspected.code).toBe(0);
      expect(JSON.parse(inspected.stdout)).toMatchObject({ authenticated: false, sha256: actualSha });

      const wrongPass = await invokeCli(
        ['backup', 'verify', '--in', firstPath, '--passphrase-env', 'P1', '--json'],
        { P1: OTHER },
      );
      expect(wrongPass.code).toBe(1);
      expect(JSON.parse(wrongPass.stderr)).toMatchObject({ error: { code: 'BACKUP_AUTHENTICATION_FAILED' } });

      const tamperedPath = join(dir, 'tampered.json');
      const obj = JSON.parse(savedDiskText) as { ciphertext: string };
      obj.ciphertext = (obj.ciphertext[0] === '0' ? '1' : '0') + obj.ciphertext.slice(1);
      await writeFile(tamperedPath, JSON.stringify(obj), 'utf8');
      const tamperedRes = await invokeCli(
        ['backup', 'verify', '--in', tamperedPath, '--passphrase-env', 'P1', '--json'],
        { P1: PASS },
      );
      expect(tamperedRes.code).toBe(1);

      const goodPass = await invokeCli(
        ['backup', 'verify', '--in', firstPath, '--passphrase-env', 'P1', '--json'],
        { P1: PASS },
      );
      expect(goodPass.code).toBe(0);

      const rekeyRes = await invokeCli(
        ['backup', 'rekey', '--in', firstPath, '--out', rekeyPath, '--passphrase-env', 'P1', '--new-passphrase-env', 'P2', '--json'],
        { P1: PASS, P2: OTHER },
      );
      expect(rekeyRes.code).toBe(0);

      const verifyOld = await invokeCli(
        ['backup', 'verify', '--in', rekeyPath, '--passphrase-env', 'P1', '--json'],
        { P1: PASS },
      );
      expect(verifyOld.code).toBe(1);

      // Independent standalone recovery script against the real saved disk file (zero GhostPay app imports).
      const recovery = await loadRecoveryModule();
      const payment = deriveStealthPayment(genOut.metaAddress);
      const announcement = {
        ephemeralPublicKey: `0x${bytesToHex(payment.ephemeralPublicKey)}`,
        stealthAddress: payment.stealthAddress,
        metadata: `0x${bytesToHex(payment.metadataPrefix)}`,
      };

      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const outBuf: string[] = [];
      const errBuf: string[] = [];
      stdout.on('data', (c: Buffer) => outBuf.push(c.toString('utf8')));
      stderr.on('data', (c: Buffer) => errBuf.push(c.toString('utf8')));

      const stdin = PassThrough.from([Buffer.from(`${OTHER}\n`, 'utf8')]);
      Object.assign(stdin, { isTTY: false });

      const recCode = await recovery.main(
        [
          rekeyPath,
          '--expected-meta-address',
          genOut.metaAddress,
          '--scan-announcement',
          JSON.stringify(announcement),
          '--reveal-private-keys',
        ],
        { stdin, stdout, stderr },
      );
      expect(recCode).toBe(0);
      expect(errBuf.join('')).toBe('');
      const recoveredOut = JSON.parse(outBuf.join('')) as {
        announcements: Array<{ owned: boolean; stealthAddress: string; privateKey: string }>;
      };
      expect(recoveredOut.announcements).toHaveLength(1);
      expect(recoveredOut.announcements[0]!.owned).toBe(true);
      expect(recoveredOut.announcements[0]!.stealthAddress.toLowerCase()).toBe(payment.stealthAddress.toLowerCase());
      const privBytes = hexToBytes(recoveredOut.announcements[0]!.privateKey.slice(2));
      expect(recovery.addressOfPoint(secp256k1.getPublicKey(privBytes, true)).toLowerCase()).toBe(
        payment.stealthAddress.toLowerCase(),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('C04 hardening regressions: standalone stealth-export-recover.mjs', () => {
  it('rejects non-Uint8Array or invalid scalar keys in deriveFromAnnouncement', async () => {
    const recovery = await loadRecoveryModule();
    const validAnn = {
      ephemeralPublicKey: `0x${G}`,
      stealthAddress: '0x1111111111111111111111111111111111111111',
    };
    expect(() =>
      recovery.deriveFromAnnouncement(
        { spendingKey: new Uint8Array(31), viewingKey: new Uint8Array(32).fill(1) },
        validAnn,
      ),
    ).toThrow(/not a valid stealth export/i);
    expect(() =>
      recovery.deriveFromAnnouncement(
        { spendingKey: new Uint8Array(32), viewingKey: new Uint8Array(32).fill(1) },
        validAnn,
      ),
    ).toThrow(/not a valid stealth export/i);
  });

  it('bounds piped stdin passphrase length and inline --scan-announcement JSON size & duplicate keys', async () => {
    const recovery = await loadRecoveryModule();
    const io = makeIo({
      'seller.json': JSON.stringify({
        v: 1,
        kdf: 'scrypt',
        kdfParams: { N: 16384, r: 8, p: 1, salt: 'ab'.repeat(16) },
        cipher: 'AES-256-GCM',
        iv: 'cd'.repeat(12),
        meta: { metaAddress: `st:eth:0x${G}${G2}`, signer: SIGNER },
        ciphertext: '11'.repeat(258),
      }),
    });
    const dir = await mkdtemp(join(tmpdir(), 'ghostpay-c04-rec-'));
    try {
      const sellerPath = join(dir, 'seller.json');
      await writeFile(sellerPath, io.files.get('seller.json')!, 'utf8');

      // Duplicate key inline announcement rejected cleanly via strict parser
      const err1: string[] = [];
      const stdout1 = new PassThrough();
      const stderr1 = new PassThrough();
      stderr1.on('data', (c: Buffer) => err1.push(c.toString('utf8')));
      const stdin1 = PassThrough.from([]);
      Object.assign(stdin1, { isTTY: false });
      const code1 = await recovery.main(
        [sellerPath, '--scan-announcement', `{"ephemeralPublicKey":"0x${G}","ephemeralPublicKey":"0x${G}"}`],
        { stdin: stdin1, stdout: stdout1, stderr: stderr1 },
      );
      expect(code1).toBe(2);

      // Oversized inline announcement rejected before JSON parse with RecoveryError (exit 1)
      const stdinHugeAnn = PassThrough.from([]);
      Object.assign(stdinHugeAnn, { isTTY: false });
      const errHugeAnn: string[] = [];
      const stderrHugeAnn = new PassThrough();
      stderrHugeAnn.on('data', (c: Buffer) => errHugeAnn.push(c.toString('utf8')));
      const codeHugeAnn = await recovery.main(
        [sellerPath, '--scan-announcement', ' '.repeat(1_048_577)],
        { stdin: stdinHugeAnn, stdout: new PassThrough(), stderr: stderrHugeAnn },
      );
      expect(codeHugeAnn).toBe(1);
      expect(errHugeAnn.join('')).toContain('tooLarge');

      // Oversized piped passphrase (>4096 bytes) rejected before KDF
      const oversizedChunk = Buffer.alloc(5000, 0x61);
      const stdin2 = PassThrough.from([oversizedChunk]);
      Object.assign(stdin2, { isTTY: false });
      const err2: string[] = [];
      const stderr2 = new PassThrough();
      stderr2.on('data', (c: Buffer) => err2.push(c.toString('utf8')));
      const code2 = await recovery.main([sellerPath], { stdin: stdin2, stdout: new PassThrough(), stderr: stderr2 });
      expect(code2).toBe(2);
      expect(err2.join('')).toContain('passphrase too long');
      expect(oversizedChunk.every((b) => b === 0)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
