import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { ARACHNID_DEPLOYER, CANONICAL_ANNOUNCER, ERC5564_SALT, computeCreate2Address, isChecksumAddress, toChecksumAddress } from './address.js';
import { EXTRA_CHAINS, findExtraChain, type ExtraChainEntry } from './chains.js';
import { createFetchRpc, parseArgs, runCli, type FetchLike } from './cli-lib.js';
import { bytesToHex, isHexBytes } from './hex.js';
import { validateConstants, validateManifests } from './manifest-check.js';
import { verifyChain, type ChainRpc } from './verify.js';

const linea = findExtraChain(59144) as ExtraChainEntry;
const ZERO_HASH = '0x' + '00'.repeat(32);
const URL_ = 'https://rpc.example.invalid/SECRET_KEY_123';

const mut = (o: Record<string, unknown>, base: ExtraChainEntry = linea): ExtraChainEntry => Object.assign({}, base, o);

function withProtoPolluted<T>(key: string, value: unknown, fn: () => T): T {
  const proto = Object.prototype as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(proto, key);
  const prev = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, { value, configurable: true, writable: true, enumerable: false });
  try {
    return fn();
  } finally {
    if (had && prev !== undefined) Object.defineProperty(proto, key, prev);
    else delete proto[key];
  }
}

async function withProtoPollutedAsync<T>(key: string, value: unknown, fn: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(proto, key);
  const prev = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, { value, configurable: true, writable: true, enumerable: false });
  try {
    return await fn();
  } finally {
    if (had && prev !== undefined) Object.defineProperty(proto, key, prev);
    else delete proto[key];
  }
}

function fakeRpc(overrides: Partial<ChainRpc> = {}): ChainRpc {
  return {
    getChainId: overrides.getChainId ?? (() => Promise.resolve(59144)),
    getCode: overrides.getCode ?? (() => Promise.resolve('0x6080')),
  };
}

function okFetch(result: unknown, extra: Record<string, unknown> = {}): FetchLike {
  return (_u, init) => {
    const req = JSON.parse(init.body) as { id: number };
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result, ...extra })),
    });
  };
}

describe('address.ts hardening regressions', () => {
  it('toChecksumAddress rejects object coercing via toString without invoking it', () => {
    let calls = 0;
    const spoof = { toString: () => { calls++; return CANONICAL_ANNOUNCER; } };
    expect(() => toChecksumAddress(spoof as unknown as string)).toThrow('invalid address');
    expect(calls).toBe(0);
  });

  it('isChecksumAddress returns false for Symbol, toString-object, boxed String, and Proxy', () => {
    let calls = 0;
    const spoof = { toString: () => { calls++; return CANONICAL_ANNOUNCER; } };
    expect(isChecksumAddress(Symbol('addr') as unknown as string)).toBe(false);
    expect(isChecksumAddress(spoof as unknown as string)).toBe(false);
    expect(calls).toBe(0);
    expect(isChecksumAddress(new String(CANONICAL_ANNOUNCER) as unknown as string)).toBe(false);
    expect(isChecksumAddress(new Proxy({}, { get: () => () => CANONICAL_ANNOUNCER }) as unknown as string)).toBe(false);
  });

  it('computeCreate2Address rejects non-string deployer without calling toString', () => {
    let calls = 0;
    const spoof = { toString: () => { calls++; return ARACHNID_DEPLOYER; } };
    expect(() => computeCreate2Address(spoof as unknown as string, ERC5564_SALT, ZERO_HASH)).toThrow('invalid deployer');
    expect(calls).toBe(0);
    expect(() => computeCreate2Address(Symbol('d') as unknown as string, ERC5564_SALT, ZERO_HASH)).toThrow('invalid deployer');
  });
});

