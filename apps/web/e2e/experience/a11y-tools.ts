import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { expect, type Page } from '@playwright/test';
import type { AxeResults, NodeResult, RunOptions } from 'axe-core';

/*
 * Measuring tools for a11y.exp.ts. axe runs with every default rule plus the WCAG 2.2 target-size rule, which axe ships
 * disabled. Nothing is excluded and every violation counts, whatever its impact. The rest measures what axe cannot see.
 */
const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

/** The nine lean routes by their language-independent id (nav buttons carry data-view). */
export const VIEWS = ['home', 'seller', 'create', 'pay', 'scan', 'sweep', 'registry', 'settings', 'about'] as const;
export type View = (typeof VIEWS)[number];

export interface AxeFinding { readonly id: string; readonly impact: string; readonly target: string; readonly html: string; readonly why: string }

const why = (node: NodeResult): string => [...node.any, ...node.all, ...node.none].map((c) => c.message).join(' | ');
const flatten = (rules: AxeResults['violations']): AxeFinding[] => rules.flatMap((rule) => rule.nodes.map((node) => (
  { id: rule.id, impact: rule.impact ?? 'none', target: node.target.join(' '), html: node.html.slice(0, 160), why: why(node).slice(0, 300) })));

/** Set EXPERIENCE_A11Y_LOG to keep every violation and every "incomplete" node of a run for manual review. */
function record(entry: Readonly<Record<string, unknown>>): void {
  const file = process.env['EXPERIENCE_A11Y_LOG'];
  if (file === undefined) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

export async function axe(page: Page, state: string): Promise<{ violations: AxeFinding[]; incomplete: AxeFinding[] }> {
  if (!await page.evaluate(() => 'axe' in window)) await page.evaluate(AXE_SOURCE);
  const options: RunOptions = { rules: { 'target-size': { enabled: true } } };
  const result = await page.evaluate((o) => (window as unknown as { axe: { run: (d: Document, o: unknown) => Promise<AxeResults> } }).axe.run(document, o), options);
  expect(result.passes.length, `${state}: axe evaluated the page`).toBeGreaterThan(0);
  expect([...result.passes, ...result.violations, ...result.incomplete, ...result.inapplicable].map((r) => r.id), `${state}: target-size ran`).toContain('target-size');
  const found = { violations: flatten(result.violations), incomplete: flatten(result.incomplete) };
  record({ engine: page.context().browser()?.browserType().name(), width: page.viewportSize()?.width, state, axe: result.testEngine.version, ...found });
  return found;
}

/**
 * The GitHub Pages banner stands outside every landmark on every page and in every state, and its link also makes axe
 * stop recognising the skip link. The "landmarks" test asserts that defect once; here only those two nodes are set
 * aside, so the state under test is what decides.
 */
const mirrorBanner = (f: AxeFinding): boolean => f.id === 'region' && (f.target === '#gp-pages-mirror' || f.target === '.skip');

/** Reported as soft failures, so one broken state does not hide the next. */
export async function axeClean(page: Page, state: string): Promise<void> {
  const { violations } = await axe(page, state);
  expect.soft(violations.filter((v) => !mirrorBanner(v)), `${state}: axe violations`).toEqual([]);
}

export async function openView(page: Page, view: View): Promise<void> {
  const button = page.locator(`nav button[data-view="${view}"]`);
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('main .view-loading')).toHaveCount(0);
  await expect(page.locator('main h2').first()).toBeVisible();
}

/** Every closed disclosure in main, opened. */
export async function openDisclosures(page: Page): Promise<void> {
  await page.evaluate(() => { for (const d of document.querySelectorAll('details')) d.open = true; });
}

/** Adds author styles without touching the page's CSP: constructed sheets are allowed, inline <style> is not. */
export async function addStyles(page: Page, css: string): Promise<void> {
  await page.evaluate((text) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, css);
}

/** WCAG 1.4.12: the author styles must survive these values without loss of content. */
export const TEXT_SPACING = '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-block-end: 2em !important; }';

/** Text cut off by its own box: content that is neither visible nor reachable by scrolling. */
export function clippedText(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const e of document.querySelectorAll<HTMLElement>('body *')) {
      if (!e.checkVisibility() || e.closest('.sr-only, svg, .skip') !== null || (e.textContent ?? '').trim() === '' || e.tagName === 'OPTION') continue;
      const s = getComputedStyle(e);
      const hides = (v: string): boolean => v === 'hidden' || v === 'clip';
      if ((hides(s.overflowX) && e.scrollWidth > e.clientWidth + 1) || (hides(s.overflowY) && e.scrollHeight > e.clientHeight + 1)) {
        out.push(`${e.tagName.toLowerCase()}.${String(e.getAttribute('class') ?? '')} ${String(e.scrollWidth)}x${String(e.scrollHeight)} in ${String(e.clientWidth)}x${String(e.clientHeight)} "${(e.textContent ?? '').trim().slice(0, 40)}"`);
      }
    }
    return out;
  });
}

