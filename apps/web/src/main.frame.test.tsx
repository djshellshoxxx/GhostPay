// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Audit M-2 / SEC-18: on a header-less host (GitHub Pages) a framed page must not mount the app. main.tsx renders only
// the plain refusal notice; the top-level page still mounts the app.
const rendered: unknown[] = [];
vi.mock('react-dom/client', () => ({
  createRoot: () => ({ render: (node: unknown) => { rendered.push(node); }, unmount: () => undefined }),
}));
vi.mock('./App', () => ({ App: () => null }));
const services = vi.fn(() => ({}));
vi.mock('./lib/defaultServices', () => ({ createDefaultServices: services }));

const realTop = Object.getOwnPropertyDescriptor(window, 'top');

describe('main.tsx frame guard', () => {
  beforeEach(() => {
    vi.resetModules();
    rendered.length = 0;
    services.mockClear();
    const root = document.createElement('div');
    root.id = 'root';
    document.body.replaceChildren(root);
  });
  afterEach(() => {
    if (realTop !== undefined) Object.defineProperty(window, 'top', realTop);
  });

  it('mounts the app at top level', async () => {
    await import('./main');
    expect(rendered).toHaveLength(1);
    expect(services).toHaveBeenCalledTimes(1);
  });

  it('refuses to mount anything when framed by another site', async () => {
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) });
    await import('./main');
    expect(rendered).toHaveLength(0);
    expect(services).not.toHaveBeenCalled();
    const root = document.getElementById('root');
    expect(root?.textContent).toContain('Open GhostPay in its own tab');
    expect(root?.querySelectorAll('button, input, select, textarea, form')).toHaveLength(0);
  });

  it('fails closed when top cannot be read', async () => {
    Object.defineProperty(window, 'top', { configurable: true, get: (): never => { throw new DOMException('blocked', 'SecurityError'); } });
    await import('./main');
    expect(rendered).toHaveLength(0);
    expect(services).not.toHaveBeenCalled();
  });
});