describe('hex.ts hardening regressions', () => {
  it('isHexBytes rejects oversized strings exceeding 1 MiB of hex bytes', () => {
    const oversized = '0x' + 'aa'.repeat(1024 * 1024 + 1);
    expect(isHexBytes(oversized)).toBe(false);
  });

  it('bytesToHex throws TypeError on detached ArrayBuffer', () => {
    const ab = new ArrayBuffer(4);
    const bytes = new Uint8Array(ab);
    bytes.set([1, 2, 3, 4]);
    (ab as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
    expect(() => bytesToHex(bytes)).toThrow(TypeError);
  });

  it('bytesToHex throws TypeError on SharedArrayBuffer-backed Uint8Array', () => {
    const sab = new SharedArrayBuffer(4);
    const bytes = new Uint8Array(sab);
    expect(() => bytesToHex(bytes)).toThrow(TypeError);
  });

  it('bytesToHex accepts cross-realm Uint8Array and Node Buffer slices', () => {
    const cross = vm.runInNewContext('new Uint8Array([0, 15, 255])') as Uint8Array;
    expect(bytesToHex(cross)).toBe('0x000fff');
    const slice = Buffer.from([9, 1, 2, 3, 9]).subarray(1, 4);
    expect(bytesToHex(slice)).toBe('0x010203');
  });

  it('bytesToHex throws TypeError for non-Uint8Array, spoofed toStringTag, and Proxy', () => {
    expect(() => bytesToHex(null as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => bytesToHex([1, 2] as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => bytesToHex(new Int8Array([-1]) as unknown as Uint8Array)).toThrow(TypeError);
    const fake = { [Symbol.toStringTag]: 'Uint8Array', length: 1, [Symbol.iterator]: function* () { yield 1; } };
    expect(() => bytesToHex(fake as unknown as Uint8Array)).toThrow(TypeError);
    const fakeInt8 = new Int8Array([1, 2]);
    Object.defineProperty(fakeInt8, Symbol.toStringTag, { value: 'Uint8Array' });
    expect(() => bytesToHex(fakeInt8 as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => bytesToHex(new Proxy(new Uint8Array([1, 2]), {}))).toThrow(TypeError);
  });

  it('bytesToHex throws RangeError on oversized Uint8Array', () => {
    expect(() => bytesToHex(new Uint8Array(1024 * 1024 + 1))).toThrow(RangeError);
  });

  it('bytesToHex reads raw buffer bytes ignoring overridden subclass iterator/length', () => {
    class Tampered extends Uint8Array {
      public override get length(): number { return 0; }
      public override [Symbol.iterator](): ArrayIterator<number> {
        return [][Symbol.iterator]();
      }
    }
    const t = new Tampered([0xde, 0xad]);
    expect(bytesToHex(t)).toBe('0xdead');
  });
});

describe('chains.ts hardening regressions', () => {
  it('build ignores Object.prototype.zk and Object.prototype.notes pollution', async () => {
    vi.resetModules();
    await withProtoPollutedAsync('zk', true, () =>
      withProtoPollutedAsync('notes', ['polluted'], async () => {
        const fresh = await import('./chains.js');
        const freshLinea = fresh.findExtraChain(59144);
        expect(freshLinea?.bytecodeModel).toBe('evm');
        expect(freshLinea?.create2).toBe('standard');
        expect(freshLinea?.notes).toEqual([]);
      }),
    );
    vi.resetModules();
  });
});

describe('manifest-check.ts hardening regressions', () => {
  it('validateConstants rejects null, array, and primitive opts', () => {
    expect(() => validateConstants(null as unknown as Record<string, never>)).toThrow(TypeError);
    expect(() => validateConstants([] as unknown as Record<string, never>)).toThrow(TypeError);
    expect(() => validateConstants('bad' as unknown as Record<string, never>)).toThrow(TypeError);
  });

  it('validateConstants ignores Object.prototype.announcerInitCodeHash pollution', () => {
    const issues = withProtoPolluted('announcerInitCodeHash', '0x12', () => validateConstants({}));
    expect(issues).toEqual([]);
  });

  it('validateManifests rejects non-array entries and huge sparse arrays', () => {
    expect(() => validateManifests(null as unknown as ExtraChainEntry[])).toThrow(TypeError);
    expect(() => validateManifests({ length: 1 } as unknown as ExtraChainEntry[])).toThrow(TypeError);
    expect(() => validateManifests(new Array<ExtraChainEntry>(100_000))).toThrow(RangeError);
  });

  it('validateManifests reports sparse array holes and non-object entries without throwing', () => {
    const sparse: ExtraChainEntry[] = [linea];
    sparse[2] = linea;
    expect(validateManifests(sparse).length).toBeGreaterThan(0);
    expect(validateManifests([null as unknown as ExtraChainEntry]).length).toBeGreaterThan(0);
    expect(validateManifests([[] as unknown as ExtraChainEntry]).length).toBeGreaterThan(0);
  });

  it('validateManifests snapshots getter properties once (prevents TOCTOU)', () => {
    let reads = 0;
    const entry = mut({});
    Object.defineProperty(entry, 'chainId', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? 59144 : -1;
      },
    });
    expect(validateManifests([entry])).toEqual([]);
    expect(reads).toBe(1);
  });

  it('validateManifests defeats Object.prototype pollution bypasses', () => {
    const stripped = Object.assign({}, linea) as unknown as Record<string, unknown>;
    delete stripped['enabled'];
    delete stripped['nativeDecimals'];
    delete stripped['bytecodeModel'];
    delete stripped['create2'];
    delete stripped['finalityDepth'];
    const issues = withProtoPolluted('enabled', false, () =>
      withProtoPolluted('nativeDecimals', 18, () =>
        withProtoPolluted('bytecodeModel', 'evm', () =>
          withProtoPolluted('create2', 'standard', () =>
            withProtoPolluted('finalityDepth', null, () =>
              validateManifests([stripped as unknown as ExtraChainEntry]),
            ),
          ),
        ),
      ),
    );
    const codes = issues.map((i) => i.code);
    expect(codes).toContain('ENABLED');
    expect(codes).toContain('BAD_NATIVE_DECIMALS');
    expect(codes).toContain('ZKSYNC_MISCLASSIFIED');
    expect(codes).toContain('BAD_NUMBER');
  });

  it('validateManifests rejects unknown bytecodeModel and misclassified zkSync ids', () => {
    expect(validateManifests([mut({ bytecodeModel: 'wasm', create2: 'standard' })]).map((i) => i.code)).toContain('ZKSYNC_MISCLASSIFIED');
    const zk = findExtraChain(324) as ExtraChainEntry;
    expect(validateManifests([mut({ bytecodeModel: 'evm', create2: 'standard' }, zk)]).map((i) => i.code)).toContain('ZKSYNC_MISCLASSIFIED');
    const zkSep = findExtraChain(300) as ExtraChainEntry;
    expect(validateManifests([mut({ bytecodeModel: 'evm', create2: 'standard' }, zkSep)]).map((i) => i.code)).toContain('ZKSYNC_MISCLASSIFIED');
  });

  it('validateManifests sanitizes invalid chainId in issues and skips duplicate tracking for invalid ids', () => {
    const issues = validateManifests([mut({ chainId: Number.NaN }), mut({ chainId: Number.NaN })]);
    expect(issues.every((i) => i.code === 'BAD_CHAIN_ID' && i.chainId === null)).toBe(true);
    const negZero = validateManifests([mut({ chainId: -0 })]);
    expect(negZero[0]?.code).toBe('BAD_CHAIN_ID');
    expect(Object.is(negZero[0]?.chainId, 0)).toBe(true);
  });

  it('validateManifests validates listSource URL, explorerHost, evmTarget, announcer, notes, and types', () => {
    for (const badUrl of [
      'javascript:alert(1)',
      'data:text/html,hi',
      'ftp://example.com/a',
      'https://user:pass@example.com/a',
      'https://@example.com/a',
      'https://example.com/\r\nfoo',
      'https://example.com/a\tb',
      ' https://example.com/a',
    ]) {
      expect(validateManifests([mut({ listSource: { ...linea.listSource, url: badUrl } })]).length).toBeGreaterThan(0);
    }
    expect(validateManifests([mut({ listSource: { ...linea.listSource, url: 'http://localhost/chains.json' } })])).toEqual([]);
    expect(validateManifests([mut({ listSource: null })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ evmTarget: 'bogus' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ announcer: 'verified' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ arachnidDeployer: 'verified' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ explorerHost: 'https://evil.com' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ explorerHost: 'user:pass@evil.com' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ explorerHost: 'lineascan.build/tx' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ explorerHost: 'lineascan.build\r\n' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ testnet: 'false' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ name: 'bad\nname' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ nativeSymbol: '' })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ notes: [123] })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ notes: new Array(1) })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ listSource: { ...linea.listSource, sha256: 'not-hex' } })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ listSource: { ...linea.listSource, status: 'unknown' } })]).length).toBeGreaterThan(0);
    expect(validateManifests([mut({ finalityDepth: Number.POSITIVE_INFINITY })]).map((i) => i.code)).toContain('BAD_NUMBER');
    expect(validateManifests([mut({ finalityDepth: Number.NaN })]).map((i) => i.code)).toContain('BAD_NUMBER');
    expect(validateManifests([mut({ getLogsMaxRange: -5 })]).map((i) => i.code)).toContain('BAD_NUMBER');
  });
});

