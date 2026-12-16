/**
 * Tor Browser copy guard (F-W1-03).
 *
 * A person who runs Tor Browser at Safest, in a private window or with strict site-data settings has blocked storage,
 * scripts or canvas reads on purpose. Capability and compatibility messages (`app.checks.*`, `torCompat.*`) must say
 * what the browser is doing and what the person can keep or export. They must never read as advice to weaken a browser
 * protection.
 *
 * Heuristic and deliberately narrow, like `claimsWording.test.ts`: each rule names an imperative that asks for a
 * weaker setting. A negator within the five words before the action, in the same clause ("you do not need to turn it off"), marks a
 * denial and is allowed. English is checked for every rule; the other locales are machine drafts, so they are checked for the
 * one imperative that shipped ("allow site storage") and for turning a protection off.
 */
import { describe, expect, it } from 'vitest';
import ar from '../../locales/ar.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import ja from '../../locales/ja.json';

type Messages = Readonly<Record<string, string>>;

interface Rule {
  readonly id: string;
  /** Must contain a named group `act`: the action phrase whose preceding words are checked for a negator. */
  readonly pattern: RegExp;
}

const SETTING = 'storage|site data|cookies|indexeddb|javascript|scripts?|canvas|workers?';
const PROTECTION = 'protections?|noscript|security (?:level|settings?)|tor browser|fingerprinting';
const TURN_OFF = String.raw`disabl(?:e|es|ing)|deactivat(?:e|es|ing)|switch(?:ing)? off|turn(?:ing)? (?:it |this |that |them )?off`;

const ENGLISH_RULES: readonly Rule[] = [
  {
    id: 'allow-setting',
    pattern: new RegExp(String.raw`\b(?<act>(?:allow|enable|permit|unblock)\s+(?:\w+\s+){0,3}(?:${SETTING}))\b`, 'dgi'),
  },
  {
    id: 'turn-off-then-protection',
    pattern: new RegExp(String.raw`\b(?<act>(?:${TURN_OFF})\b[^.!?;]{0,60}\b(?:${PROTECTION}))\b`, 'dgi'),
  },
  {
    id: 'protection-then-turn-off',
    pattern: new RegExp(String.raw`\b(?:${PROTECTION})\b[^.!?;]{0,40}?\b(?<act>(?:${TURN_OFF}))\b`, 'dgi'),
  },
  {
    id: 'lower-security-level',
    pattern: /\b(?<act>(?:lower|reduce|drop|relax|decrease|downgrade|loosen)\s+(?:your|the)\s+(?:tor browser\s+)?security\s+(?:level|setting)s?)\b/dgi,
  },
];

const DENIAL = /\b(?:not|never|no|cannot|without|nor)\b|n't\b/i;

/** Names of the rules that the text breaks. A negator among the five words before the action phrase is a denial. */
function weakeningAdvice(text: string, rules: readonly Rule[] = ENGLISH_RULES): readonly string[] {
  const hits: string[] = [];
  for (const rule of rules) {
    for (const match of text.matchAll(rule.pattern)) {
      const start = match.indices?.groups?.act?.[0] ?? match.index ?? 0;
      // Same clause only: a negator in an earlier sentence ("may not be kept. Allow site storage") is not a denial.
      const clause = text.slice(0, start).split(/[.!?;:]/).pop() ?? '';
      const before = clause.split(/\s+/).filter(Boolean).slice(-5).join(' ');
      if (!DENIAL.test(before)) hits.push(rule.id);
    }
  }
  return hits;
}

const LOCALE_RULES: Readonly<Record<string, readonly RegExp[]>> = {
  es: [/\bpermit[ae]n?\s+(?:\S+\s+){0,3}(?:almacenamiento|datos del sitio|cookies)/i, /\b(?:desactive|deshabilite|desactivar)\s+(?:\S+\s+){0,4}(?:protecci[oó]n|protecciones|noscript)/i],
  ja: [/(?:ストレージ|サイトデータ|Cookie|JavaScript)を(?:許可|有効に)/i, /保護(?:機能)?を(?:無効|オフ)/],
  ar: [/اسمح\s+(?:\S+\s+){0,3}(?:بتخزين|التخزين|بملفات)/, /(?:عطّل|عطل)\s+(?:\S+\s+){0,4}(?:الحماية|حماية)/],
};

