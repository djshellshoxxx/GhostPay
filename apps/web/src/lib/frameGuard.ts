/**
 * Whole-app frame guard for header-less static hosts (audit M-2, SEC-18). GitHub Pages applies only the `<meta>` CSP, and
 * browsers ignore `frame-ancestors` there, so nothing stops another site from framing the page and overlaying a click
 * (clickjacking). Header-capable hosts send `frame-ancestors 'none'` (public/_headers) and are covered twice.
 *
 * When the document is framed outside the explicit embed build, main.tsx renders only a plain notice: no app shell,
 * no services, no wallet, key, payment, scan, sweep or settings controls. Fails closed: an unreadable `window.top`
 * counts as framed. This is a page-side mitigation, not a header; a browser that disables scripts sees the static
 * no-script help instead.
 *
 * The notice is fixed English text, like the other critical security disclosures (src/i18n/securityKeys.ts): it must
 * render before, and without, any catalog.
 *
 * Salvaged-from: 84b1e9c3 (PR #836, from 595da5e5 PR #209): `isFramed` and the embed rule. The per-view refusal there
 * is replaced by a whole-app refusal, because the Pay view also holds payment controls.
 */

/** The parts of `window` the frame check reads. */
export interface FrameWindow {
  readonly self: unknown;
  readonly top: unknown;
}

/** True when this document is not the top-level browsing context. Fails closed: an unreadable `top` counts as framed. */
export function isFramed(win: FrameWindow): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}

/**
 * The explicit iframe embed mode (src/lib/embedHost.ts): full profile only, opted in at build time with
 * VITE_EMBED_IFRAME=1 for a header-capable host that sends a `frame-ancestors` allowlist (public/_headers embed rules).
 * Lean and Pages builds never embed: build-pages.sh builds with `env -i`.
 */
export function embedModeEnabled(env: Readonly<Record<string, unknown>>, profile: 'full' | 'lean'): boolean {
  return profile === 'full' && env['VITE_EMBED_IFRAME'] === '1';
}

/** Whether the app must be replaced by the refusal notice. */
export function frameRefusesApp(win: FrameWindow, embedMode: boolean): boolean {
  return !embedMode && isFramed(win);
}

export const FRAME_REFUSAL = Object.freeze({
  title: 'Open GhostPay in its own tab',
  body: 'This page is shown inside another site. GhostPay does not run here, because the other site could cover its buttons and trick a click. No keys, invoices, payments or settings are available in this frame.',
  action: 'Open GhostPay in a new tab',
});

/**
 * Replaces `root`'s content with the plain refusal notice. Text only (no HTML parsing). The link is the app root
 * without the current query or fragment, so an invoice link is never handed to the new tab.
 */
export function renderFrameRefusal(root: HTMLElement): void {
  const doc = root.ownerDocument;
  const box = doc.createElement('div');
  box.className = 'notice notice-warn';
  box.setAttribute('role', 'alert');
  const title = doc.createElement('strong');
  title.textContent = FRAME_REFUSAL.title;
  const body = doc.createElement('p');
  body.textContent = FRAME_REFUSAL.body;
  const link = doc.createElement('a');
  link.href = './';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = FRAME_REFUSAL.action;
  box.append(title, body, link);
  root.replaceChildren(box);
}