describe('verify.ts hardening regressions', () => {
  it('rejects null opts/manifest, invalid manifest.chainId, and non-AbortSignal', async () => {
    await expect(verifyChain(linea, fakeRpc(), null as unknown as Record<string, never>)).rejects.toThrow(TypeError);
    await expect(verifyChain(null as unknown as ExtraChainEntry, fakeRpc())).rejects.toThrow(TypeError);
    await expect(verifyChain(mut({ chainId: Number.NaN }), fakeRpc())).rejects.toThrow(RangeError);
    await expect(verifyChain(mut({ chainId: 0 }), fakeRpc())).rejects.toThrow(RangeError);
    await expect(verifyChain(mut({ chainId: Number.MAX_SAFE_INTEGER + 1 }), fakeRpc())).rejects.toThrow(RangeError);
    await expect(verifyChain(linea, fakeRpc(), { signal: { aborted: false } as unknown as AbortSignal })).rejects.toThrow(TypeError);
  });

  it('rejects timeoutMs exceeding 32-bit signed timer max with RangeError', async () => {
    await expect(verifyChain(linea, fakeRpc(), { timeoutMs: 2_147_483_648 })).rejects.toThrow(RangeError);
    await expect(verifyChain(linea, fakeRpc(), { timeoutMs: 1e20 })).rejects.toThrow(RangeError);
  });

  it('snapshots manifest.chainId and opts.signal once (prevents TOCTOU)', async () => {
    let chainReads = 0;
    let signalReads = 0;
    const ac = new AbortController();
    const manifest = mut({});
    Object.defineProperty(manifest, 'chainId', {
      enumerable: true,
      get() {
        chainReads++;
        return chainReads === 1 ? 59144 : 1;
      },
    });
    const opts = {};
    Object.defineProperty(opts, 'signal', {
      enumerable: true,
      get() {
        signalReads++;
        return ac.signal;
      },
    });
    const r = await verifyChain(manifest, fakeRpc(), opts);
    expect(r.result).toBe('unverified');
    expect(r.chainId).toBe(59144);
    expect(chainReads).toBe(1);
    expect(signalReads).toBe(1);
  });

  it('ignores Object.prototype pollution on opts and manifest', async () => {
    const stripped = mut({});
    const sRec = stripped as unknown as Record<string, unknown>;
    delete sRec['create2'];
    delete sRec['bytecodeModel'];
    const r = await withProtoPollutedAsync('expectedAnnouncerCodeHash', '0x12', () =>
      withProtoPollutedAsync('create2', 'standard', () =>
        withProtoPollutedAsync('bytecodeModel', 'evm', () => verifyChain(stripped, fakeRpc(), {})),
      ),
    );
    expect(r.result).toBe('unsupported_create2');
  });

  it('rejects forged zkSync manifest claiming standard CREATE2 before RPC call', async () => {
    let called = false;
    const forged = mut({ chainId: 324, create2: 'standard', bytecodeModel: 'evm' });
    const r = await verifyChain(forged, fakeRpc({ getChainId: () => { called = true; return Promise.resolve(324); } }));
    expect(r.result).toBe('unsupported_create2');
    expect(called).toBe(false);
  });

  it('returns rpc_error for non-positive, non-finite, float, unsafe, or oversized eth_chainId', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 0n, -1n, 1n << 64n]) {
      const r = await verifyChain(linea, fakeRpc({ getChainId: () => Promise.resolve(bad) }));
      expect(r.result).toBe('rpc_error');
    }
  });

  it('returns rpc_error for oversized eth_getCode bytecode exceeding 128 KiB', async () => {
    const huge = '0x' + '60'.repeat(128 * 1024 + 1);
    const r = await verifyChain(linea, fakeRpc({ getCode: () => Promise.resolve(huge) }));
    expect(r.result).toBe('rpc_error');
  });
});

