import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  advancePendingWait,
  assessAccount,
  choosePath,
  classifyAccount,
  createPendingWait,
  evaluateWait,
  parsePendingRef,
  pollPolicy,
  resolvePendingProposal,
  validateMatrix,
} from './compat.js';
import {
  hasUnsafeDisplayChars,
  isAddress,
  isBytes32,
  isHexData,
  isHexQuantity,
  parseSafePositiveChainId,
  parseStrictUint256,
  quantityToBigInt,
  sanitizeDisplayText,
  validateObjectGraph,
  validateSignature,
} from './hex.js';
import {
  advance,
  classifyHwError,
  createSignSession,
  describeTx,
  describeTypedData,
  parseTypedData,
  validateTxRequest,
  type TxSignRequest,
} from './hwsigner.js';
import {
  acceptResponse,
  allowedMethods,
  buildProposal,
  buildRequest,
  CURRENT_DISCLOSURE_VERSION,
  emptyPending,
  isAllowedMethod,
  isSessionExpired,
  parseAccount,
  parseChainId,
  parseOrigin,
  parsePairingUri,
  redactPairingUri,
  relayGate,
  RpcCodes,
  settleSession,
  sweepExpired,
  validateParams,
  type PendingTable,
  type RelaySettings,
  type Session,
} from './wcsession.js';
import { ADDR_A, KEY, SIG, TOKEN, TOPIC } from './fixtures.testutil.js';

const ORIGIN = 'https://pay.example';
const CHAIN = 'eip155:1';
const NOW_SEC = 1_000_000;
const NOW_MS = NOW_SEC * 1000;

function baseSession(): Session {
  const prop = buildProposal(1);
  if (!prop.ok) throw new Error(prop.error);
  const res = settleSession({
    topic: TOPIC,
    origin: ORIGIN,
    requested: prop.value,
    settled: {
      eip155: {
        chains: [CHAIN],
        methods: [...allowedMethods],
        events: ['chainChanged'],
        accounts: [`${CHAIN}:${ADDR_A}`],
      },
    },
    peerUrl: 'https://wallet.example',
    nowSec: NOW_SEC,
    expirySec: NOW_SEC + 3600,
  });
  if (!res.ok) throw new Error(res.error.message);
  return res.value;
}

const hexChar = fc.constantFrom(...'0123456789abcdefABCDEF'.split(''));
const hexString = (minLen: number, maxLen: number) =>
  fc.array(hexChar, { minLength: minLen, maxLength: maxLen }).map((cs) => '0x' + cs.join(''));