export interface FocusStop {
  readonly name: string;
  readonly outline: string;
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  /** Something else is painted over the centre of the control. */
  readonly covered: string;
  readonly body: boolean;
  /** Tab went to an earlier place in the document. */
  readonly backwards?: boolean;
}

export function focusStop(page: Page): Promise<FocusStop> {
  return page.evaluate(() => {
    const e = document.activeElement as HTMLElement;
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    const x = Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1);
    const y = Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1);
    const hit = document.elementFromPoint(x, y);
    const related = hit === null || e.contains(hit) || hit.contains(e) || (e instanceof HTMLInputElement && [...(e.labels ?? [])].some((l) => l.contains(hit)));
    return {
      name: `${e.tagName.toLowerCase()}${e.id === '' ? '' : `#${e.id}`} "${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 50)}"`,
      outline: s.outlineStyle === 'none' || s.outlineWidth === '0px' ? 'none' : `${s.outlineWidth} ${s.outlineStyle} ${s.outlineColor}`,
      top: r.top, bottom: r.bottom, left: r.left, right: r.right,
      covered: related ? '' : `${hit.tagName.toLowerCase()}.${String(hit.getAttribute('class') ?? '')}`,
      body: e === document.body || e === document.documentElement,
    };
  });
}

const offScreen = (s: FocusStop, page: Page): boolean => {
  const size = page.viewportSize() ?? { width: 0, height: 0 };
  return s.bottom <= 0 || s.top >= size.height || s.right <= 0 || s.left >= size.width;
};

/** Presses Tab from the top of the page until focus leaves it; the result is the keyboard's reading order. */
export async function tabThrough(page: Page, limit = 150): Promise<FocusStop[]> {
  // Blurring keeps the browser's own starting point, so start from a marker before everything else.
  await page.evaluate(() => {
    const marker = document.querySelector<HTMLElement>('#tab-start') ?? document.createElement('span');
    marker.id = 'tab-start';
    marker.tabIndex = -1;
    marker.setAttribute('aria-hidden', 'true');
    if (!marker.isConnected) document.body.prepend(marker);
    (window as unknown as { __stops: Element[] }).__stops = [];
    window.scrollTo(0, 0);
    marker.focus();
  });
  const stops: FocusStop[] = [];
  for (let i = 0; i < limit; i += 1) {
    await page.keyboard.press('Tab');
    // Firefox and WebKit can drop a focus scroll when the next Tab follows within about 20 ms, which no person can do.
    await page.waitForTimeout(60);
    let stop = await focusStop(page);
    // WebKit scrolls a focused field into view a moment later, later still on a busy machine.
    for (let wait = 0; wait < 20 && !stop.body && offScreen(stop, page); wait += 1) { await page.waitForTimeout(100); stop = await focusStop(page); }
    if (stop.body) { if (stops.length > 0) break; continue; }
    // Kept as elements in the page: notices come and go while Tab moves on, so a position would point at another control.
    const step = await page.evaluate(() => {
      const w = window as unknown as { __stops: Element[] };
      const e = document.activeElement;
      const last = w.__stops.at(-1);
      if (e === null || w.__stops.includes(e)) return 'again';
      w.__stops.push(e);
      return last !== undefined && (last.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_PRECEDING) !== 0 ? 'back' : 'on';
    });
    if (step === 'again') break;
    stops.push({ ...stop, backwards: step === 'back' });
  }
  return stops;
}

/** Problems of a tab sequence: no focus indicator, off-screen, covered, or out of document order. */
export function tabProblems(stops: readonly FocusStop[], viewport: { width: number; height: number }): string[] {
  const out: string[] = [];
  for (const s of stops) {
    if (s.outline === 'none') out.push(`no visible focus: ${s.name}`);
    if (s.bottom <= 0 || s.top >= viewport.height || s.right <= 0 || s.left >= viewport.width) out.push(`focused off-screen: ${s.name}`);
    if (s.covered !== '') out.push(`covered by ${s.covered}: ${s.name}`);
    if (s.backwards === true) out.push(`out of document order: ${s.name}`);
  }
  return out;
}

/** Every control a mouse can use must be a Tab stop: names the enabled ones the last tabThrough() never reached. */
export function unreachedControls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const reached = (window as unknown as { __stops: Element[] }).__stops;
    const out: string[] = [];
    for (const e of document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary')) {
      if (e.matches(':disabled') || !e.checkVisibility() || reached.includes(e)) continue;
      // Only the checked radio of a group is a Tab stop; arrow keys reach the others.
      if (e instanceof HTMLInputElement && e.type === 'radio') continue;
      out.push(`${e.tagName.toLowerCase()}#${e.id} "${(e.textContent ?? '').trim().slice(0, 40)}"`);
    }
    return out;
  });
}

