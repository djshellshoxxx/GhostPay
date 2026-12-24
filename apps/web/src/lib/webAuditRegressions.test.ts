// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeDisplayText } from './sanitize';
import { prepareWalletSignature } from './walletDisclosure';
import { classifyQrText } from './qrClassify';

const ACCOUNT = '0x1111111111111111111111111111111111111111';

describe('AUD-P2-10: sanitizeDisplayText control, default-ignorable, lone-surrogate and NFC', () => {
  it('preserves tab and newline unchanged', () => {
    expect(sanitizeDisplayText('line1\tcol2\nline2')).toEqual({
      text: 'line1\tcol2\nline2',
      replaced: 0,
      mixedScript: false,
    });
  });

  it('replaces non-tab/LF controls, default-ignorables, and lone surrogates with visible markers and normalizes NFC', () => {
    const rCtrl = sanitizeDisplayText('a\x00b\rc\x1bd\x85e');
    expect(rCtrl.text).toBe('a⟨U+0000⟩b⟨U+000D⟩c⟨U+001B⟩d⟨U+0085⟩e');
    expect(rCtrl.replaced).toBe(4);

    const rIgn = sanitizeDisplayText('a\u034Fb\uFE0Fc');
    expect(rIgn.text).toBe('a⟨U+034F⟩b⟨U+FE0F⟩c');
    expect(rIgn.replaced).toBe(2);

    // Lone surrogates must be replaced by visible U+D800/U+DC00 markers (not turned into U+FFFD by NFC)
    const rSur = sanitizeDisplayText('x\uD800y\uDC00z');
    expect(rSur.text).toBe('x⟨U+D800⟩y⟨U+DC00⟩z');
    expect(rSur.replaced).toBe(2);

    // NFD combines into NFC cleanly
    const rNfc = sanitizeDisplayText('Cafe\u0301');
    expect(rNfc).toEqual({ text: 'Café', replaced: 0, mixedScript: false });
  });
});

describe('AUD-P3-07: walletDisclosure parseStrictJson & qrClassify invisible characters', () => {
  it('rejects duplicate-key or __proto__ JSON in prepareWalletSignature', () => {
    const dupJson = '{"domain":{"name":"Test","name":"Evil","version":"1","chainId":11155111,"verifyingContract":"' + ACCOUNT + '"},"primaryType":"Permit","message":{}}';
    expect(() => prepareWalletSignature(11155111, ACCOUNT, dupJson)).toThrow(/cannot be safely previewed/);

    const protoJson = '{"__proto__":{"polluted":true},"domain":{"name":"Test","version":"1","chainId":11155111,"verifyingContract":"' + ACCOUNT + '"},"primaryType":"Permit","message":{}}';
    expect(() => prepareWalletSignature(11155111, ACCOUNT, protoJson)).toThrow(/cannot be safely previewed/);

    const deepJson = `${'{"a":'.repeat(40)}1${'}'.repeat(40)}`;
    expect(() => prepareWalletSignature(11155111, ACCOUNT, deepJson)).toThrow(/cannot be safely previewed/);
  });

  it('rejects additional invisible characters (U+061C, U+180E, U+00AD, tag block) in classifyQrText', () => {
    for (const ch of ['\u061C', '\u180E', '\u00AD', '\u{E0001}']) {
      expect(classifyQrText(`ethereum:${ACCOUNT}${ch}`)).toEqual({ family: 'unknown', reason: 'malformed' });
    }
  });
});

