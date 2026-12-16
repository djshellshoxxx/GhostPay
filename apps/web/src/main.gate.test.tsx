// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

// The payment backup gate is installed once, before anything renders, so no payment can start without it.
const order: string[] = [];
vi.mock('react-dom/client', () => ({
  createRoot: () => ({ render: () => { order.push('render'); }, unmount: () => undefined }),
}));
vi.mock('./App', () => ({ App: () => null }));
vi.mock('./lib/journalBackup/installGate', () => ({ installPaymentBackupGate: () => { order.push('install'); return () => undefined; } }));

beforeEach(() => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.replaceChildren(root);
});

it('installs the payment backup gate exactly once, before the first render', async () => {
  await import('./main');
  expect(order).toEqual(['install', 'render']);
});