/** Records every text a screen reader would be told through a live region, from now on. */
export async function recordLive(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __live?: string[] };
    if (w.__live !== undefined) { w.__live.length = 0; return; }
    const log: string[] = [];
    w.__live = log;
    const region = (n: Node | null): Element | null => (n instanceof Element ? n : n?.parentElement ?? null)?.closest('[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"], output') ?? null;
    const push = (e: Element): void => { const text = (e.textContent ?? '').trim().replace(/\s+/g, ' '); if (text !== '' && log[log.length - 1] !== text) log.push(text); };
    new MutationObserver((changes) => {
      for (const c of changes) {
        const r = region(c.target);
        if (r !== null) { push(r); continue; }
        // An alert is announced when it is inserted; a polite region only announces changes after it exists.
        for (const n of c.addedNodes) if (n instanceof Element) for (const a of [n, ...n.querySelectorAll('*')]) if (a.matches('[role="alert"]')) push(a);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}
export const liveLog = (page: Page): Promise<string[]> => page.evaluate(() => [...((window as unknown as { __live?: string[] }).__live ?? [])]);

/** Controls that share a name although nothing around them (a named region, group or dialog) tells them apart. */
export function repeatedNames(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const count = new Map<string, number>();
    const textOf = (id: string): string => document.getElementById(id)?.textContent ?? '';
    const labelled = (e: Element): string | null => {
      const by = e.getAttribute('aria-labelledby');
      return by === null ? e.getAttribute('aria-label') : by.split(/\s+/).map(textOf).join(' ');
    };
    for (const b of document.querySelectorAll<HTMLElement>('main button, main summary, main a[href], main input, main select, main textarea')) {
      if (!b.checkVisibility()) continue;
      const own = b instanceof HTMLInputElement || b instanceof HTMLSelectElement || b instanceof HTMLTextAreaElement ? [...(b.labels ?? [])].map((l) => l.textContent).join(' ') : b.textContent ?? '';
      const path = [labelled(b) ?? own];
      for (let e = b.parentElement; e !== null; e = e.parentElement) if (e.matches('section, [role="group"], [role="region"], [role="dialog"], [role="alertdialog"]')) path.push(labelled(e) ?? '');
      const name = path.map((v) => v.trim().replace(/\s+/g, ' ')).join(' < ');
      count.set(name, (count.get(name) ?? 0) + 1);
    }
    return [...count].filter(([, n]) => n > 1).map(([name, n]) => `${String(n)}x "${name}"`);
  });
}

/**
 * Switches the language without leaving the view, so loaded states are checked in both directions. It is the app's own
 * path: with the preference left on "Automatic", I18nProvider follows the browser's languagechange event.
 */
export async function setLanguage(page: Page, code: 'en' | 'ar'): Promise<void> {
  await page.evaluate((language) => {
    Object.defineProperty(navigator, 'languages', { configurable: true, get: () => [language] });
    window.dispatchEvent(new Event('languagechange'));
  }, code);
  await expect(page.locator('html')).toHaveAttribute('lang', code);
  await expect(page.locator('html')).toHaveAttribute('dir', code === 'ar' ? 'rtl' : 'ltr');
}

/** Addresses, hashes and links whose characters are painted in the wrong order, for example after RTL reordering. */
export function reorderedTokens(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const x = (node: Node, i: number): DOMRect => { const r = document.createRange(); r.setStart(node, i); r.setEnd(node, i + 1); return r.getBoundingClientRect(); };
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      if (node.parentElement?.checkVisibility() !== true || node.parentElement.closest('.sr-only') !== null) continue;
      for (const m of text.matchAll(/(?:st:eth:)?0x[0-9a-fA-F…]{6,}|\b0[23][0-9a-f]{64}\b|https?:\/\/[^\s]+/g)) {
        const a = x(node, m.index); let previous = a;
        for (let i = 1; i < m[0].length; i += 1) {
          const b = x(node, m.index + i);
          if (b.width > 0 && Math.abs(b.top - previous.top) < 2 && b.left < previous.left - 1) { out.push(`${m[0].slice(0, 40)} in "${text.slice(0, 60)}"`); break; }
          previous = b;
        }
      }
    }
    return out;
  });
}

const settle = (page: Page): Promise<void> => page.waitForTimeout(250);

export async function hasFocus(page: Page): Promise<boolean> {
  await settle(page);
  return !(await focusStop(page)).body;
}

/** A wallet whose disclosure dialogs stay open: the caller answers them. */
export async function injectManualWallet(page: Page, wallet: { readonly name: string; handle: (method: string, params: unknown[]) => Promise<unknown> }): Promise<void> {
  await page.exposeFunction('__manualWallet', (method: string, params: unknown[]) => wallet.handle(method, params));
  await page.addInitScript((name) => {
    const call = (window as unknown as { __manualWallet: (m: string, p: unknown[]) => Promise<{ result?: unknown; error?: { code: number; message: string } }> }).__manualWallet;
    const provider = {
      on: (): void => undefined,
      removeListener: (): void => undefined,
      request: async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
        const reply = await call(method, params ?? []);
        if (reply.error !== undefined) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
        return reply.result;
      },
    };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'manual-wallet', name, icon: '', rdns: 'test.e2e.manual' }, provider } }));
    });
  }, wallet.name);
}