describe('Milestone 5 seeded fuzz campaign (>= 51,000 cases, reproducible seeds)', () => {
  it('fuzz 1 (10,000 cases, seed 2026120901): hex validators, low-s signature invariants, and display sanitization', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 200 }), hexString(0, 140), fc.anything({ maxDepth: 3 })),
        (input) => {
          isHexData(input);
          isAddress(input);
          isBytes32(input);
          isHexQuantity(input);
          quantityToBigInt(input);
          const parsedChain = parseSafePositiveChainId(input);
          if (parsedChain !== null) {
            expect(Number.isSafeInteger(parsedChain) && parsedChain > 0).toBe(true);
          }
          const parsedU256 = parseStrictUint256(input);
          if (parsedU256 !== null) {
            expect(parsedU256 >= 0n && parsedU256 < 1n << 256n).toBe(true);
          }
          const sig = validateSignature(input);
          if (sig.ok) {
            expect(sig.value).toMatch(/^0x[0-9a-f]{130}$/);
            // 32-byte key can never pass validateSignature.
            expect(sig.value.length).toBe(132);
          }
          const clean = sanitizeDisplayText(input, 120);
          expect(clean.length).toBeLessThanOrEqual(120);
          expect(hasUnsafeDisplayChars(clean)).toBe(false);
          validateObjectGraph(input, 8, 256);
        },
      ),
      { seed: 2026120901, numRuns: 10_000 },
    );
  });

  it('fuzz 2 (10,000 cases, seed 2026120902): compat classification, SMART-1/2/3 invariants, and PendingRef lifecycle', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 100 }), hexString(0, 60), fc.anything({ maxDepth: 2 })),
        fc.boolean(),
        fc.boolean(),
        fc.oneof(fc.double(), fc.integer({ min: -1000, max: 1_000_000 })),
        fc.constantFrom('txHash', 'safeTxHash', 'userOpHash', 'other', ''),
        (code, permit, native, elapsed, refKind) => {
          const kind = classifyAccount(code);
          const report = assessAccount({
            code,
            ...(typeof code === 'string' ? { rdns: code } : {}),
            matrix: [],
            token: { permit, native },
          });
          // SMART-1: contract or invalid accounts never get permit.
          if (kind === 'contract' || kind === 'invalid') {
            expect(report.path).not.toBe('permit');
            expect(report.poll.timeoutMs).toBeNull();
          }
          expect(choosePath({ isContract: true, tokenPermit: permit })).not.toBe('permit');
          // Corrupted elapsedMs never hangs finite EOA timeout.
          if (!Number.isFinite(elapsed) || elapsed < 0) {
            expect(evaluateWait(pollPolicy(false, 1000), elapsed, { receipt: 'none' })).toBe('timed-out');
          }
          // SMART-3: unresolved safeTxHash/userOpHash can NEVER finalize.
          const ref = parsePendingRef(refKind, '0x' + 'ab'.repeat(32));
          if (ref.ok && ref.value.kind !== 'txHash') {
            const w = createPendingWait({
              kind: ref.value.kind,
              hash: ref.value.hash,
              policy: pollPolicy(true),
              createdAtMs: 1_000,
            });
            if (w.ok) {
              expect(advancePendingWait(w.value, { receipt: 'success' }, 2_000).ok).toBe(false);
              expect(advancePendingWait(w.value, { receipt: 'reverted' }, 2_000).ok).toBe(false);
              expect(resolvePendingProposal(w.value, code, 2_000).ok).toBe(isBytes32(code));
            }
          }
          validateMatrix(code);
        },
      ),
      { seed: 2026120902, numRuns: 10_000 },
    );
  });

  it('fuzz 3 (10,000 cases, seed 2026120903): hwsigner clear-signing hygiene, Permit parsing, and expiry/account safety', () => {
    const baseTx: TxSignRequest = {
      kind: 'transaction',
      chainId: 1,
      to: ADDR_A,
      value: 0n,
      data: '0x',
      nonce: 1,
      gasLimit: 21_000n,
      maxFeePerGas: 20_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    };
    const sess = createSignSession({ id: 'fuzz-s', request: baseTx, nowMs: 10_000, timeoutMs: 10_000 });
    if (!sess.ok) throw new Error(sess.error);

    fc.assert(
      fc.property(
        fc.string({ maxLength: 100 }),
        fc.string({ maxLength: 100 }),
        fc.oneof(fc.string({ maxLength: 80 }), fc.integer(), fc.boolean(), fc.constant(null)),
        fc.oneof(fc.double(), fc.integer({ min: -5_000, max: 50_000 })),
        (name, key, val, clock) => {
          const td = {
            kind: 'typedData' as const,
            chainId: 1,
            typedData: {
              domain: { name, chainId: 1, verifyingContract: TOKEN },
              primaryType: 'Permit',
              types: { Permit: [{ name: 'value', type: 'uint256' }] },
              message: { [key]: val },
            },
          };
          parseTypedData(td);
          const desc = describeTypedData(td);
          if (desc.ok) {
            for (const line of desc.value.lines) {
              expect(hasUnsafeDisplayChars(line.label)).toBe(false);
              expect(hasUnsafeDisplayChars(line.value)).toBe(false);
            }
          }
          const txDesc = describeTx(baseTx, { nativeSymbol: name, tokenSymbol: key });
          if (txDesc.ok) {
            for (const line of txDesc.value.lines) {
              expect(hasUnsafeDisplayChars(line.label)).toBe(false);
              expect(hasUnsafeDisplayChars(line.value)).toBe(false);
            }
          }
          validateTxRequest(val as unknown as TxSignRequest);
          classifyHwError({ code: name, message: key });
          // Any non-safe, rolled-back, or expired clock NEVER produces 'signed'.
          const next = advance(sess.value, { type: 'signature', signature: SIG, from: ADDR_A }, clock, ADDR_A);
          if (!Number.isSafeInteger(clock) || clock < 10_000 || clock >= 20_000) {
            expect(next.status).toBe('expired');
            expect(next.signature).toBeUndefined();
          }
        },
      ),
      { seed: 2026120903, numRuns: 10_000 },
    );
  });

  it('fuzz 4 (10,000 cases, seed 2026120904): wcsession method allowlist, params, responses, and clock boundaries', () => {
    const s = baseSession();
    const first = buildRequest({
      session: s,
      origin: ORIGIN,
      chain: CHAIN,
      method: 'eth_chainId',
      params: [],
      id: 1,
      nowMs: NOW_MS,
      pending: emptyPending,
    });
    if (!first.ok) throw new Error(first.error.message);

    fc.assert(
      fc.property(
        fc.string({ maxLength: 64 }),
        fc.oneof(fc.string({ maxLength: 64 }), fc.constant(ORIGIN)),
        fc.oneof(fc.double(), fc.integer({ min: -100, max: NOW_MS + 10_000_000 })),
        fc.anything({ maxDepth: 2 }),
        (method, origin, clock, resp) => {
          parseChainId(method);
          parseAccount(method);
          parseOrigin(method);
          if (!Number.isFinite(clock) || clock < 0 || clock >= s.expirySec) {
            expect(isSessionExpired(s, clock)).toBe(true);
          }
          const built = buildRequest({
            session: s,
            origin,
            chain: CHAIN,
            method,
            params: [],
            id: 2,
            nowMs: NOW_MS,
            pending: emptyPending,
          });
          // Non-allowlisted methods MUST ALWAYS fail closed; when origin matches, exact code 4200.
          if (!isAllowedMethod(method)) {
            expect(built.ok).toBe(false);
            if (!built.ok && origin === ORIGIN) {
              expect(built.error.code).toBe(RpcCodes.unsupportedMethod);
            }
          }
          // Cross-origin requests ALWAYS fail closed.
          if (origin !== ORIGIN) {
            expect(built.ok).toBe(false);
          }
          validateParams(s, method, 'eth_chainId', resp);
          const acc = acceptResponse({
            session: s,
            topic: TOPIC,
            response: resp,
            pending: first.value.pending,
            nowMs: clock,
          });
          if (!Number.isSafeInteger(clock) || clock < 0) {
            expect(acc.ok).toBe(false);
          }
          if (acc.ok && acc.value.outcome.kind === 'rejected') {
            expect(hasUnsafeDisplayChars(acc.value.outcome.error.message)).toBe(false);
          }
        },
      ),
      { seed: 2026120904, numRuns: 10_000 },
    );
  });

  it('fuzz 5 (10,000 cases, seed 2026120905): pairing URI redaction secrecy & relayGate fail-closed URL validation', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 160 }),
        fc.boolean(),
        fc.oneof(fc.constant(null), fc.integer({ min: -1, max: 3 })),
        fc.string({ maxLength: 64 }),
        (rawUrl, optedIn, disclosureAcked, projectId) => {
          parsePairingUri(rawUrl);
          // Pairing secret redaction must never leak KEY regardless of prefix/casing.
          const uriVariant = `wc:${TOPIC}@2?relay-protocol=irn&sYmKeY=${KEY}&x=${encodeURIComponent(rawUrl.slice(0, 20))}`;
          expect(redactPairingUri(uriVariant)).not.toContain(KEY);

          const settings: RelaySettings = {
            optedIn,
            disclosureAcked,
            relayUrl: rawUrl,
            projectId,
          };
          const gate = relayGate(settings);
          if (gate === 'ok') {
            expect(optedIn).toBe(true);
            expect(disclosureAcked).toBe(CURRENT_DISCLOSURE_VERSION);
            expect(rawUrl.startsWith('wss://')).toBe(true);
            expect(projectId).toMatch(/^[0-9a-f]{32}$/);
          }
        },
      ),
      { seed: 2026120905, numRuns: 10_000 },
    );
  });

  it('fuzz 6 (1,000 model-based command sequences, seed 2026120906): wcsession pending-table state machine parity', () => {
    const session = baseSession();
    interface Model {
      pending: Map<number, number>; // id -> expiresAtMs
      nowMs: number;
    }
    interface Real {
      pending: PendingTable;
    }

    class SendCmd implements fc.Command<Model, Real> {
      constructor(readonly id: number, readonly ttlMs: number) {}
      check(): boolean {
        return true;
      }
      run(m: Model, r: Real): void {
        const res = buildRequest({
          session,
          origin: ORIGIN,
          chain: CHAIN,
          method: 'eth_chainId',
          params: [],
          id: this.id,
          nowMs: m.nowMs,
          pending: r.pending,
          ttlMs: this.ttlMs,
        });
        const expectedOk =
          Math.floor(m.nowMs / 1000) < session.expirySec &&
          m.pending.size < 64 &&
          this.id > 0 &&
          !m.pending.has(this.id) &&
          this.ttlMs > 0;
        expect(res.ok).toBe(expectedOk);
        if (res.ok) {
          r.pending = res.value.pending;
          m.pending.set(this.id, Math.min(m.nowMs + this.ttlMs, session.expirySec * 1000));
        }
        expect(r.pending.size).toBe(m.pending.size);
      }
      toString(): string {
        return `Send(${this.id},${this.ttlMs})`;
      }
    }

    class RespondCmd implements fc.Command<Model, Real> {
      constructor(readonly id: number, readonly badChain: boolean) {}
      check(): boolean {
        return true;
      }
      run(m: Model, r: Real): void {
        const res = acceptResponse({
          session,
          topic: TOPIC,
          response: { id: this.id, result: this.badChain ? '0x89' : '0x1' },
          pending: r.pending,
          nowMs: m.nowMs,
        });
        const exp = m.pending.get(this.id);
        if (exp === undefined) {
          expect(res.ok).toBe(false);
        } else if (m.nowMs >= exp) {
          expect(res.ok && res.value.outcome.kind === 'expired').toBe(true);
          if (res.ok) r.pending = res.value.pending;
          m.pending.delete(this.id);
        } else if (this.badChain) {
          expect(res.ok).toBe(false);
        } else {
          expect(res.ok && res.value.outcome.kind === 'result').toBe(true);
          if (res.ok) r.pending = res.value.pending;
          m.pending.delete(this.id);
        }
        expect(r.pending.size).toBe(m.pending.size);
      }
      toString(): string {
        return `Respond(${this.id},${this.badChain})`;
      }
    }

    class TickSweepCmd implements fc.Command<Model, Real> {
      constructor(readonly deltaMs: number) {}
      check(): boolean {
        return true;
      }
      run(m: Model, r: Real): void {
        m.nowMs += this.deltaMs;
        const swept = sweepExpired(r.pending, m.nowMs);
        r.pending = swept.pending;
        const expectedExpired: number[] = [];
        for (const [id, exp] of [...m.pending.entries()]) {
          if (m.nowMs >= exp) {
            expectedExpired.push(id);
            m.pending.delete(id);
          }
        }
        expect([...swept.expired].sort((a, b) => a - b)).toEqual(expectedExpired.sort((a, b) => a - b));
        expect(r.pending.size).toBe(m.pending.size);
      }
      toString(): string {
        return `TickSweep(${this.deltaMs})`;
      }
    }

    const cmds = fc.commands(
      [
        fc.tuple(fc.integer({ min: 1, max: 80 }), fc.integer({ min: 100, max: 5_000 })).map(([id, ttl]) => new SendCmd(id, ttl)),
        fc.tuple(fc.integer({ min: 1, max: 80 }), fc.boolean()).map(([id, bad]) => new RespondCmd(id, bad)),
        fc.integer({ min: 0, max: 6_000 }).map((d) => new TickSweepCmd(d)),
      ],
      { maxCommands: 40 },
    );

    fc.assert(
      fc.property(cmds, (seq) => {
        fc.modelRun(() => ({ model: { pending: new Map(), nowMs: NOW_MS }, real: { pending: emptyPending } }), seq);
      }),
      { seed: 2026120906, numRuns: 1_000 },
    );
  });
});
