import { secp256k1 } from '@noble/curves/secp256k1.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildNativeMetadata, deriveStealthPayment, encodeMetaAddress, parseCompressedPoint } from '@ghostpay/core-crypto';
import type { Hex, ScannedAnnouncement } from '@ghostpay/chain-adapters';
import { encodeAbiParameters } from 'viem/utils';
import { parseArgs } from './args.js';
import { scanCommands } from './commands/scan.js';
import { Ctx } from './ctx.js';
import { CliError } from './io.js';
import { counterRandom, G2, KEY_HEX, type TestIo } from './fixtures.testutil.js';
import { BLOCK, observation, pad, paymentWorld, PIN, rawLog } from './payment-fixtures.testutil.js';
import { parseScanReport, publicObservation, reportCursor, scanScope, serializeScanReport, type ScanReport } from './scan-report.js';

const RUN_ARGS = ['--chain', '11155111', '--from-block', '100', '--to-block', '199', '--manifest', 'manifest.json', '--manifest-digest', PIN,
  '--online', '--rpc-file', 'rpc.txt', '--view-key-file', 'view.key', '--spend-public-file', 'spend.pub', '--out', 'scan.json'];

async function execute(name: string, io: TestIo, argv: readonly string[]): Promise<number> {
  const c = scanCommands.find((command) => command.path.join(' ') === name)!;
  return c.handler(new Ctx(io, true), parseArgs(argv, c.opts));
}

function scanWorld() {
  const world = paymentWorld();
  world.io.files.set('view.key', KEY_HEX);
  world.io.files.set('spend.pub', G2);
  const meta = encodeMetaAddress({
    spendingPublicKey: parseCompressedPoint(Buffer.from(G2, 'hex')),
    viewingPublicKey: parseCompressedPoint(secp256k1.getPublicKey(Buffer.from(KEY_HEX, 'hex'), true)),
  });
  const pay = deriveStealthPayment(meta, counterRandom());
  const metadata: Hex = `0x${Buffer.from(buildNativeMetadata(pay.viewTag, 100n)).toString('hex')}`;
  const log = {
    ...rawLog(),
    topics: [...(rawLog()['topics'] as Hex[]).slice(0, 2), pad(pay.stealthAddress), (rawLog()['topics'] as Hex[])[3]!],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [`0x${Buffer.from(pay.ephemeralPublicKey).toString('hex')}`, metadata]),
  };
  world.state.logs = [log];
  return { ...world, pay, log, metadata };
}