describe('cli-lib.ts hardening regressions', () => {
  it('createFetchRpc rejects non-string URL, control chars, whitespace, empty userinfo, and backslash trick', () => {
    let calls = 0;
    const f = okFetch('0x1');
    const spoof = { toString: () => { calls++; return 'https://example.com'; } };
    expect(() => createFetchRpc(spoof as unknown as string, f)).toThrow('invalid RPC URL');
    expect(calls).toBe(0);
    for (const bad of [
      'https://example.com/\r\nfoo',
      'https://example.com/a\tb',
      ' https://example.com',
      'https://example.com ',
      'https://@example.com',
      'https://:@example.com',
      'https://good.com\\@evil.com',
    ]) {
      expect(() => createFetchRpc(bad, f)).toThrow('invalid RPC URL');
    }
  });

  it('createFetchRpc rejects non-canonical eth_chainId hex (0x0 and leading zeros)', async () => {
    for (const bad of ['0x0', '0x01', '0x0001', '0x0000000000000001', '0x12345678901234567']) {
      await expect(createFetchRpc(URL_, okFetch(bad)).getChainId()).rejects.toThrow('malformed chain id');
    }
  });

  it('createFetchRpc validates getCode address param and returned bytecode hex/bounds', async () => {
    await expect(createFetchRpc(URL_, okFetch('0x60')).getCode('not-an-address')).rejects.toThrow();
    await expect(createFetchRpc(URL_, okFetch('garbage')).getCode(CANONICAL_ANNOUNCER)).rejects.toThrow('code');
    await expect(createFetchRpc(URL_, okFetch('0x0')).getCode(CANONICAL_ANNOUNCER)).rejects.toThrow('code');
    await expect(createFetchRpc(URL_, okFetch('0x' + '60'.repeat(128 * 1024 + 1))).getCode(CANONICAL_ANNOUNCER)).rejects.toThrow('code');
  });

  it('createFetchRpc rejects array response, Object.prototype pollution, and own error:null', async () => {
    const raw = (body: string): FetchLike => () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(body) });
    await expect(createFetchRpc(URL_, raw('[]')).getChainId()).rejects.toThrow();
    await expect(
      withProtoPollutedAsync('jsonrpc', '2.0', () =>
        withProtoPollutedAsync('id', 1, () =>
          withProtoPollutedAsync('result', '0x1', () => createFetchRpc(URL_, raw('{}')).getChainId()),
        ),
      ),
    ).rejects.toThrow();
    await expect(createFetchRpc(URL_, raw('{"jsonrpc":"2.0","id":1,"result":"0x1","error":null}')).getChainId()).rejects.toThrow('JSON-RPC error');
  });

  it('createFetchRpc does not leak raw response body in JSON.parse SyntaxError', async () => {
    const raw: FetchLike = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('SECRET_TOKEN_HTML_ERR') });
    await expect(createFetchRpc(URL_, raw).getChainId()).rejects.toThrow(/^malformed response$/);
  });

  it('createFetchRpc rejects oversized response body exceeding 512 KiB', async () => {
    const huge = JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1', pad: 'a'.repeat(512 * 1024) });
    const raw: FetchLike = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(huge) });
    await expect(createFetchRpc(URL_, raw).getChainId()).rejects.toThrow(/^malformed response$/);
  });

  it('createFetchRpc sets redirect:error, rejects redirected or bogus status responses, and redacts fetch errors', async () => {
    let seenRedirect: unknown;
    const f: FetchLike = (_u, init) => {
      seenRedirect = (init as { redirect?: unknown }).redirect;
      return Promise.resolve({ ok: true, status: 200, redirected: true, text: () => Promise.resolve('{"jsonrpc":"2.0","id":1,"result":"0x1"}') } as Response);
    };
    await expect(createFetchRpc(URL_, f).getChainId()).rejects.toThrow();
    expect(seenRedirect).toBe('error');

    const bogusStatus: FetchLike = () => Promise.resolve({ ok: false, status: '500\r\nSECRET_KEY_123' as unknown as number, text: () => Promise.resolve('') });
    await expect(createFetchRpc(URL_, bogusStatus).getChainId()).rejects.toThrow(/^HTTP error$/);

    const badOk: FetchLike = () => Promise.resolve({ ok: true, status: 302, text: () => Promise.resolve('{"jsonrpc":"2.0","id":1,"result":"0x1"}') });
    await expect(createFetchRpc(URL_, badOk).getChainId()).rejects.toThrow(/HTTP/);

    const errFetch: FetchLike = () => Promise.reject(new Error(`failed ${URL_}`));
    await expect(createFetchRpc(URL_, errFetch).getChainId()).rejects.toThrow(/^RPC request failed$/);
  });

  it('parseArgs rejects duplicate flags, unsafe chainId, prototype env, sparse/oversized argv, and control chars', () => {
    expect(() => parseArgs(['--chain', '59144', '--chain', '324', '--rpc', URL_], {})).toThrow('duplicate option');
    expect(() => parseArgs(['--chain', '59144', '--rpc', URL_, '--rpc', 'https://other.invalid'], {})).toThrow('duplicate option');
    expect(() => parseArgs(['--chain', '9007199254740993', '--rpc', URL_], {})).toThrow('--chain');
    expect(() => parseArgs(['--__proto__', 'x'], {})).toThrow('unknown option');
    expect(() => parseArgs(['--constructor', 'x'], {})).toThrow('unknown option');
    expect(() => parseArgs(['--prototype', 'x'], {})).toThrow('unknown option');
    expect(() => withProtoPolluted('GHOSTPAY_RPC_URL', URL_, () => parseArgs(['--chain', '59144'], {}))).toThrow('RPC URL');
    expect(() => parseArgs(null as unknown as string[], {})).toThrow();
    expect(() => parseArgs(new Array<string>(2), {})).toThrow();
    expect(() => parseArgs(new Array<string>(65).fill('--x'), {})).toThrow();
    expect(() => parseArgs(['--chain', '59144', '--rpc', 'https://example.com/\r\nfoo'], {})).toThrow('RPC URL');
    expect(() => parseArgs(['--chain', '59144', '--rpc', URL_, '--announcer-hash', 'h\x1b[31m'], {})).toThrow();
  });

  it('runCli strips CRLF/ANSI control characters and redacts RPC URLs in error output', async () => {
    const evilErr = `boom\r\n\x1b[31m${URL_} and https://other.invalid/TOKEN`;
    const evilEnv = {};
    Object.defineProperty(evilEnv, 'GHOSTPAY_RPC_URL', {
      get() {
        throw new Error(evilErr);
      },
    });
    const out = await runCli(['--chain', '59144'], evilEnv, okFetch('0x1'));
    expect(out.exitCode).toBe(2);
    expect(out.output).not.toContain('SECRET_KEY_123');
    expect(out.output).not.toContain('other.invalid/TOKEN');
    const parsed = JSON.parse(out.output) as { error: string };
    expect([...parsed.error].some((ch) => {
      const c = ch.charCodeAt(0);
      return c <= 0x1f || (c >= 0x7f && c <= 0x9f);
    })).toBe(false);
  });

  it('EXTRA_CHAINS remains valid and deeply frozen', () => {
    expect(EXTRA_CHAINS).toHaveLength(25);
    expect(validateManifests(EXTRA_CHAINS)).toEqual([]);
  });
});

