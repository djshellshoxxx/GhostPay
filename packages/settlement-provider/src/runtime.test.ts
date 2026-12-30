import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import { RUNTIME_FEATURES, RUNTIME_PROFILES, assertRuntime, detectRuntime, explainMissing, type RuntimeGlobals } from './runtime.js';

const WASM_HEADER_OK = { validate: (b: Uint8Array) => b.length === 8 && b[0] === 0 && b[1] === 0x61 };
const FULL: RuntimeGlobals = {
  BigInt, crypto: globalThis.crypto, WebAssembly: WASM_HEADER_OK, Worker: function Worker() {}, SharedArrayBuffer,
  crossOriginIsolated: true, indexedDB: { open: () => undefined },
};

describe('runtime detection', () => {
  it('detects every feature from injected globals', () => {
    expect(detectRuntime(FULL)).toEqual(Object.fromEntries(RUNTIME_FEATURES.map((f) => [f, true])));
    expect(Object.values(detectRuntime({})).every((v) => !v)).toBe(true);
  });

  it('treats a WebAssembly object that refuses to validate, or throws, as disabled', () => {
    expect(detectRuntime({ ...FULL, WebAssembly: { validate: () => false } }).webassembly).toBe(false);
    expect(detectRuntime({ ...FULL, WebAssembly: { validate: () => { throw new Error('disabled'); } } }).webassembly).toBe(false);
    expect(detectRuntime({ ...FULL, WebAssembly: {} }).webassembly).toBe(false);
  });

  it('survives throwing getters (e.g. storage access denied) and fails closed', () => {
    const hostile = Object.defineProperty({ ...FULL }, 'indexedDB', { get() { throw new Error('SecurityError'); } });
    expect(detectRuntime(hostile).indexeddb).toBe(false);
    expect(detectRuntime({ ...FULL, crossOriginIsolated: 'true' })['cross-origin-isolated']).toBe(false);
    expect(detectRuntime({ ...FULL, crypto: { getRandomValues: 1, subtle: {} } })['crypto-subtle']).toBe(false);
  });

  it('defaults to globalThis (Node test runtime has BigInt and WebCrypto)', () => {
    const r = detectRuntime();
    expect(r.bigint && r['crypto-random'] && r['crypto-subtle']).toBe(true);
  });

  it('Tor-Browser-safer-like profile (WASM disabled) fails closed for a WASM prover with an explanation', () => {
    const report = detectRuntime(RUNTIME_PROFILES['tor-browser-safer-like']);
    expect(report.webassembly).toBe(false);
    try {
      assertRuntime(['bigint', 'crypto-subtle', 'webassembly'], report);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SettlementError);
      expect((e as SettlementError).code).toBe('RUNTIME_UNSUPPORTED');
      expect((e as SettlementError).message).toContain('webassembly');
    }
    expect(explainMissing(['webassembly'], report)[0]).toMatch(/WebAssembly is unavailable or disabled/);
  });

  it('static-hosting-like profile has WASM but no cross-origin isolation', () => {
    const report = detectRuntime(RUNTIME_PROFILES['static-hosting-like']);
    expect(report.webassembly).toBe(true);
    expect(report['shared-array-buffer'] || report['cross-origin-isolated']).toBe(false);
    expect(() => assertRuntime(['webassembly', 'web-worker', 'indexeddb'], report)).not.toThrow();
    expect(() => assertRuntime(['cross-origin-isolated'], report)).toThrow(SettlementError);
  });

  it('refuses unknown feature names and malformed reports', () => {
    expect(() => assertRuntime(['quantum' as never], detectRuntime(FULL))).toThrow(SettlementError);
    expect(() => assertRuntime(['bigint'], {} as never)).toThrow(SettlementError);
    expect(() => assertRuntime('bigint' as never, detectRuntime(FULL))).toThrow(SettlementError);
  });
});
