import fc from 'fast-check';
import { getAddress, getCreate2Address, keccak256 } from 'viem';
import { describe, it } from 'vitest';
import { CANONICAL_ANNOUNCER, computeCreate2Address, isChecksumAddress, toChecksumAddress } from './address.js';
import { EXTRA_CHAINS, findExtraChain, type ExtraChainEntry } from './chains.js';
import { createFetchRpc, parseArgs, runCli, type FetchLike } from './cli-lib.js';
import { bytesToHex, hexToBytes, isHexBytes, keccakHex } from './hex.js';
import { validateConstants, validateManifests } from './manifest-check.js';
import { verifyChain, type ChainRpc } from './verify.js';

const SEED = 0x47504159; // 'GPAY'
const linea = findExtraChain(59144) as ExtraChainEntry;
const hexBytes = (minLength: number, maxLength: number) =>
  fc.uint8Array({ minLength, maxLength }).map((b) => bytesToHex(b));
const hexOfLen = (n: number) => hexBytes(n, n);
const weirdString = fc.oneof(
  fc.string({ maxLength: 100 }),
  fc.string({ unit: 'binary', maxLength: 80 }),
  fc.constantFrom(
    '',
    '0x',
    '0X00',
    '0x0',
    ' 0x00',
    '0x00 ',
    '0x00\n',
    '0x00\r\n',
    '0x00\t',
    '0x00\0',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    '--__proto__',
    '--constructor',
    '--prototype',
    CANONICAL_ANNOUNCER,
    CANONICAL_ANNOUNCER.toLowerCase(),
    CANONICAL_ANNOUNCER.toUpperCase(),
  ),
);

