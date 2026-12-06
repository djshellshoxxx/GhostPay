// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { FRAME_REFUSAL, embedModeEnabled, frameRefusesApp, isFramed, renderFrameRefusal } from './frameGuard';

afterEach(() => { document.body.replaceChildren(); });

// Audit M-2 / SEC-18: GitHub Pages cannot send frame-ancestors; the page itself refuses to run when framed.
describe('frame guard', () => {
  it('detects a real framed browsing context (jsdom iframe) and the top-level one', () => {
    expect(isFramed(window)).toBe(false);
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const inner = frame.contentWindow;
    expect(inner).not.toBeNull();
    if (inner !== null) {
      expect(isFramed(inner)).toBe(true);
      expect(frameRefusesApp(inner, false)).toBe(true);
      expect(frameRefusesApp(inner, true)).toBe(false);
    }
    expect(frameRefusesApp(window, false)).toBe(false);
  });

  it('fails closed when top cannot be read', () => {
    const hostile = { self: {}, get top(): unknown { throw new DOMException('blocked', 'SecurityError'); } };
    expect(isFramed(hostile)).toBe(true);
    expect(frameRefusesApp(hostile, false)).toBe(true);
  });

  it('embed mode needs the full profile and the exact build flag', () => {
    expect(embedModeEnabled({ VITE_EMBED_IFRAME: '1' }, 'full')).toBe(true);
    expect(embedModeEnabled({ VITE_EMBED_IFRAME: '1' }, 'lean')).toBe(false);
    expect(embedModeEnabled({}, 'full')).toBe(false);
    expect(embedModeEnabled({ VITE_EMBED_IFRAME: 'true' }, 'full')).toBe(false);
    expect(embedModeEnabled({ VITE_EMBED_IFRAME: 1 }, 'full')).toBe(false);
  });

  it('renders only a text notice with a fragment-free new-tab link and no controls', () => {
    const root = document.createElement('div');
    root.innerHTML = '<button>Pay</button><input>';
    document.body.append(root);
    renderFrameRefusal(root);
    expect(root.textContent).toContain(FRAME_REFUSAL.title);
    expect(root.querySelectorAll('button, input, select, textarea, form, iframe')).toHaveLength(0);
    const links = root.querySelectorAll('a');
    expect(links).toHaveLength(1);
    const link = links[0]!;
    expect(link.getAttribute('href')).toBe('./');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
  });
});