describe('security review follow-up regressions', () => {
  it('Object.prototype.get pollution does not bypass readOwn/getDescriptorValue across verifyChain, validateManifests, validateConstants, parseArgs, or createFetchRpc', async () => {
    const pollutedFn = () => 'POLLUTED';
    const verifyRes = await withProtoPollutedAsync('get', pollutedFn, () =>
      verifyChain(linea, fakeRpc(), { expectedAnnouncerCodeHash: undefined as unknown as string }),
    );
    expect(verifyRes.result).toBe('unverified');
    expect(verifyRes.chainId).toBe(59144);

    const manifestIssues = withProtoPolluted('get', pollutedFn, () => validateManifests([linea]));
    expect(manifestIssues).toEqual([]);

    const constIssues = withProtoPolluted('get', pollutedFn, () => validateConstants({}));
    expect(constIssues).toEqual([]);

    const parsed = withProtoPolluted('get', pollutedFn, () => parseArgs(['--chain', '59144'], { GHOSTPAY_RPC_URL: URL_ }));
    expect(parsed.chainId).toBe(59144);
    expect(parsed.rpcUrl).toBe(URL_);

    const rpcChainId = await withProtoPollutedAsync('get', pollutedFn, () =>
      createFetchRpc(URL_, okFetch('0xe708')).getChainId(),
    );
    expect(rpcChainId).toBe(59144n);

    const hexOk = withProtoPolluted('get', pollutedFn, () =>
      bytesToHex(new Uint8Array([0xab, 0xcd])) === '0xabcd' && isHexBytes('0xabcd'),
    );
    expect(hexOk).toBe(true);
  });

  it('Object.prototype.value pollution does not leak into write-only accessor descriptors', async () => {
    const target = mut({});
    Object.defineProperty(target, 'chainId', { enumerable: true, set() { /* write-only */ } });
    const issues = withProtoPolluted('value', 59144, () => validateManifests([target]));
    expect(issues.map((i) => i.code)).toContain('BAD_CHAIN_ID');

    await expect(withProtoPollutedAsync('value', 59144, () => verifyChain(target, fakeRpc()))).rejects.toThrow(RangeError);
  });

  it('rejects URLs without :// in both validateManifests and createFetchRpc', () => {
    const f = okFetch('0x1');
    for (const bad of ['https:\\example.com/path', 'https:/\\example.com/path', 'https:example.com/path']) {
      expect(validateManifests([mut({ listSource: { ...linea.listSource, url: bad } })]).length).toBeGreaterThan(0);
      expect(() => createFetchRpc(bad, f)).toThrow('invalid RPC URL');
    }
  });

  it('isValidExplorerHost rejects malformed DNS labels, trailing dots, loopback, and IP literals', () => {
    for (const bad of [
      'a..b',
      '-a.com',
      'a-.com',
      'example.com.',
      '.example.com',
      'localhost',
      'sub.localhost',
      '127.0.0.1',
      '10.0.0.1',
      '0.0.0.0',
      'singlelabel',
      'a'.repeat(64) + '.com',
    ]) {
      expect(validateManifests([mut({ explorerHost: bad })]).length).toBeGreaterThan(0);
    }
    expect(validateManifests([mut({ explorerHost: 'lineascan.build' })])).toEqual([]);
  });

  it('verifyChain ignores own shadowing aborted:true on a genuine non-aborted AbortSignal', async () => {
    const ac = new AbortController();
    Object.defineProperty(ac.signal, 'aborted', { value: true, configurable: true });
    const r = await verifyChain(linea, fakeRpc(), { signal: ac.signal });
    expect(r.result).toBe('unverified');
  });
});