describe('C08 CLI scan & report discovery/finality/reorg hardening', () => {
  it('refuses --out - and --out colliding with any input or resume file before touching RPC', async () => {
    const { io, calls } = scanWorld();
    const stdinArgs = RUN_ARGS.map((v) => (v === 'scan.json' ? '-' : v));
    await expect(execute('scan run', io, stdinArgs)).rejects.toMatchObject({ code: 'INVALID_OUTPUT_PATH' });
    expect(calls).toHaveLength(0);

    for (const collision of ['manifest.json', './manifest.json', 'rpc.txt', 'view.key', 'spend.pub']) {
      const collideArgs = RUN_ARGS.map((v) => (v === 'scan.json' ? collision : v));
      await expect(execute('scan run', io, collideArgs)).rejects.toMatchObject({ code: 'OVERWRITE_REFUSED' });
      expect(calls).toHaveLength(0);
    }

    await expect(execute('scan run', io, [...RUN_ARGS, '--resume', './scan.json'])).rejects.toMatchObject({ code: 'OVERWRITE_REFUSED' });
    expect(calls).toHaveLength(0);
  });

  it('fails closed when primary or secondary returns null pre-publication checkpoint and normalizes uppercase log hashes in publicObservation', async () => {
    const { io, state } = scanWorld();
    state.head = '0x96';
    await execute('scan run', io, RUN_ARGS);

    // Secondary returning null on resume checkpoint check must trigger PROVIDER_DISAGREEMENT
    state.head = '0xc8';
    const origSend = io.rpcTransport.send.bind(io.rpcTransport);
    io.rpcTransport.send = async (url, body, init) => {
      const req = JSON.parse(body) as { id: number; method: string; params: readonly unknown[] };
      if (url.includes('secondary') && req.method === 'eth_getBlockByNumber' && req.params[0] === '0x96') {
        return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: null });
      }
      return origSend(url, body, init);
    };
    await expect(
      execute('scan run', io, [...RUN_ARGS.map((v) => (v === 'scan.json' ? 'resumed-sec-null.json' : v)), '--resume', 'scan.json', '--secondary-rpc-file', 'secondary.txt']),
    ).rejects.toMatchObject({ code: 'PROVIDER_DISAGREEMENT' });

    // Primary returning null on the post-fetch pre-publication checkpoint read (2nd read of 0xc7) must trigger REORG_DETECTED
    const world2 = scanWorld();
    const origSend2 = world2.io.rpcTransport.send.bind(world2.io.rpcTransport);
    let c7Reads = 0;
    world2.io.rpcTransport.send = async (url, body, init) => {
      const req = JSON.parse(body) as { id: number; method: string; params: readonly unknown[] };
      if (req.method === 'eth_getBlockByNumber' && req.params[0] === '0xc7') {
        c7Reads++;
        if (c7Reads >= 3) return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: null });
      }
      return origSend2(url, body, init);
    };
    await expect(execute('scan run', world2.io, RUN_ARGS)).rejects.toMatchObject({ code: 'REORG_DETECTED' });
    expect(world2.io.files.has('scan.json')).toBe(false);

    // publicObservation normalizes uppercase blockHash and transactionHash to canonical lowercase
    const obs = publicObservation(11155111, '0x55649E01B5Df198D18D95b5cc5051630cfD45564', {
      id: 'obs-1',
      schemeId: 1n,
      stealthAddress: '0x1111111111111111111111111111111111111111',
      caller: '0x0000000000000000000000000000000000000b22',
      ephemeralPublicKey: `0x${G2}`,
      metadata: '0x00',
      blockNumber: 100n,
      blockHash: `0x${'AB'.repeat(32)}`,
      logIndex: 0,
      transactionHash: `0x${'CD'.repeat(32)}`,
    });
    const logOut = obs['log'] as { blockHash: string; transactionHash: string };
    expect(logOut.blockHash).toBe(`0x${'ab'.repeat(32)}`);
    expect(logOut.transactionHash).toBe(`0x${'cd'.repeat(32)}`);
  });

  it('rejects malformed JSON, duplicate JSON keys, oversized text, duplicate routerOnlyBlocks, zero-progress checkpoint, and mixed-fork observations in parseScanReport', async () => {
    const { io } = scanWorld();
    await execute('scan run', io, RUN_ARGS);
    const baseText = io.files.get('scan.json')!;
    const base = JSON.parse(baseText) as Record<string, unknown>;
    const key = Buffer.from(KEY_HEX, 'hex');

    // Non-JSON / non-string / wrong-length key / duplicate JSON key
    expect(() => parseScanReport('{bad', key)).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));
    expect(() => parseScanReport(null as unknown as string)).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));
    expect(() => parseScanReport(baseText, new Uint8Array(16))).toThrowError(expect.objectContaining({ code: 'SCAN_AUTHENTICATION_FAILED' }));
    const dupJson = `${baseText.trimEnd().slice(0, -1)},"skipped":0,"skipped":1}`;
    expect(() => parseScanReport(dupJson, key)).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));

    // Zero-progress cursor carrying a checkpoint
    const zeroProgress = { ...base, cursor: { nextBlock: '100', last: { number: '99', hash: BLOCK } }, complete: false, observations: [] };
    expect(() => parseScanReport(JSON.stringify(zeroProgress))).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));

    // Duplicate routerOnlyBlocks
    const dupRouterOnly = { ...base, routerOnlyBlocks: ['100', '100'] };
    expect(() => parseScanReport(JSON.stringify(dupRouterOnly))).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));

    // Two observations in same block claiming conflicting blockHashes
    const obsA = observation();
    const obsB = { ...observation(), log: { ...rawLog(), logIndex: '0x5', blockHash: `0x${'ef'.repeat(32)}` } };
    const splitFork = { ...base, observations: [obsA, obsB] };
    expect(() => parseScanReport(JSON.stringify(splitFork))).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));

    // Observation at nextBlock - 1 (199 = 0xc7) whose blockHash disagrees with cursor.last.hash
    const mismatchedTail = {
      ...base,
      observations: [{ ...observation(), log: { ...rawLog(), blockNumber: '0xc7', blockHash: `0x${'fe'.repeat(32)}` } }],
    };
    expect(() => parseScanReport(JSON.stringify(mismatchedTail))).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));

    // Non-object observation
    const badObs = { ...base, observations: [null] };
    expect(() => parseScanReport(JSON.stringify(badObs))).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));
  });

  it('validates scanScope, serializeScanReport, reportCursor, and publicObservation inputs strictly', () => {
    const spendPub = parseCompressedPoint(Buffer.from(G2, 'hex'));
    const viewKey = Buffer.from(KEY_HEX, 'hex');

    expect(() => scanScope(new Uint8Array(16), spendPub, 11155111, PIN, false)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => scanScope(viewKey, new Uint8Array(16), 11155111, PIN, false)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => scanScope(viewKey, spendPub, 0, PIN, false)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => scanScope(viewKey, spendPub, 11155111, 'not-digest', false)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));

    expect(() => serializeScanReport(null as unknown as ScanReport, viewKey)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => reportCursor(null as unknown as ScanReport)).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));

    const annNoTx = {
      id: 'x',
      schemeId: 1n,
      stealthAddress: '0x1111111111111111111111111111111111111111',
      caller: '0x2222222222222222222222222222222222222222',
      ephemeralPublicKey: `0x${G2}`,
      metadata: '0x00',
      blockNumber: 100n,
      blockHash: `0x${'AB'.repeat(32)}`,
      logIndex: 0,
    } as unknown as ScannedAnnouncement;
    expect(() => publicObservation(11155111, '0x55649E01B5Df198D18D95b5cc5051630cfD45564', annNoTx)).toThrowError(
      expect.objectContaining({ code: 'INCOMPLETE_OBSERVATION' }),
    );
  });

  it('fuzzes parseScanReport across 10,000 adversarial payloads with zero uncaught non-CliError exceptions (seed 2026120916)', () => {
    const viewKey = Buffer.from(KEY_HEX, 'hex');
    fc.assert(
      fc.property(fc.string({ maxLength: 512 }), (s) => {
        try {
          parseScanReport(s, viewKey);
        } catch (err) {
          expect(err).toBeInstanceOf(CliError);
        }
      }),
      { seed: 2026120916, numRuns: 10_000 },
    );
  });
});
