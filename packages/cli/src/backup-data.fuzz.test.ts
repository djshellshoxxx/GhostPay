// Seeded hostile-input fuzzing of the CLI backup loader (`inspectBackup` behind `withBackupErrors`, as `readBackup`
// calls it). Oracle: every input yields a recognised BackupInput or a CliError; never a raw library error, never
// prototype pollution, never more than ~250 ms per input.
import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createBackup, backupToText, defaultCryptoDeps } from '@ghostpay/ux-vault';
import { createTagArchiveApi } from '@ghostpay/ux-vault/portable';
import { CliError } from './io.js';
import { inspectBackup, withBackupErrors, type BackupInput } from './backup-data.js';
import { G, G2, SIGNER } from './fixtures.testutil.js';

const SEED = 0x6b1d_2026;
const PASS = 'birch-velvet-otter-copper-archer-quartz';
const FORMATS = new Set<BackupInput['format']>(['seller-keystore', 'reconciliation', 'tag-archive', 'address-book']);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

// A structurally valid seller-key envelope (inspection never decrypts), as in backup-command.test.ts.
const KEYSTORE = {
  v: 1, kdf: 'scrypt', kdfParams: { N: 16384, r: 8, p: 1, salt: 'ab'.repeat(16) },
  cipher: 'AES-256-GCM', iv: 'cd'.repeat(12),
  meta: { metaAddress: `st:eth:0x${G}${G2}`, signer: SIGNER }, ciphertext: '11'.repeat(200),
};
let seeds: Uint8Array[] = [];

beforeAll(async () => {
  const deps = { ...defaultCryptoDeps(), kdf: { iterations: 210_000, minIterations: 210_000 } };
  const book = await createBackup(deps, { contacts: [] }, 'e'.repeat(32), PASS, 1);
  const archive = await createTagArchiveApi().encodeArchive({ createdAt: 1, keyVersion: 1, records: [], history: {} }, PASS, { N: 16384 });
  seeds = [enc(JSON.stringify(KEYSTORE)), enc(backupToText(book)), book, archive];
  for (const s of seeds) expect(FORMATS.has((await withBackupErrors(() => Promise.resolve().then(() => inspectBackup(s)))).format)).toBe(true);
}, 30_000);

/** Runs the loader exactly as `readBackup` does and checks the oracle. */
async function check(bytes: Uint8Array): Promise<void> {
  const started = performance.now();
  try {
    const out = await withBackupErrors(() => Promise.resolve().then(() => inspectBackup(bytes)));
    expect(FORMATS.has(out.format)).toBe(true);
  } catch (e) {
    expect(e, `${(e as Error).constructor.name}: ${(e as Error).message}`).toBeInstanceOf(CliError);
  }
  expect(performance.now() - started).toBeLessThan(250);
  expect(Object.prototype).not.toHaveProperty('polluted');
}

// Grammar-aware JSON mutations of the keystore envelope.
const HOSTILE_VALUES = [null, true, -0, 1e308, -1, 2 ** 53, '', '\u202egnp.exe', 'А', '0x', [], {}, { __proto__: { polluted: 1 } }, 'x'.repeat(70_000)];
const jsonMutation = fc.oneof(
  fc.record({ path: fc.constantFrom('v', 'kdf', 'kdfParams', 'cipher', 'iv', 'meta', 'ciphertext', 'kdfParams.N', 'kdfParams.salt', 'meta.signer'), value: fc.constantFrom(...HOSTILE_VALUES) })
    .map(({ path, value }) => {
      const o = structuredClone(KEYSTORE) as Record<string, unknown>;
      const [a, b] = path.split('.') as [string, string | undefined];
      if (b === undefined) o[a] = value; else (o[a] as Record<string, unknown>)[b] = value;
      return JSON.stringify(o);
    }),
  fc.constantFrom(
    '{"__proto__":{"polluted":1},"v":1}', '{"constructor":{"prototype":{"polluted":1}}}', '{"v":1,"v":2}',
    `${'['.repeat(5000)}${']'.repeat(5000)}`, '{"v":NaN}', '{"v":Infinity}', '{"v":-0}', '{"v":1e400}', '"\\ud800"',
    `{"kdf":"scrypt","v":${'9'.repeat(400)}}`, '{"format":"ghostpay-reconciliation","version":2}', 'GPVB1.', 'GPVB1.====', 'GPVB9.AAAA', 'GPA2',
  ),
);

describe('CLI backup loader under hostile input (seeded)', () => {
  it('maps a non-JSON or malformed-JSON backup file to a CliError (regression: JsonParseError escaped)', async () => {
    for (const text of ['not json at all', '[1,2', '{"a":1,"a":2}', '1e400', '{"__proto__":{"x":1}}']) {
      const error = await withBackupErrors(() => Promise.resolve().then(() => inspectBackup(enc(text)))).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe('BACKUP_INVALID');
    }
  });

  it('JSON-structure mutations', async () => {
    await fc.assert(fc.asyncProperty(jsonMutation, async (text) => { await check(enc(text)); }), { seed: SEED, numRuns: 300 });
  });

  it('byte-level truncation, bit flips and splices of every valid format', async () => {
    const op = fc.record({ seed: fc.nat(3), cut: fc.nat(), flips: fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { maxLength: 4 }), splice: fc.uint8Array({ maxLength: 16 }) });
    await fc.assert(fc.asyncProperty(op, async ({ seed, cut, flips, splice }) => {
      const base = seeds[seed]!;
      const b = Uint8Array.from(base.subarray(0, base.length === 0 ? 0 : cut % (base.length + 1)));
      for (const [i, v] of flips) if (b.length > 0) b[i % b.length] = v;
      const out = new Uint8Array(b.length + splice.length);
      out.set(b); out.set(splice, b.length);
      await check(out);
    }), { seed: SEED + 1, numRuns: 400 });
  });

  it('arbitrary bytes and unicode text', async () => {
    await fc.assert(fc.asyncProperty(fc.oneof(fc.uint8Array({ maxLength: 512 }), fc.string({ unit: 'binary', maxLength: 256 }).map(enc)), async (b) => { await check(b); }), { seed: SEED + 2, numRuns: 400 });
  });
});
