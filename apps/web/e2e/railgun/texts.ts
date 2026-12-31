import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MessageKey } from '../../src/i18n/sourceCatalog';
import { NEUTRAL_KEYS } from '../../src/i18n/securityKeys';
import { WEB } from './setup';

export type { MessageKey };
/** Text of the app for a key. `{name}` is replaced from `values`. */
export type Say = (key: MessageKey, values?: Readonly<Record<string, string>>) => string;

const messages = (locale: string): Partial<Record<MessageKey, string>> =>
  (JSON.parse(readFileSync(join(WEB, 'locales', `${locale}.json`), 'utf8')) as { messages: Partial<Record<MessageKey, string>> }).messages;

/** The texts as the app shows them: a safety text stays English until a native speaker has reviewed its translation. */
export function textsOf(locale: string): Say {
  const english = messages('en');
  const own = locale === 'en' ? english : messages(locale);
  return (key, values = {}) => {
    const text = (NEUTRAL_KEYS.has(key) ? own[key] : undefined) ?? english[key];
    if (text === undefined) throw new Error(`no text for ${key}`);
    return Object.entries(values).reduce((t, [name, value]) => t.replaceAll(`{${name}}`, value), text);
  };
}
