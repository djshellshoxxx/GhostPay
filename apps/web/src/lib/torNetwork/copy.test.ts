// W4 round 2 (item 3 of the F-W4 follow-up): the fixed text under `torNetwork.*` can never carry an RPC URL, an access
// key or part of an HTTP response. The catalog is what ships in every locale, so it is read directly here; the rendering
// side (what `networkFailureMessage` and the components pass in) is covered by `networkFailure.test.ts` and
// `Settings.torNetwork.test.tsx`. Node and jsdom checks: not Tor evidence.
import { describe, expect, it } from 'vitest';
import ar from '../../../locales/ar.json';
import en from '../../../locales/en.json';
import es from '../../../locales/es.json';
import ja from '../../../locales/ja.json';
import { analyzeMessage, parseMessage } from '../../i18n/message';

const locales = { en, es, ja, ar } as const;
type Loc = keyof typeof locales;
const names = Object.keys(locales) as Loc[];
const entries = (l: Loc): [string, string][] =>
  Object.entries(locales[l].messages as Record<string, string>).filter(([k]) => k.startsWith('torNetwork.'));

// The only two values the code passes into this namespace: an HTTP status number and a whole-second or minute wait.
const ALLOWED_ARGS = ['count', 'status'];

describe('torNetwork.* catalog text', () => {
  it('has the same non-empty set of keys in every shipped locale', () => {
    const base = entries('en').map(([k]) => k);
    expect(base.length).toBeGreaterThan(0);
    for (const l of names) expect(entries(l).map(([k]) => k), l).toEqual(base);
  });

  it.each(names)('%s: takes in only a status number or a wait, never a url, key, message or body', (l) => {
    for (const [key, text] of entries(l)) {
      const sig = analyzeMessage(parseMessage(text));
      for (const arg of Object.keys(sig.args)) expect(ALLOWED_ARGS, `${l} ${key} uses {${arg}}`).toContain(arg);
      expect(sig.tags, `${l} ${key} has markup`).toEqual([]);
    }
  });

  it.each(names)('%s: names no host, URL path, access key or hex string, only the bare scheme words', (l) => {
    for (const [key, text] of entries(l)) {
      // "wss://" and "https://" appear as words about what an RPC field accepts; nothing may follow the slashes.
      expect(text, `${l} ${key} has a URL with a host`).not.toMatch(/:\/\/[^\s,.;:)]/);
      expect(text, `${l} ${key} has a query or fragment`).not.toMatch(/[?&#]\w+=|#\w/);
      expect(text, `${l} ${key} has a hex string`).not.toMatch(/0x[0-9a-fA-F]{6,}/);
      expect(text, `${l} ${key} has a key-shaped token`).not.toMatch(/[A-Za-z0-9_-]{24,}/);
      expect(text, `${l} ${key} has JSON`).not.toMatch(/\{\s*"/);
    }
  });
});