const LOCALES: readonly (readonly [string, Messages])[] = [['en', en.messages], ['es', es.messages], ['ja', ja.messages], ['ar', ar.messages]];
const GUARDED = /^(?:app\.checks\.|torCompat\.)/;
const guarded = (messages: Messages): readonly (readonly [string, string])[] => Object.entries(messages).filter(([key]) => GUARDED.test(key));

describe('Tor copy guard: the rules themselves', () => {
  const BAD: readonly string[] = [
    'Settings may not be kept. Allow site storage, or export your backups before you close the tab.',
    'Please enable JavaScript for this page.',
    'Disable the Tor Browser protection and try again.',
    'You can turn off NoScript for this site.',
    'Turn it off in your Tor Browser settings.',
    'Lower your security level to Standard.',
    'Reduce the Tor Browser security level first.',
    'The protection blocks the canvas, so disable it.',
    'Switch off the privacy protection and retry.',
  ];
  const GOOD: readonly string[] = [
    // The shipped readback message: a denial ("do not need to turn it off") after the word "protection".
    'That is a browser privacy protection and you do not need to turn it off.',
    'Do not disable any protection to use this page.',
    'You never need to lower your security level for this.',
    'Export your backup before you close the tab.',
    'This browser does not keep site storage between visits.',
    'Browsers withhold WebCrypto, camera and clipboard access outside a secure context.',
    'Export your backups and check this browser\'s site-storage settings.',
    'A browser setting or extension that blocks workers can cause this.',
  ];

  it.each(BAD)('flags weakening advice: %s', (text) => {
    expect(weakeningAdvice(text)).not.toEqual([]);
  });

  it.each(GOOD)('allows truthful wording: %s', (text) => {
    expect(weakeningAdvice(text)).toEqual([]);
  });
});

describe('Tor copy guard: shipped messages', () => {
  it('guards the same non-trivial set of keys in every locale', () => {
    const source = guarded(en.messages).map(([key]) => key).sort();
    expect(source.length).toBeGreaterThanOrEqual(20);
    for (const [, messages] of LOCALES) expect(guarded(messages).map(([key]) => key).sort()).toEqual(source);
  });

  it('never asks an English reader to weaken a browser protection in app.checks.* or torCompat.*', () => {
    const offenders = guarded(en.messages).map(([key, text]) => [key, weakeningAdvice(text)] as const).filter(([, hits]) => hits.length > 0);
    expect(offenders).toEqual([]);
  });

  it.each(['es', 'ja', 'ar'] as const)('does not carry the same advice in the %s draft', (locale) => {
    const messages = LOCALES.find(([name]) => name === locale)?.[1] ?? {};
    const rules = LOCALE_RULES[locale] ?? [];
    const offenders = guarded(messages).filter(([, text]) => rules.some((rule) => rule.test(text))).map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  it('has both unavailable-storage messages in every locale', () => {
    for (const [, messages] of LOCALES) {
      for (const key of ['app.checks.storage.unavailable', 'app.checks.indexeddb.unavailable']) {
        expect(typeof messages[key]).toBe('string');
      }
    }
  });

  it('points the unavailable-storage messages at the offline recovery route and the export, in English', () => {
    for (const key of ['app.checks.storage.unavailable', 'app.checks.indexeddb.unavailable'] as const) {
      const text = en.messages[key];
      expect(text).toMatch(/Export your backup before you close the tab/);
      expect(text).toMatch(/Recovery without the app/);
      expect(text).toMatch(/not keeping/i);
    }
  });
});
