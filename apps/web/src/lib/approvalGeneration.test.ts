import { beforeEach, describe, expect, it } from 'vitest';
import type { Address, Hex } from '@ghostpay/chain-adapters';
import { notifyAppLock } from './appLock';
import { clearSession, generateSession } from './session';
import {
  MAX_GENERATIONS,
  approvalGenerationCount,
  approvalGenerationKey,
  clearAllApprovalGenerations,
  clearApprovalGeneration,
  readApprovalGeneration,
  recordApprovalGeneration,
} from './approvalGeneration';

const ACCOUNT = '0xAbCdEf0123456789AbCdEf0123456789AbCdEf01' as Address;
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const SPENDER = '0x1111111111111111111111111111111111111111' as Address;
const DIGEST = `0x${'aB'.repeat(32)}`;
const HASH_A: Hex = `0x${'12'.repeat(32)}`;
const HASH_B: Hex = `0x${'cd'.repeat(32)}`;

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
});

describe('approvalGeneration', () => {
  it('normalizes case and optional 0x prefix for keys and 32-byte revoke hashes', () => {
    const keyUpper = approvalGenerationKey(84532, ACCOUNT, DIGEST, TOKEN, SPENDER);
    const keyBare = approvalGenerationKey(84532, ACCOUNT, 'ab'.repeat(32), TOKEN, SPENDER);
    const keyLower = approvalGenerationKey(
      84532,
      ACCOUNT.toLowerCase() as Address,
      DIGEST.toLowerCase(),
      TOKEN.toLowerCase() as Address,
      SPENDER.toLowerCase() as Address,
    );
    expect(keyUpper).toBe(keyLower);
    expect(keyBare).toBe(keyLower);

    const upperHash: Hex = `0x${'EF'.repeat(32)}`;
    const stored = recordApprovalGeneration(keyUpper, upperHash);
    expect(stored).toBe(`0x${'ef'.repeat(32)}`);
    expect(readApprovalGeneration(keyLower)).toBe(`0x${'ef'.repeat(32)}`);
  });

  it('isolates keys across chain, account, digest, token, and spender', () => {
    const base = approvalGenerationKey(84532, ACCOUNT, DIGEST, TOKEN, SPENDER);
    const otherChain = approvalGenerationKey(11155111, ACCOUNT, DIGEST, TOKEN, SPENDER);
    const otherAccount = approvalGenerationKey(84532, SPENDER, DIGEST, TOKEN, SPENDER);
    const otherDigest = approvalGenerationKey(84532, ACCOUNT, HASH_A, TOKEN, SPENDER);
    const otherToken = approvalGenerationKey(84532, ACCOUNT, DIGEST, SPENDER, SPENDER);
    const otherSpender = approvalGenerationKey(84532, ACCOUNT, DIGEST, TOKEN, ACCOUNT);

    expect(new Set([base, otherChain, otherAccount, otherDigest, otherToken, otherSpender]).size).toBe(6);
  });

  it('rejects malformed keys and revoke hashes', () => {
    const validKey = approvalGenerationKey(84532, ACCOUNT, DIGEST, TOKEN, SPENDER);
    expect(() => approvalGenerationKey(0, ACCOUNT, DIGEST, TOKEN, SPENDER)).toThrow(/chainId/);
    expect(() => approvalGenerationKey(84532, '0x1234', DIGEST, TOKEN, SPENDER)).toThrow(/address/);
    expect(() => approvalGenerationKey(84532, ACCOUNT, '0x1234', TOKEN, SPENDER)).toThrow(/digest/);
    expect(() => recordApprovalGeneration(validKey, '0x1234')).toThrow(/revoke hash/);
    expect(() => recordApprovalGeneration(validKey, `0x${'0'.repeat(63)}z` as Hex)).toThrow(/revoke hash/);
  });

  it('evicts the least recently used entry when exceeding MAX_GENERATIONS', () => {
    const keys: string[] = [];
    for (let i = 0; i <= MAX_GENERATIONS; i += 1) {
      const digest = `0x${i.toString(16).padStart(64, '0')}`;
      const key = approvalGenerationKey(84532, ACCOUNT, digest, TOKEN, SPENDER);
      keys.push(key);
      recordApprovalGeneration(key, `0x${(i + 1).toString(16).padStart(64, '0')}`);
    }
    expect(approvalGenerationCount()).toBe(MAX_GENERATIONS);
    expect(readApprovalGeneration(keys[0]!)).toBeUndefined();
    expect(readApprovalGeneration(keys[1]!)).toBe(`0x${(2).toString(16).padStart(64, '0')}`);

    const extraKey = approvalGenerationKey(84532, ACCOUNT, `0x${'ff'.repeat(32)}`, TOKEN, SPENDER);
    recordApprovalGeneration(extraKey, HASH_B);
    expect(approvalGenerationCount()).toBe(MAX_GENERATIONS);
    expect(readApprovalGeneration(keys[1]!)).toBe(`0x${(2).toString(16).padStart(64, '0')}`);
    expect(readApprovalGeneration(keys[2]!)).toBeUndefined();

    clearApprovalGeneration(extraKey);
    expect(readApprovalGeneration(extraKey)).toBeUndefined();
  });

  it('clears all entries on app lock and session changes', () => {
    const key = approvalGenerationKey(84532, ACCOUNT, DIGEST, TOKEN, SPENDER);
    recordApprovalGeneration(key, HASH_A);
    expect(readApprovalGeneration(key)).toBe(HASH_A);

    notifyAppLock('manual');
    expect(approvalGenerationCount()).toBe(0);
    expect(readApprovalGeneration(key)).toBeUndefined();

    recordApprovalGeneration(key, HASH_A);
    generateSession();
    expect(approvalGenerationCount()).toBe(0);
    expect(readApprovalGeneration(key)).toBeUndefined();

    recordApprovalGeneration(key, HASH_A);
    clearSession();
    expect(approvalGenerationCount()).toBe(0);
    expect(readApprovalGeneration(key)).toBeUndefined();
  });
});
