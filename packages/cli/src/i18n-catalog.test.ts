import { describe, expect, it } from 'vitest';
import { makeIo, stdoutJson, type TestIo } from './fixtures.testutil.js';
import { run } from './index.js';

/** Runs the CLI with `--json` and records every file read, so a refusal can be shown to read nothing it should not. */
async function check(files: Record<string, string>, ...argv: string[]): Promise<{ code: number; io: TestIo; reads: string[]; err: Record<string, unknown> | undefined }> {
  const inner = makeIo(files);
  const reads: string[] = [];
  const io: TestIo = { ...inner, readFile: (p) => (reads.push(p), inner.readFile(p)) };
  const code = await run(['i18n', 'check', ...argv, '--json'], io);
  const text = inner.err.join('');
  return { code, io: inner, reads, err: text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

const EN = JSON.stringify({ hello: 'Hello {name}' });
const ES = JSON.stringify({ hello: 'Hola {name}' });
const ES_OTHER = JSON.stringify({ hello: 'Buenas {name}' });
const errorOf = (err: Record<string, unknown> | undefined): { code?: unknown; message?: unknown } => err?.['error'] ?? {};

describe('i18n check --catalog: a locale given twice is refused, never silently replaced', () => {
  it('refuses the same locale twice with DUPLICATE_CATALOG, exit 2, and reads no file for the duplicate', async () => {
    const r = await check({ 'en.json': EN, 'a.json': ES, 'b.json': ES_OTHER }, '--catalog', 'en=en.json', '--catalog', 'es=a.json', '--catalog', 'es=b.json');
    expect(r.code).toBe(2);
    expect(errorOf(r.err).code).toBe('DUPLICATE_CATALOG');
    expect(String(errorOf(r.err).message)).toContain('es');
    expect(r.reads).not.toContain('b.json');
    expect(r.io.out.join('')).toBe('');
  });

  it('refuses a duplicate whose second file does not even exist: the duplicate is never opened', async () => {
    const r = await check({ 'a.json': ES }, '--catalog', 'es=a.json', '--catalog', 'es=missing.json');
    expect(r.code).toBe(2);
    expect(errorOf(r.err).code).toBe('DUPLICATE_CATALOG');
    expect(r.reads).not.toContain('missing.json');
  });

  it('refuses the same locale and the same file twice', async () => {
    const r = await check({ 'a.json': ES }, '--catalog', 'es=a.json', '--catalog', 'es=a.json');
    expect(r.code).toBe(2);
    expect(errorOf(r.err).code).toBe('DUPLICATE_CATALOG');
  });

  it('treats tags that differ only in case as the same locale (checkCatalogs canonicalises the same way)', async () => {
    for (const [a, b] of [['es', 'ES'], ['ES', 'es'], ['pt-br', 'pt-BR'], ['zh-hant', 'zh-Hant']] as const) {
      const r = await check({ 'a.json': ES, 'b.json': ES_OTHER }, '--catalog', `${a}=a.json`, '--catalog', `${b}=b.json`);
      expect(r.code, `${a} / ${b}`).toBe(2);
      expect(errorOf(r.err).code, `${a} / ${b}`).toBe('DUPLICATE_CATALOG');
      expect(r.reads, `${a} / ${b}`).not.toContain('b.json');
    }
  });

  it('refuses a duplicate of the base locale as well', async () => {
    const r = await check({ 'a.json': EN, 'b.json': EN }, '--catalog', 'en=a.json', '--catalog', 'en=b.json');
    expect(r.code).toBe(2);
    expect(errorOf(r.err).code).toBe('DUPLICATE_CATALOG');
    expect(r.reads).not.toContain('b.json');
  });

  it('prints the human error on stderr without --json, and still exits 2', async () => {
    const io = makeIo({ 'a.json': ES, 'b.json': ES_OTHER });
    expect(await run(['i18n', 'check', '--catalog', 'es=a.json', '--catalog', 'es=b.json'], io)).toBe(2);
    expect(io.err.join('')).toMatch(/ghostpay: error: .*es/);
    expect(io.out.join('')).toBe('');
  });

  it('keeps distinct locales working, including a region variant next to its language', async () => {
    const r = await check({ 'en.json': EN, 'es.json': ES, 'mx.json': ES }, '--catalog', 'en=en.json', '--catalog', 'es=es.json', '--catalog', 'es-MX=mx.json');
    expect(r.code).toBe(0);
    const out = stdoutJson(r.io);
    expect(out['ok']).toBe(true);
    expect((out['locales'] as { locale: string }[]).map((l) => l.locale)).toEqual(['en', 'es', 'es-MX']);
    expect(r.reads).toEqual(['en.json', 'es.json', 'mx.json']);
  });

  it('still rejects a malformed --catalog value as BAD_CATALOG_ARG, exit 2', async () => {
    for (const bad of ['nofile', 'es=', '=a.json', 'e=a.json', 'es_MX=a.json']) {
      const r = await check({ 'a.json': ES }, '--catalog', bad);
      expect(r.code, bad).toBe(2);
      expect(errorOf(r.err).code, bad).toBe('BAD_CATALOG_ARG');
    }
  });
});

describe('i18n check --catalog and the --base default (current behavior)', () => {
  it('a catalog for the base locale is the base: the bundled sample is not merged in or consulted', async () => {
    const r = await check({ 'en.json': EN }, '--catalog', 'en=en.json');
    expect(r.code).toBe(0);
    expect((stdoutJson(r.io)['locales'] as { locale: string; total: number }[]).map((l) => [l.locale, l.total])).toEqual([['en', 1]]);
  });

  it('supplying only non-base catalogs leaves the default base without a catalog: exit 1, not a silent fallback to the bundled en', async () => {
    const r = await check({ 'es.json': ES }, '--catalog', 'es=es.json');
    expect(r.code).toBe(1);
    expect(errorOf(r.err).code).toBe('bad_catalog');
  });

  it('--base matches a supplied locale by canonical tag, not by raw spelling', async () => {
    const r = await check({ 'en.json': EN, 'es.json': ES }, '--base', 'EN', '--catalog', 'en=en.json', '--catalog', 'es=es.json');
    expect(r.code).toBe(0);
  });

  it('--base naming a locale that was not supplied is exit 1', async () => {
    const r = await check({ 'en.json': EN }, '--base', 'fr', '--catalog', 'en=en.json');
    expect(r.code).toBe(1);
    expect(errorOf(r.err).code).toBe('bad_catalog');
  });
});
