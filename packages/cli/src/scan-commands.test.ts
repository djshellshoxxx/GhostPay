import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { encodeAbiParameters } from 'viem/utils';
import { buildNativeMetadata, deriveStealthPayment, encodeMetaAddress, parseCompressedPoint } from '@ghostpay/core-crypto';
import { type Hex, type ScannedAnnouncement } from '@ghostpay/chain-adapters';
import { scanCommands } from './commands/scan.js';
import { parseArgs } from './args.js';
import { Ctx } from './ctx.js';
import { counterRandom, G, G2, KEY_HEX, makeIo, stdoutJson, type TestIo } from './fixtures.testutil.js';
import { BLOCK, observation, pad, paymentWorld, PIN, rawLog } from './payment-fixtures.testutil.js';
import fc from 'fast-check';
import { CliError, MAX_INPUT_CHARS } from './io.js';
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
  const meta = encodeMetaAddress({ spendingPublicKey: parseCompressedPoint(Buffer.from(G2, 'hex')),
    viewingPublicKey: parseCompressedPoint(secp256k1.getPublicKey(Buffer.from(KEY_HEX, 'hex'), true)) });
  const pay = deriveStealthPayment(meta, counterRandom());
  const metadata: Hex = `0x${Buffer.from(buildNativeMetadata(pay.viewTag, 100n)).toString('hex')}`;
  const log = { ...rawLog(), topics: [...(rawLog()['topics'] as Hex[]).slice(0, 2), pad(pay.stealthAddress), (rawLog()['topics'] as Hex[])[3]!],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [`0x${Buffer.from(pay.ephemeralPublicKey).toString('hex')}`, metadata]) };
  world.state.logs = [log];
  return { ...world, pay, log, metadata };
}

