import { UserFacingError } from './errors';
import type { ScanWorkerLike } from './scanClient';

/**
 * Creates the real dedicated scanner worker (Vite bundles it as a same-origin file; CSP worker-src 'self').
 * A browser or policy that refuses the worker (no `Worker`, a `SecurityError`, no module-worker support) gets one fixed,
 * localized message in place of the generic failure. The browser's own error text is dropped, not kept or shown.
 */
export function createBrowserScanWorker(): ScanWorkerLike {
  try {
    return new Worker(new URL('./scanner.worker.ts', import.meta.url), { type: 'module' }) as unknown as ScanWorkerLike;
  } catch {
    throw new UserFacingError({ key: 'torCompat.worker.unavailable' });
  }
}

// i18n-use: torCompat.worker.unavailable