describe('AUD-P2-11 & AUD-P3-07: ghostpay-embed-v2 detached DOM and external overlay removal', () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  function loadEmbedScript(origin = 'https://pay.example') {
    const scriptPath = resolve(import.meta.dirname, '../../public/ghostpay-embed-v2.js');
    const source = readFileSync(scriptPath, 'utf8');

    const btn = document.createElement('button');
    btn.setAttribute('data-ghostpay', '');
    btn.setAttribute('data-invoice', `${origin}/#gpi=v1.testpayload`);
    btn.setAttribute('data-mode', 'iframe');
    document.body.appendChild(btn);

    const btn2 = document.createElement('button');
    btn2.setAttribute('data-ghostpay', '');
    btn2.setAttribute('data-invoice', `${origin}/#gpi=v1.secondpayload`);
    btn2.setAttribute('data-mode', 'iframe');
    document.body.appendChild(btn2);

    const scriptEl = document.createElement('script');
    scriptEl.src = `${origin}/ghostpay-embed-v2.js`;

    const docProxy = new Proxy(document, {
      get(target, prop) {
        if (prop === 'currentScript') return scriptEl;
        const val: unknown = Reflect.get(target, prop, target);
        return typeof val === 'function' ? (val as (...args: unknown[]) => unknown).bind(target) : val;
      },
    });

    const winAddSpy = vi.spyOn(window, 'addEventListener');
    const winRemoveSpy = vi.spyOn(window, 'removeEventListener');
    const docAddSpy = vi.spyOn(document, 'addEventListener');
    const docRemoveSpy = vi.spyOn(document, 'removeEventListener');

    const origCrypto = Object.getOwnPropertyDescriptor(window, 'crypto');
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        getRandomValues(arr: Uint8Array) {
          arr.fill(0xab);
          return arr;
        },
      },
    });

    try {
      const fn = vm.runInThisContext(
        `(function(window, document, MutationObserver, URL, CustomEvent, setTimeout, clearTimeout, setInterval, clearInterval) {\n${source}\n})`,
      ) as (...args: unknown[]) => void;
      fn(
        window,
        docProxy,
        MutationObserver,
        URL,
        CustomEvent,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      );

      return { btn, btn2, winAddSpy, winRemoveSpy, docAddSpy, docRemoveSpy, origCrypto };
    } catch (e) {
      if (origCrypto) Object.defineProperty(window, 'crypto', origCrypto);
      throw e;
    }
  }

  it('cleans up listeners and does not throw when overlay or button is detached from DOM', async () => {
    const { btn, btn2, winAddSpy, winRemoveSpy, docAddSpy, docRemoveSpy, origCrypto } = loadEmbedScript();
    try {
      const doneSpy = vi.fn();
      btn.addEventListener('ghostpay:done', doneSpy);
      btn.click();

      const overlay = Array.from(document.body.children).find((el) => el.tagName === 'DIV') as HTMLElement | undefined;
      expect(overlay).toBeDefined();
      const frame = overlay!.querySelector('iframe') as HTMLIFrameElement;

      // Detach the button, then dispatch gp:done -> say() must NOT throw on null parentNode, and event still fires!
      btn.remove();
      expect(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'https://pay.example',
          source: frame.contentWindow,
          data: { t: 'gp:done', v: 1, n: 'ab'.repeat(16), data: { status: 'cancelled', chainId: 11155111 } },
        }));
      }).not.toThrow();
      expect(doneSpy).toHaveBeenCalledTimes(1);

      // Remove overlay externally -> holdPage MutationObserver must trigger full teardown cleanup!
      overlay!.remove();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 20));

      expect(winAddSpy.mock.calls.some((c) => c[0] === 'message')).toBe(true);
      expect(winRemoveSpy.mock.calls.some((c) => c[0] === 'message')).toBe(true);
      expect(docAddSpy.mock.calls.some((c) => c[0] === 'keydown')).toBe(true);
      expect(docRemoveSpy.mock.calls.some((c) => c[0] === 'keydown')).toBe(true);

      // Second button still works cleanly without stale openOverlay lock
      btn2.click();
      const overlay2 = Array.from(document.body.children).find((el) => el.tagName === 'DIV') as HTMLElement | undefined;
      expect(overlay2).toBeDefined();

      // Synchronous external removal followed immediately by opening another dialog (before MutationObserver microtask)
      // must invoke overlay2's teardown via releaseHeld and clean up its message/keydown listeners immediately.
      const prevRemoveMsgCount = winRemoveSpy.mock.calls.filter((c) => c[0] === 'message').length;
      const prevRemoveKeyCount = docRemoveSpy.mock.calls.filter((c) => c[0] === 'keydown').length;
      overlay2!.remove();
      document.body.appendChild(btn);
      btn.click();
      expect(winRemoveSpy.mock.calls.filter((c) => c[0] === 'message').length).toBeGreaterThan(prevRemoveMsgCount);
      expect(docRemoveSpy.mock.calls.filter((c) => c[0] === 'keydown').length).toBeGreaterThan(prevRemoveKeyCount);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    } finally {
      if (origCrypto) Object.defineProperty(window, 'crypto', origCrypto);
    }
  });
});