describe('bounded privacy scanning', () => {
  it('keeps an authenticated zero-progress cursor when the requested range is ahead of the current head', async () => {
    const { io, state } = scanWorld();
    state.head = '0x63';
    expect(await execute('scan run', io, RUN_ARGS)).toBe(0);
    const report = parseScanReport(io.files.get('scan.json')!, Buffer.from(KEY_HEX, 'hex'));
    expect(report).toMatchObject({ cursor: { nextBlock: '100' }, complete: false, observations: [] });
    expect(report.cursor.last).toBeUndefined();
    state.head = '0xc8';
    expect(await execute('scan run', io, [...RUN_ARGS.map((v) => v === 'scan.json' ? 'resumed.json' : v), '--resume', 'scan.json'])).toBe(0);
  });

  it.each([
    ['format', 'another-format'], ['version', 2], ['chainId', '11155111'], ['chainId', -1],
    ['manifestDigest', 'aa'], ['scopeDigest', 'bb'], ['deep', 'false'], ['complete', 1], ['createdAt', 0],
    ['skipped', -1], ['skipped', '1'], ['duplicates', -1], ['duplicates', 0.1], ['authentication', 'bad'],
    ['fromBlock', '01'], ['fromBlock', '200'], ['toBlock', '10100'], ['cursor', { nextBlock: '99' }],
    ['cursor', { nextBlock: '201' }], ['cursor', { nextBlock: '200' }],
    ['cursor', { nextBlock: '200', last: { number: '198', hash: BLOCK } }],
    ['cursor', { nextBlock: '200', last: { number: '199', hash: '0x00' } }],
    ['routerOnlyBlocks', ['99']], ['routerOnlyBlocks', ['200']], ['routerOnlyBlocks', null],
    ['routerOnlyBlocks', Array.from({ length: 257 }, () => '100')], ['observations', null],
    ['observations', Array.from({ length: 257 }, observation)], ['secretKey', KEY_HEX],
  ])('rejects malformed imported scan %s without querying a provider', async (field, value) => {
    const { io, calls } = scanWorld();
    await execute('scan run', io, RUN_ARGS);
    const report = JSON.parse(io.files.get('scan.json')!) as Record<string, unknown>;
    report[field] = value;
    io.files.set('bad.json', JSON.stringify(report));
    calls.length = 0; io.out.length = 0;
    await expect(execute('scan inspect', io, ['--in', 'bad.json'])).rejects.toMatchObject({ exitCode: field === 'format' || field === 'version' ? 5 : 1 });
    expect(calls).toHaveLength(0);
    expect(io.out).toHaveLength(0);
  });

  it.each(['duplicate', 'chain', 'range', 'completion'] as const)('rejects inconsistent %s facts in imported reports', async (which) => {
    const { io, calls } = scanWorld();
    await execute('scan run', io, RUN_ARGS);
    const report = JSON.parse(io.files.get('scan.json')!) as Record<string, unknown>;
    if (which === 'duplicate') report['observations'] = [observation(), observation()];
    if (which === 'chain') report['observations'] = [{ ...observation(), chainId: 84532 }];
    if (which === 'range') report['observations'] = [{ ...observation(), log: { ...rawLog(), blockNumber: '0x63' } }];
    if (which === 'completion') report['complete'] = false;
    io.files.set('bad.json', JSON.stringify(report));
    calls.length = 0;
    await expect(execute('scan inspect', io, ['--in', 'bad.json'])).rejects.toMatchObject({ code: 'INVALID_SCAN_REPORT' });
    expect(calls).toHaveLength(0);
  });

  it('rejects any modification to a valid authenticated report, including public observation content', async () => {
    const { io } = scanWorld();
    await execute('scan run', io, RUN_ARGS);
    const report = parseScanReport(io.files.get('scan.json')!, Buffer.from(KEY_HEX, 'hex'));
    const altered: ScanReport = { ...report, skipped: report.skipped + 1 };
    const encoded = serializeScanReport(altered, Buffer.from(`${'00'.repeat(31)}08`, 'hex'));
    io.files.set('wrong-key.json', encoded);
    await expect(execute('scan inspect', io, ['--in', 'wrong-key.json', '--view-key-file', 'view.key'])).rejects.toMatchObject({ code: 'SCAN_AUTHENTICATION_FAILED' });
  });
  it('previews the public range and strict budgets offline without viewing secrets', async () => {
    const io = makeIo();
    expect(await execute('scan plan', io, ['--chain', '11155111', '--from-block', '100', '--to-block', '199'])).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ ok: true, networkUsed: false, blocks: '100', maxLogRequests: 50, maxLogs: 128, paymentVerified: false });
  });

  it('performs a bounded public-range scan, keeps the view key local, and atomically saves a private resumable report', async () => {
    const { io, state, calls } = paymentWorld();
    state.logs = [];
    io.files.set('view.key', KEY_HEX);
    io.files.set('spend.pub', G2);
    expect(await execute('scan run', io, RUN_ARGS)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ ok: true, complete: true, matches: 0, paymentVerified: false });
    expect(io.out.join('')).not.toContain(KEY_HEX);
    expect(JSON.stringify(calls)).not.toContain(KEY_HEX);
    const report = JSON.parse(io.files.get('scan.json')!) as Record<string, unknown>;
    expect(report).toMatchObject({ format: 'ghostpay-cli-scan', version: 1, chainId: 11155111,
      cursor: { nextBlock: '200', last: { number: '199' } }, observations: [], complete: true });
    expect(io.files.get('scan.json')).not.toContain(KEY_HEX);
  });

  it('inspects saved report structure without treating its cursor MAC or observations as verified', async () => {
    const { io, state } = paymentWorld();
    state.logs = [];
    io.files.set('view.key', KEY_HEX);
    io.files.set('spend.pub', G2);
    await execute('scan run', io, RUN_ARGS);
    io.out.length = 0;
    expect(await execute('scan inspect', io, ['--in', 'scan.json'])).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ ok: true, authenticationVerified: false, paymentVerified: false, observations: 0 });
    expect(io.out.join('')).not.toContain('scopeDigest');
  });

  it('finds real ECDH matches, collapses replayed claims, and writes parseable public observations', async () => {
    const { io, state, log, pay, calls } = scanWorld();
    // A free replay: the same announcement posted again directly at the announcer by a caller that is not the router.
    const replayTopics = [...log.topics.slice(0, 3), `0x${'99'.repeat(20).padStart(64, '0')}`] as Hex[];
    state.logs = [log, { ...log, topics: replayTopics, logIndex: '0x5' }];
    expect(await execute('scan run', io, RUN_ARGS)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ matches: 1, duplicates: 1, paymentVerified: false });
    expect(io.out.join('')).not.toContain(pay.stealthAddress);
    const report = parseScanReport(io.files.get('scan.json')!, Buffer.from(KEY_HEX, 'hex'));
    expect(report.observations).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(pay.stealthAddress);
    io.out.length = 0;
    expect(await execute('scan inspect', io, ['--in', 'scan.json', '--view-key-file', 'view.key'])).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ authenticationVerified: true, observations: 1, paymentVerified: false });
  });

  it('keeps a second router announcement for the same address and ephemeral key as its own observation', async () => {
    // The router moves funds in the transaction that announces, so a second router log is a second transfer. Dropping
    // it as a replay let a cheap payment mined first hide the genuine one.
    const { io, state, log } = scanWorld();
    state.logs = [log, { ...log, logIndex: '0x5', transactionHash: `0x${'ab'.repeat(32)}` }];
    expect(await execute('scan run', io, RUN_ARGS)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ matches: 2, duplicates: 0, paymentVerified: false });
    expect(parseScanReport(io.files.get('scan.json')!, Buffer.from(KEY_HEX, 'hex')).observations).toHaveLength(2);
  });

  it('requires explicit deep mode to find router announcements with a wrong view tag', async () => {
    const { io, state, log, pay } = scanWorld();
    const wrong: Hex = `0x${Buffer.from(buildNativeMetadata((pay.viewTag[0]! + 1) & 255, 100n)).toString('hex')}`;
    state.logs = [{ ...log, data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [`0x${Buffer.from(pay.ephemeralPublicKey).toString('hex')}`, wrong]) }];
    expect(await execute('scan run', io, RUN_ARGS)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ matches: 0 });
    io.out.length = 0;
    expect(await execute('scan run', io, [...RUN_ARGS.map((v) => v === 'scan.json' ? 'deep.json' : v), '--deep'])).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ matches: 1 });
  });

  it('resumes a scoped authenticated cursor, rechecks its checkpoint and never overwrites earlier results', async () => {
    const { io, state, calls } = scanWorld();
    state.head = '0x96';
    expect(await execute('scan run', io, RUN_ARGS)).toBe(0);
    const original = io.files.get('scan.json')!;
    expect(stdoutJson(io)).toMatchObject({ complete: false, matches: 1 });
    state.head = '0xc8';
    calls.length = 0; io.out.length = 0;
    const args = [...RUN_ARGS.map((v) => v === 'scan.json' ? 'resumed.json' : v), '--resume', 'scan.json', '--secondary-rpc-file', 'secondary.txt'];
    expect(await execute('scan run', io, args)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ complete: true, matches: 0 });
    expect(io.files.get('scan.json')).toBe(original);
    const ranges = calls.filter((call) => call.method === 'eth_getLogs').map((call) => call.params[0] as { fromBlock: string });
    expect(ranges.every((value) => value.fromBlock === '0x97')).toBe(true);
    await expect(execute('scan run', io, [...RUN_ARGS.map((v) => v === 'scan.json' ? 'again.json' : v), '--resume', 'resumed.json'])).rejects.toMatchObject({ code: 'SCAN_COMPLETE' });
  });

  it('authenticates a resume cursor before any network request, including consistent cursor tampering', async () => {
    const { io, state, calls } = scanWorld();
    state.head = '0x96';
    await execute('scan run', io, RUN_ARGS);
    const tampered = JSON.parse(io.files.get('scan.json')!) as Record<string, unknown>;
    tampered['cursor'] = { nextBlock: '175', last: { number: '174', hash: BLOCK } };
    io.files.set('bad.json', JSON.stringify(tampered));
    calls.length = 0;
    await expect(execute('scan run', io, [...RUN_ARGS.map((v) => v === 'scan.json' ? 'new.json' : v), '--resume', 'bad.json'])).rejects.toMatchObject({ code: 'SCAN_AUTHENTICATION_FAILED' });
    expect(calls).toHaveLength(0);
    expect(io.files.has('new.json')).toBe(false);
  });

  it.each(['deep', 'spending-key', 'viewing-key', 'range'] as const)('rejects a cursor from a changed %s scope', async (change) => {
    const { io, state, calls } = scanWorld();
    state.head = '0x96';
    await execute('scan run', io, RUN_ARGS);
    calls.length = 0;
    const args = [...RUN_ARGS.map((v) => v === 'scan.json' ? 'new.json' : v), '--resume', 'scan.json'];
    if (change === 'deep') args.push('--deep');
    if (change === 'spending-key') io.files.set('spend.pub', G);
    if (change === 'viewing-key') io.files.set('view.key', `${'00'.repeat(31)}08`);
    if (change === 'range') args[args.indexOf('199')] = '198';
    await expect(execute('scan run', io, args)).rejects.toMatchObject({ code: change === 'viewing-key' ? 'SCAN_AUTHENTICATION_FAILED' : 'SCAN_SCOPE_MISMATCH' });
    expect(calls).toHaveLength(0);
  });

  it('stops on a reorganized prior checkpoint and preserves the original cursor', async () => {
    const { io, state } = scanWorld();
    state.head = '0x96';
    await execute('scan run', io, RUN_ARGS);
    const original = io.files.get('scan.json');
    state.head = '0xc8'; state.blockHash = `0x${'ee'.repeat(32)}`;
    await expect(execute('scan run', io, [...RUN_ARGS.map((v) => v === 'scan.json' ? 'new.json' : v), '--resume', 'scan.json'])).rejects.toMatchObject({ code: 'REORG_DETECTED' });
    expect(io.files.get('scan.json')).toBe(original);
    expect(io.files.has('new.json')).toBe(false);
  });

  it('does not publish when providers disagree or when a matched event omits its transaction hash', async () => {
    for (const which of ['provider', 'hash'] as const) {
      const { io, state, log } = scanWorld();
      if (which === 'provider') state.secondaryBlockHash = `0x${'ee'.repeat(32)}`;
      else { const broken = { ...log } as Record<string, unknown>; delete broken['transactionHash']; state.logs = [broken]; }
      const args = which === 'provider' ? [...RUN_ARGS, '--secondary-rpc-file', 'secondary.txt'] : RUN_ARGS;
      await expect(execute('scan run', io, args)).rejects.toMatchObject({ code: which === 'provider' ? 'PROVIDER_DISAGREEMENT' : 'INCOMPLETE_OBSERVATION' });
      expect(io.files.has('scan.json')).toBe(false);
    }
  });

  it.each([
    { where: 'at the start', dense: 100n },
    { where: 'in the middle', dense: 5_000n },
    { where: 'near the end', dense: 9_700n },
  ])('advances a 10000-block page when the second provider caps a dense stretch $where', async ({ dense }) => {
    const { io, state, calls } = paymentWorld();
    state.logs = [];
    state.head = '0x4e20';
    io.files.set('view.key', KEY_HEX);
    io.files.set('spend.pub', G2);
    // The second provider refuses any request that holds more than 20 blocks of a 200-block dense stretch.
    const send = io.rpcTransport.send.bind(io.rpcTransport);
    let secondaryLogCalls = 0;
    io.rpcTransport.send = async (url, body, init) => {
      const request = JSON.parse(body) as { id: number; method: string; params: readonly unknown[] };
      if (url.includes('secondary') && request.method === 'eth_getLogs') {
        secondaryLogCalls++;
        const { fromBlock, toBlock } = request.params[0] as { fromBlock: string; toBlock: string };
        const first = BigInt(fromBlock) > dense ? BigInt(fromBlock) : dense;
        const last = BigInt(toBlock) < dense + 199n ? BigInt(toBlock) : dense + 199n;
        if (last - first + 1n > 20n)
          return JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'too many results' } });
      }
      return send(url, body, init);
    };
    const args = [...RUN_ARGS.map((v) => (v === '199' ? '10099' : v)), '--secondary-rpc-file', 'secondary.txt'];
    // One command has 256 RPC calls in total, for both providers, the deployment checks included.
    expect(await execute('scan run', io, args)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ ok: true, complete: true });
    expect(parseScanReport(io.files.get('scan.json')!, Buffer.from(KEY_HEX, 'hex')).cursor.nextBlock).toBe('10100');
    // Main's comparison, which doubles after every success, takes 43 to 51.
    expect(secondaryLogCalls).toBeLessThanOrEqual(51);
    expect(calls.some((call) => call.url.includes('secondary'))).toBe(true);
  });

  it('reports router-only spam lanes and withholds unsupported metadata as payment proof', async () => {
    const { io, state, log, pay } = scanWorld();
    const other = { ...log, logIndex: '0x5', topics: [...log.topics.slice(0, 3), pad('0x3333333333333333333333333333333333333333')] };
    const unknownLayout: Hex = `0x${pay.viewTag[0]!.toString(16).padStart(2, '0')}`;
    state.logs = [{ ...log, data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [`0x${Buffer.from(pay.ephemeralPublicKey).toString('hex')}`, unknownLayout]) }, other];
    expect(await execute('scan run', io, [...RUN_ARGS, '--max-logs', '1'])).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ matches: 1, routerOnlyBlocks: 1, paymentVerified: false });
  });

  it.each([
    ['--from-block', '200', 'SCAN_RANGE'], ['--to-block', '10100', 'SCAN_RANGE'],
    ['--max-logs', '257', 'BAD_NUMBER'], ['--max-logs', '0', 'BAD_NUMBER'],
  ])('enforces scan budget %s %s', async (option, value, code) => {
    const { io, calls } = scanWorld();
    const args = [...RUN_ARGS];
    const i = args.indexOf(option);
    if (i === -1) args.push(option, value); else args[i + 1] = value;
    await expect(execute('scan run', io, args)).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(0);
  });

  it('refuses malformed public keys and preserves files after write failure', async () => {
    const { io } = scanWorld();
    io.files.set('spend.pub', 'nope');
    await expect(execute('scan run', io, RUN_ARGS)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    io.files.set('spend.pub', G2); io.failWrites = true;
    await expect(execute('scan run', io, RUN_ARGS)).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect(io.files.has('scan.json')).toBe(false);
  });
});

describe('scan report consistency and output boundaries', () => {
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

    // Primary returning null on the final checkpoint read after the range and canonicality checks must trigger REORG_DETECTED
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

    const oversized = ' '.repeat(MAX_INPUT_CHARS - baseText.length + 1) + baseText;
    expect(() => parseScanReport(oversized, key)).toThrowError(expect.objectContaining({ code: 'INVALID_SCAN_REPORT' }));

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
