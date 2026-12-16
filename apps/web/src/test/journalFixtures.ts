import type { WalletAttempt } from '../lib/duplicateAttemptJournal';

/** Synthetic fixtures only: no real address, hash or key. */
export const hex = (digit: string, length: number): string => digit.repeat(length);
export const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const hash = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
export const account = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;

export function unknownAttempt(n: number, overrides: Partial<WalletAttempt> = {}): WalletAttempt {
  return { id: uuid(n), key: hash(1000 + n), chainId: 11155111, account: account(1), kind: 'payment', createdAt: 1_700_000_000_000 + n, status: 'unknown', ...overrides };
}

export function submittedAttempt(n: number, overrides: Partial<WalletAttempt> = {}): WalletAttempt {
  return { ...unknownAttempt(n), status: 'submitted', hash: hash(2000 + n), ...overrides };
}

/** An in-memory `Storage` subset for tests. */
export function memoryStorage(initial: Readonly<Record<string, string>> = {}): Storage & { readonly data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get length() { return data.size; },
    clear: () => { data.clear(); },
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => { data.delete(key); },
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}
