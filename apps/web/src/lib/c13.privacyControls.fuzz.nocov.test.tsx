// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyAppLock } from './appLock';
import { checkDestinationReuse, isOwnOneTimeAddress, type DestinationNotice } from './destinationReuse';
import { DOWNLOAD_NAMES, neutralDownloadName } from './downloadNames';
import {
  InvoicePreviewRetention,
  RETENTION_POLICIES,
  RETENTION_REGISTRIES,
  isRetentionScope,
  readRetentionDelay,
  writeRetentionDelay,
  type RetentionDelay,
  type RetentionScope,
} from './metadataRetention';
import { usePresentationRetention } from './useInvoicePreviewRetention';
import { usePrintTarget } from './usePrintTarget';

const VALID_NOTICES = new Set<DestinationNotice | undefined>([
  undefined,
  'same-invoice',
  'different-invoice',
  'repeat-sweep',
  'other-profile-sweep',
  'unavailable',
]);

const EXPECTED_DOWNLOADS = new Set<string>([
  ...DOWNLOAD_NAMES,
  'export.json',
  'export.svg',
  'export.gpa',
  'export.txt',
  'export.csv',
  'export.pdf',
  'export.png',
  'export.zip',
  'export.bin',
]);

const VALID_DELAYS = new Set<RetentionDelay>([0, 300_000, 900_000, 3_600_000]);
const VALID_ADDRESS = '0x1111111111111111111111111111111111111111';
const ALT_ADDRESS = '0x2222222222222222222222222222222222222222';
const REUSE_KEY = 'ghostpay.destination-review.v1';

afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('C13 110k nocov fuzz campaigns', () => {
  it('campaign 1 (seed 2026120850, 25k): destinationReuse strict storage & array safety', () => {
    const salt = 'a'.repeat(32);
    const entryA = `${'1'.repeat(64)}.${'2'.repeat(64)}`;
    fc.assert(
      fc.property(
        fc.constantFrom<'corrupt' | 'proto' | 'dup' | 'oversized' | 'dropWrite' | 'truncateWrite' | 'clean'>(
          'corrupt',
          'proto',
          'dup',
          'oversized',
          'dropWrite',
          'truncateWrite',
          'clean',
        ),
        fc.boolean(),
        fc.string({ maxLength: 64 }),
        fc.oneof(
          fc.constant<unknown>(null),
          fc.constant<unknown>({}),
          fc.array(fc.oneof(fc.constant(VALID_ADDRESS), fc.constant(ALT_ADDRESS), fc.string({ maxLength: 48 })), { maxLength: 4 }),
        ),
        (mode, remember, digestTail, ownAddresses) => {
          vi.restoreAllMocks();
          window.sessionStorage.clear();
          const digest = digestTail.replace(/[^0-9a-f]/g, 'a').padEnd(64, '0').slice(0, 64);

          if (mode === 'corrupt') {
            window.sessionStorage.setItem(REUSE_KEY, '{bad-json');
          } else if (mode === 'proto') {
            window.sessionStorage.setItem(REUSE_KEY, `{"salt":"${salt}","entries":[],"__proto__":{"p":1}}`);
          } else if (mode === 'dup') {
            window.sessionStorage.setItem(REUSE_KEY, JSON.stringify({ salt, entries: [entryA, entryA] }));
          } else if (mode === 'oversized') {
            window.sessionStorage.setItem(REUSE_KEY, `{"salt":"${salt}","entries":[],"n":"${'é'.repeat(9200)}"}`);
          } else if (mode === 'dropWrite') {
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {});
          } else if (mode === 'truncateWrite') {
            const mem = new Map<string, string>();
            vi.spyOn(Storage.prototype, 'getItem').mockImplementation((k) => mem.get(k) ?? null);
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation((k, v) => {
              mem.set(k, v.slice(0, 10));
            });
          }

          const notice = checkDestinationReuse(
            { kind: 'invoice', payer: ALT_ADDRESS, invoiceDigest: digest },
            11155111,
            VALID_ADDRESS,
            remember,
          );
          expect(VALID_NOTICES.has(notice)).toBe(true);
          if (mode === 'corrupt' || mode === 'proto' || mode === 'dup' || mode === 'oversized') {
            expect(notice).toBe('unavailable');
          }
          if ((mode === 'dropWrite' || mode === 'truncateWrite') && remember) {
            expect(notice).toBe('unavailable');
          }

          const own = isOwnOneTimeAddress(VALID_ADDRESS, ownAddresses as readonly string[]);
          expect(typeof own).toBe('boolean');
        },
      ),
      { seed: 2026120850, numRuns: 25_000 },
    );
  }, 60_000);

  it('campaign 2 (seed 2026120851, 25k): metadataRetention scope & UTF-8 policy boundaries', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant<unknown>('invoice'),
          fc.constant<unknown>('proof'),
          fc.constant<unknown>('toString'),
          fc.constant<unknown>('constructor'),
          fc.constant<unknown>('__proto__'),
          fc.string({ maxLength: 24 }),
        ),
        fc.oneof(
          fc.constant<unknown>(0),
          fc.constant<unknown>(300_000),
          fc.constant<unknown>(900_000),
          fc.constant<unknown>(3_600_000),
          fc.integer(),
          fc.string({ maxLength: 16 }),
        ),
        fc.string({ maxLength: 180 }),
        (scope, delay, rawPayload) => {
          const validScope = isRetentionScope(scope);
          expect(validScope).toBe(scope === 'invoice' || scope === 'proof');

          const mem = new Map<string, string>();
          const storage = {
            getItem: (k: string): string | null => mem.get(k) ?? null,
            setItem: (k: string, v: string): void => {
              mem.set(k, v);
            },
          };

          const written = writeRetentionDelay(
            delay as RetentionDelay,
            storage,
            scope as RetentionScope,
          );
          if (!validScope || !VALID_DELAYS.has(delay as RetentionDelay)) {
            expect(written).toBe(false);
          } else {
            expect(written).toBe(true);
            expect(readRetentionDelay(storage, scope)).toBe(delay);
          }

          const policyKey = validScope ? RETENTION_POLICIES[scope].key : 'ghostpay.invoice-preview-retention.v1';
          mem.set(policyKey, rawPayload);
          const parsed = readRetentionDelay(storage, scope as RetentionScope);
          expect(VALID_DELAYS.has(parsed)).toBe(true);
        },
      ),
      { seed: 2026120851, numRuns: 25_000 },
    );
  }, 60_000);

  it('campaign 3 (seed 2026120852, 25k): InvoicePreviewRetention state machine & observer invariants', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            op: fc.constantFrom<'reg' | 'regFail' | 'preview' | 'confirm' | 'expire' | 'unreg' | 'badSub'>(
              'reg',
              'regFail',
              'preview',
              'confirm',
              'expire',
              'unreg',
              'badSub',
            ),
            createdAt: fc.integer({ min: 0, max: 5_000_000 }),
            delay: fc.constantFrom<RetentionDelay>(0, 300_000, 900_000, 3_600_000),
            nowOffset: fc.integer({ min: 0, max: 4_000_000 }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (steps) => {
          const registry = new InvoicePreviewRetention();
          let revChanges = 0;
          const stop = registry.subscribe(() => {
            revChanges++;
          });
          const unregs: Array<() => void> = [];
          let lastPreview = registry.preview();

          for (const step of steps) {
            if (step.op === 'reg' || step.op === 'regFail') {
              try {
                const u = registry.register(() => {
                  if (step.op === 'regFail') throw new Error('clear err');
                }, step.createdAt);
                unregs.push(u);
              } catch {
                // Capacity limit (32) or invalid arg is expected to fail closed.
              }
            } else if (step.op === 'preview') {
              lastPreview = registry.preview();
              expect(lastPreview.count).toBeLessThanOrEqual(32);
            } else if (step.op === 'confirm') {
              const revBefore = revChanges;
              const res = registry.confirm(lastPreview);
              if (res.kind === 'cleared' && res.count === 0) {
                expect(revChanges).toBe(revBefore);
              }
            } else if (step.op === 'expire') {
              const cleared = registry.expire(step.delay, step.createdAt + step.nowOffset);
              expect(cleared).toBeGreaterThanOrEqual(0);
            } else if (step.op === 'unreg') {
              const u = unregs.pop();
              u?.();
            } else {
              const u = registry.subscribe(null as unknown as () => void);
              u();
            }
          }

          stop();
          expect(registry.preview().count).toBeLessThanOrEqual(32);
        },
      ),
      { seed: 2026120852, numRuns: 25_000 },
    );
  }, 60_000);

  it('campaign 4 (seed 2026120853, 10k): usePrintTarget lifecycle, invalid callbacks & revocation', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const printDescriptor = Object.getOwnPropertyDescriptor(window, 'print');
    const { result, unmount } = renderHook(() => usePrintTarget());
    act(() => {
      result.current.printRef(target);
    });

    try {
      fc.assert(
        fc.property(
          fc.constantFrom<'validPrint' | 'throwingPrint' | 'missingPrint'>('validPrint', 'throwingPrint', 'missingPrint'),
          fc.constantFrom<'fn' | 'throwingFn' | 'undefined' | 'invalidType'>('fn', 'throwingFn', 'undefined', 'invalidType'),
          fc.constantFrom<'afterprint' | 'pagehide' | 'lockIdle' | 'lockManual' | 'none'>(
            'afterprint',
            'pagehide',
            'lockIdle',
            'lockManual',
            'none',
          ),
          (printMode, cbMode, revokeMode) => {
            if (printMode === 'missingPrint') {
              Object.defineProperty(window, 'print', { configurable: true, writable: true, value: undefined });
            } else if (printMode === 'throwingPrint') {
              Object.defineProperty(window, 'print', {
                configurable: true,
                writable: true,
                value: () => {
                  throw new Error('print blocked');
                },
              });
            } else {
              Object.defineProperty(window, 'print', { configurable: true, writable: true, value: () => {} });
            }

            const cb =
              cbMode === 'fn'
                ? () => {}
                : cbMode === 'throwingFn'
                  ? () => {
                      throw new Error('cb error');
                    }
                  : cbMode === 'undefined'
                    ? undefined
                    : ('invalid' as unknown as () => void);

            if (cbMode === 'invalidType') {
              expect(() => result.current.print(cb)).toThrow(TypeError);
            } else if (printMode === 'throwingPrint') {
              expect(() => result.current.print(cb)).toThrow('print blocked');
              expect(target.hasAttribute('data-print-target')).toBe(false);
            } else {
              result.current.print(cb);
              if (printMode === 'missingPrint') {
                expect(target.hasAttribute('data-print-target')).toBe(false);
              }
            }

            if (revokeMode === 'afterprint') {
              window.dispatchEvent(new Event('afterprint'));
            } else if (revokeMode === 'pagehide') {
              window.dispatchEvent(new Event('pagehide'));
            } else if (revokeMode === 'lockIdle') {
              notifyAppLock('idle');
            } else if (revokeMode === 'lockManual') {
              notifyAppLock('manual');
            } else {
              window.dispatchEvent(new Event('afterprint'));
            }
            expect(target.hasAttribute('data-print-target')).toBe(false);
          },
        ),
        { seed: 2026120853, numRuns: 10_000 },
      );
    } finally {
      unmount();
      target.remove();
      if (printDescriptor) {
        Object.defineProperty(window, 'print', printDescriptor);
      } else {
        delete (window as unknown as { print?: unknown }).print;
      }
    }
  }, 60_000);

  it('campaign 5 (seed 2026120854, 24k): neutralDownloadName bounded allowlist outputs', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 160 }),
          fc.constantFrom(...DOWNLOAD_NAMES),
          fc.constantFrom<unknown>(null, undefined, 42, { name: 'secret.json' }),
          fc.integer({ min: 0, max: 3 }).map((n) => `${'sub.'.repeat(n * 250)}${['json', 'exe', 'txt', 'svg'][n]}`),
        ),
        (requested) => {
          const out = neutralDownloadName(requested);
          expect(EXPECTED_DOWNLOADS.has(out)).toBe(true);
        },
      ),
      { seed: 2026120854, numRuns: 24_000 },
    );
  }, 60_000);

  it('campaign 6 (seed 2026120855, 1k): usePresentationRetention scope & clear isolation', () => {
    const baseInvoice = RETENTION_REGISTRIES.invoice.preview().count;
    const baseProof = RETENTION_REGISTRIES.proof.preview().count;
    const idA = {};
    const idB = {};

    const initialProps: { id: object | undefined; clear: (() => void) | null; scope: RetentionScope } = {
      id: undefined,
      clear: () => {},
      scope: 'invoice',
    };
    const { rerender, unmount } = renderHook(
      (props: { id: object | undefined; clear: (() => void) | null; scope: RetentionScope }) => {
        usePresentationRetention(props.id, props.clear as unknown as () => void, props.scope);
      },
      { initialProps },
    );

    try {
      fc.assert(
        fc.property(
          fc.constantFrom<object | undefined>(undefined, idA, idB),
          fc.constantFrom<(() => void) | null>(null, () => {}),
          fc.constantFrom<RetentionScope>('invoice', 'proof', 'toString' as unknown as RetentionScope),
          (id, clear, scope) => {
            rerender({ id, clear, scope });
            const invoiceCount = RETENTION_REGISTRIES.invoice.preview().count;
            const proofCount = RETENTION_REGISTRIES.proof.preview().count;
            if (id !== undefined && typeof clear === 'function' && scope === 'invoice') {
              expect(invoiceCount).toBe(baseInvoice + 1);
              expect(proofCount).toBe(baseProof);
            } else if (id !== undefined && typeof clear === 'function' && scope === 'proof') {
              expect(invoiceCount).toBe(baseInvoice);
              expect(proofCount).toBe(baseProof + 1);
            } else {
              expect(invoiceCount).toBe(baseInvoice);
              expect(proofCount).toBe(baseProof);
            }
          },
        ),
        { seed: 2026120855, numRuns: 1_000 },
      );
    } finally {
      unmount();
      expect(RETENTION_REGISTRIES.invoice.preview().count).toBe(baseInvoice);
      expect(RETENTION_REGISTRIES.proof.preview().count).toBe(baseProof);
    }
  }, 60_000);
});