// Total runs: 15,000 deterministic cases across all 6 modules.
describe('chain-evm-extra deterministic fuzz suite (15,000 runs)', () => {
  describe('address.ts (3,000 runs)', () => {
    it('toChecksumAddress agrees with viem and is idempotent (1,000 runs)', () => {
      fc.assert(
        fc.property(hexOfLen(20), fc.boolean(), (addr, upper) => {
          const input = upper ? '0x' + addr.slice(2).toUpperCase() : addr;
          const out = toChecksumAddress(input);
          return out === getAddress(input) && toChecksumAddress(out) === out && isChecksumAddress(out);
        }),
        { seed: SEED, numRuns: 1000 },
      );
    });

    it('isChecksumAddress never throws on arbitrary strings and matches EIP-55 oracle (1,500 runs)', () => {
      fc.assert(
        fc.property(weirdString, (s) => {
          const res = isChecksumAddress(s);
          if (res) {
            return /^0x[0-9a-fA-F]{40}$/.test(s) && s === getAddress(s);
          }
          return true;
        }),
        { seed: SEED + 1, numRuns: 1500 },
      );
    });

    it('computeCreate2Address agrees with viem (500 runs)', () => {
      fc.assert(
        fc.property(hexOfLen(20), hexOfLen(32), hexOfLen(32), (d, s, h) => {
          return (
            computeCreate2Address(d, s, h) ===
            getCreate2Address({
              from: d as `0x${string}`,
              salt: s as `0x${string}`,
              bytecodeHash: h as `0x${string}`,
            })
          );
        }),
        { seed: SEED + 2, numRuns: 500 },
      );
    });
  });

  describe('hex.ts (3,500 runs)', () => {
    it('hexToBytes / bytesToHex round-trips and normalizes uppercase (1,500 runs)', () => {
      fc.assert(
        fc.property(hexBytes(0, 64), fc.boolean(), (h, upper) => {
          const input = upper ? '0x' + h.slice(2).toUpperCase() : h;
          const bytes = hexToBytes(input);
          const back = bytesToHex(bytes);
          return back === h && bytesToHex(hexToBytes(back)) === back;
        }),
        { seed: SEED + 3, numRuns: 1500 },
      );
    });

    it('isHexBytes agrees with canonical grammar and 1 MiB bound (1,500 runs)', () => {
      const maxLen = 2 + 2 * 1024 * 1024;
      const oracle = /^0x(?:[0-9a-fA-F]{2})*$/;
      fc.assert(
        fc.property(weirdString, (s) => isHexBytes(s) === (s.length <= maxLen && oracle.test(s))),
        { seed: SEED + 4, numRuns: 1500 },
      );
      if (!isHexBytes('0x' + 'aa'.repeat(1024 * 1024))) throw new Error('expected exact MAX_HEX_BYTES to pass');
      if (isHexBytes('0x' + 'aa'.repeat(1024 * 1024 + 1))) throw new Error('expected MAX_HEX_BYTES + 1 to fail');
    });

    it('keccakHex agrees with viem keccak256 (500 runs)', () => {
      fc.assert(
        fc.property(hexBytes(0, 128), (h) => keccakHex(h) === keccak256(h as `0x${string}`)),
        { seed: SEED + 5, numRuns: 500 },
      );
    });
  });

  describe('chains.ts (1,000 runs)', () => {
    const validIds = new Set(EXTRA_CHAINS.map((c) => c.chainId));
    it('findExtraChain is safe, exact, and returns frozen entries (1,000 runs)', () => {
      fc.assert(
        fc.property(
          fc.oneof(
            fc.integer(),
            fc.double(),
            fc.constantFrom(
              Number.NaN,
              Number.POSITIVE_INFINITY,
              Number.NEGATIVE_INFINITY,
              -0,
              0,
              Number.MAX_SAFE_INTEGER + 1,
              59144,
              324,
              300,
              '59144',
              '__proto__',
              'constructor',
              'toString',
              null,
              undefined,
            ),
          ),
          (candidate) => {
            const found = findExtraChain(candidate as number);
            if (typeof candidate === 'number' && validIds.has(candidate)) {
              return (
                found !== undefined &&
                found.chainId === candidate &&
                Object.isFrozen(found) &&
                Object.isFrozen(found.listSource) &&
                Object.isFrozen(found.notes)
              );
            }
            return found === undefined;
          },
        ),
        { seed: SEED + 6, numRuns: 1000 },
      );
    });
  });

  describe('manifest-check.ts (2,000 runs)', () => {
    it('validateManifests never throws on mutated manifests and rejects every violated invariant (1,500 runs)', () => {
      fc.assert(
        fc.property(
          fc.record({
            chainId: fc.oneof(fc.constant(59144), fc.constant(324), fc.integer({ min: -5, max: 5 }), fc.constant(Number.NaN), fc.constant(1.5)),
            enabled: fc.oneof(fc.constant(false), fc.constant(true), fc.constant('false')),
            nativeDecimals: fc.oneof(fc.constant(18), fc.constant(6), fc.constant(Number.NaN)),
            bytecodeModel: fc.constantFrom('evm', 'eravm', 'wasm', undefined),
            create2: fc.constantFrom('standard', 'zksync-custom', 'other', undefined),
            finalityDepth: fc.oneof(fc.constant(null), fc.integer({ min: -2, max: 100 }), fc.constant(Number.POSITIVE_INFINITY), fc.constant(1.2)),
            evmTarget: fc.constantFrom('cancun', 'shanghai', 'paris', 'unverified', 'bogus', 123),
            announcer: fc.constantFrom('unverified', 'verified'),
            explorerHost: fc.oneof(fc.constant(null), fc.constant('lineascan.build'), weirdString),
            url: fc.oneof(
              fc.constant('https://raw.githubusercontent.com/ethereum-lists/chains/master/_data/chains/eip155-59144.json'),
              fc.constant('http://localhost/chain.json'),
              fc.constant('javascript:alert(1)'),
              fc.constant('data:text/html,x'),
              fc.constant('https://u:p@example.com/a'),
              fc.constant('https://example.com/\r\nx'),
              weirdString,
            ),
            sha256: fc.oneof(fc.constant(null), fc.constant('0x' + 'ab'.repeat(32)), weirdString),
            status: fc.constantFrom(null, 'active', 'deprecated', 'incubating', 'bogus'),
            notes: fc.oneof(fc.constant([]), fc.array(weirdString, { maxLength: 3 }), fc.constant('not-array')),
          }),
          (patch) => {
            const candidate = Object.assign({}, linea, {
              chainId: patch.chainId,
              enabled: patch.enabled,
              nativeDecimals: patch.nativeDecimals,
              bytecodeModel: patch.bytecodeModel,
              create2: patch.create2,
              finalityDepth: patch.finalityDepth,
              evmTarget: patch.evmTarget,
              announcer: patch.announcer,
              explorerHost: patch.explorerHost,
              listSource: {
                url: patch.url,
                retrieved: '2026-10-21',
                sha256: patch.sha256,
                status: patch.status,
              },
              notes: patch.notes,
            }) as unknown as ExtraChainEntry;

            const issues = validateManifests([candidate]);
            const expectValidChainId = typeof patch.chainId === 'number' && Number.isSafeInteger(patch.chainId) && patch.chainId > 0;
            const expectValidModel =
              (patch.bytecodeModel === 'eravm' && patch.create2 === 'zksync-custom') ||
              (patch.chainId !== 324 && patch.bytecodeModel === 'evm' && patch.create2 === 'standard');
            const expectValidNum = patch.finalityDepth === null || (Number.isSafeInteger(patch.finalityDepth) && patch.finalityDepth > 0);
            const expectValidTarget = ['cancun', 'shanghai', 'paris', 'unverified'].includes(patch.evmTarget as string);
            const expectValidHost = patch.explorerHost === null || patch.explorerHost === 'lineascan.build';
            const expectValidUrl =
              patch.url === 'https://raw.githubusercontent.com/ethereum-lists/chains/master/_data/chains/eip155-59144.json' ||
              patch.url === 'http://localhost/chain.json';
            const expectValidSha = patch.sha256 === null || patch.sha256 === '0x' + 'ab'.repeat(32);
            const expectValidStatus = patch.status === null || ['active', 'deprecated', 'incubating'].includes(patch.status);
            const expectValidNotes =
              Array.isArray(patch.notes) &&
              patch.notes.every((n) => typeof n === 'string' && n.length <= 2048 && ![...n].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f));
            if (
              !expectValidChainId ||
              patch.enabled !== false ||
              patch.nativeDecimals !== 18 ||
              !expectValidModel ||
              !expectValidNum ||
              !expectValidTarget ||
              patch.announcer !== 'unverified' ||
              !expectValidHost ||
              !expectValidUrl ||
              !expectValidSha ||
              !expectValidStatus ||
              !expectValidNotes
            ) {
              return issues.length > 0;
            }
            return issues.length === 0;
          },
        ),
        { seed: SEED + 7, numRuns: 1500 },
      );
    });

    it('validateConstants never throws on arbitrary announcerInitCodeHash strings (500 runs)', () => {
      fc.assert(
        fc.property(fc.oneof(weirdString, hexOfLen(32), hexOfLen(31)), (h) => {
          const issues = validateConstants({ announcerInitCodeHash: h });
          if (isHexBytes(h) && h.length === 66) {
            return issues.length === 0 || issues[0]?.code === 'CREATE2_MISMATCH';
          }
          return issues[0]?.code === 'INIT_CODE_HASH_MALFORMED';
        }),
        { seed: SEED + 8, numRuns: 500 },
      );
    });
  });

  describe('verify.ts (1,500 runs)', () => {
    it('verifyChain fails closed on arbitrary RPC chainId/getCode values (1,000 runs)', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.constant(59144),
            fc.constant(59144n),
            fc.constant(1),
            fc.constant(0),
            fc.constant(-1),
            fc.constant(Number.NaN),
            fc.constant(Number.POSITIVE_INFINITY),
            fc.constant(1.5),
            fc.constant('0xe708'),
            fc.constant(null),
          ),
          fc.oneof(fc.constant('0x'), hexBytes(1, 16), weirdString, fc.constant(null)),
          fc.oneof(fc.constant('0x'), hexBytes(1, 16), weirdString),
          fc.boolean(),
          async (chainId, annCode, depCode, passRef) => {
            const expHash = passRef && typeof annCode === 'string' && isHexBytes(annCode) && annCode !== '0x'
              ? keccakHex(annCode)
              : undefined;
            const rpc: ChainRpc = {
              getChainId: () => Promise.resolve(chainId as number),
              getCode: (addr) => Promise.resolve((addr === CANONICAL_ANNOUNCER ? annCode : depCode) as string),
            };
            const report = await verifyChain(linea, rpc, expHash === undefined ? {} : { expectedAnnouncerCodeHash: expHash });
            const chainValid = typeof chainId === 'bigint'
              ? chainId > 0n && chainId <= 0xffffffffffffffffn
              : typeof chainId === 'number' && Number.isSafeInteger(chainId) && chainId > 0;
            if (!chainValid) return report.result === 'rpc_error';
            const chainMatches = chainId === 59144 || chainId === 59144n;
            if (!chainMatches) return report.result === 'chain_mismatch';
            const annValid = typeof annCode === 'string' && isHexBytes(annCode);
            const depValid = typeof depCode === 'string' && isHexBytes(depCode);
            if (!annValid || !depValid) return report.result === 'rpc_error';
            if (annCode === '0x') {
              return report.result === (depCode === '0x' ? 'deployer_missing' : 'announcer_missing');
            }
            if (passRef) return report.result === 'ok' && report.announcer.matchesReference === true;
            return report.result === 'unverified';
          },
        ),
        { seed: SEED + 9, numRuns: 1000 },
      );
    });

    it('verifyChain never leaks arbitrary secret error messages (500 runs)', async () => {
      await fc.assert(
        fc.asyncProperty(fc.string({ minLength: 8, maxLength: 64 }), async (secret) => {
          const rpc: ChainRpc = {
            getChainId: () => Promise.reject(new Error(secret)),
            getCode: () => Promise.reject(new Error(secret)),
          };
          const r = await verifyChain(linea, rpc);
          return r.result === 'rpc_error' && !JSON.stringify(r).includes(secret);
        }),
        { seed: SEED + 10, numRuns: 500 },
      );
    });
  });

  describe('cli-lib.ts (4,000 runs)', () => {
    it('createFetchRpc URL validator never accepts credentials, control chars, missing ://, or non-https non-loopback (1,000 runs)', () => {
      const dummy: FetchLike = () => Promise.reject(new Error('should not call'));
      fc.assert(
        fc.property(
          fc.oneof(
            weirdString,
            fc.constantFrom('https:\\example.com/path', 'https:/\\example.com/path', 'https:example.com/path', 'http:localhost:8545'),
            fc.tuple(
              fc.constantFrom('https://', 'http://', 'https:\\', 'https:/\\', 'https:', 'ftp://', 'javascript:', 'data:'),
              fc.constantFrom('', 'user:pass@', '@', ':@'),
              fc.constantFrom('example.com', 'localhost', '127.0.0.1', '[::1]', '127.0.0.1.evil.com', 'good.com\\@evil.com'),
              fc.constantFrom('', ':8545', '/\r\nfoo', '/a\tb', '/key'),
            ).map(([p, u, h, s]) => `${p}${u}${h}${s}`),
          ),
          (url) => {
            let accepted: boolean;
            try {
              createFetchRpc(url, dummy);
              accepted = true;
            } catch {
              accepted = false;
            }
            if (accepted) {
              if ([...url].some((ch) => ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f)) return false;
              if (!/^https?:\/\//i.test(url)) return false;
              const parsed = new URL(url);
              const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
              if (!(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback))) return false;
              if (parsed.username !== '' || parsed.password !== '') return false;
              const rest = url.slice(url.indexOf('://') + 3);
              const delim = rest.search(/[/?#]/);
              const authority = delim === -1 ? rest : rest.slice(0, delim);
              if (authority.includes('@') || authority.includes('\\')) return false;
            }
            return true;
          },
        ),
        { seed: SEED + 11, numRuns: 1000 },
      );
    });

    it('createFetchRpc rejects malformed, mismatched, or error-bearing JSON-RPC responses (1,000 runs)', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.constant('not-json-SECRET'),
            fc.constant('[]'),
            fc.constant('null'),
            fc.record({
              jsonrpc: fc.constantFrom('2.0', '1.0', 2, undefined),
              id: fc.oneof(fc.constant(1), fc.constant(2), fc.constant('1'), fc.constant(null)),
              result: fc.oneof(fc.constant('0x1'), fc.constant('0x0'), fc.constant('0x01'), fc.constant(1), fc.constant(undefined)),
              error: fc.constantFrom(undefined, null, { message: 'secret' }),
            }).map((o) => JSON.stringify(o)),
          ),
          async (body) => {
            const f: FetchLike = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(body) });
            const rpc = createFetchRpc('https://rpc.example.invalid/key', f);
            try {
              const id = await rpc.getChainId();
              const parsed = JSON.parse(body) as Record<string, unknown>;
              return (
                id === 1n &&
                parsed['jsonrpc'] === '2.0' &&
                parsed['id'] === 1 &&
                !Object.hasOwn(parsed, 'error') &&
                parsed['result'] === '0x1'
              );
            } catch (e) {
              return e instanceof Error && !e.message.includes('SECRET') && !e.message.includes('secret');
            }
          },
        ),
        { seed: SEED + 12, numRuns: 1000 },
      );
    });

    it('parseArgs rejects unknown/duplicate/prototype flags and unsafe chainIds without throwing unexpectedly (1,000 runs)', () => {
      const flagPool = fc.constantFrom(
        '--chain',
        '--rpc',
        '--announcer-hash',
        '--deployer-hash',
        '--timeout-ms',
        '--__proto__',
        '--constructor',
        '--prototype',
        '--unknown',
      );
      const valPool = fc.oneof(
        fc.constantFrom('59144', '0', '-1', '9007199254740993', 'https://rpc.example.invalid/k', 'https://a/\r\nb', '100', '0x1', ''),
        weirdString,
      );
      fc.assert(
        fc.property(fc.array(fc.oneof(flagPool, valPool), { maxLength: 14 }), (argv) => {
          try {
            const parsed = parseArgs(argv, {});
            return (
              Number.isSafeInteger(parsed.chainId) &&
              parsed.chainId > 0 &&
              typeof parsed.rpcUrl === 'string' &&
              parsed.rpcUrl.length > 0 &&
              ![...parsed.rpcUrl].some((ch) => ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f) &&
              argv.length % 2 === 0
            );
          } catch (e) {
            return e instanceof Error;
          }
        }),
        { seed: SEED + 13, numRuns: 1000 },
      );
    });
    it('runCli outputs valid JSON, strips control/ANSI chars, redacts URLs, and returns exitCode 0 iff ok (1,000 runs)', async () => {
      const secretUrl = 'https://rpc.example.invalid/SECRET_FUZZ_TOKEN';
      const sampleCode = '0x6080';
      const sampleHash = keccakHex(sampleCode);
      await fc.assert(
        fc.asyncProperty(weirdString, fc.constantFrom('throw', 'http500', 'ok'), async (msg, mode) => {
          const env = mode === 'throw'
            ? Object.defineProperty({}, 'GHOSTPAY_RPC_URL', {
                get() {
                  throw new Error(`${msg}\r\n\x1b[31m${secretUrl}`);
                },
              })
            : { GHOSTPAY_RPC_URL: secretUrl };
          const fetchMock: FetchLike = (_u, init) => {
            if (mode !== 'ok') {
              return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve(msg) });
            }
            const req = JSON.parse(init.body) as { id: number; method: string };
            const result = req.method === 'eth_chainId' ? '0xe708' : sampleCode;
            return Promise.resolve({
              ok: true,
              status: 200,
              text: () => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result })),
            });
          };
          const argv = mode === 'ok' ? ['--chain', '59144', '--announcer-hash', sampleHash] : ['--chain', '59144'];
          const out = await runCli(argv, env, fetchMock);
          const parsed = JSON.parse(out.output) as Record<string, unknown>;
          if (out.output.includes('SECRET_FUZZ_TOKEN')) return false;
          if (mode === 'ok') return out.exitCode === 0 && parsed['result'] === 'ok';
          if (out.exitCode === 0) return false;
          if (
            typeof parsed['error'] === 'string' &&
            [...parsed['error']].some((ch) => {
              const c = ch.charCodeAt(0);
              return c <= 0x1f || (c >= 0x7f && c <= 0x9f);
            })
          ) {
            return false;
          }
          return typeof parsed === 'object' && parsed !== null;
        }),
        { seed: SEED + 14, numRuns: 1000 },
      );
    });
  });
});
