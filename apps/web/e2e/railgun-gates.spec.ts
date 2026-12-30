import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from './railgun/app';
import { WEB, distOf } from './railgun/setup';

const files = (build: 'default' | 'lean' | 'flag'): string[] => readdirSync(distOf(build), { recursive: true, encoding: 'utf8' });

for (const build of ['default', 'lean'] as const) {
  test(`RT-E01: the ${build} build has no RAILGUN entry, no RAILGUN file and makes no RAILGUN request`, async ({ openSite, say }) => {
    expect(files('flag').filter((f) => /railgun/i.test(f)), 'the name of the chunk that must be missing').toEqual([expect.stringMatching(/^assets\/RailgunView-[\w-]+\.js$/)]);
    expect(files(build).filter((f) => /railgun/i.test(f))).toEqual([]);
    const person = await (await openSite(build)).person('visitor', '0');
    const asked: string[] = [];
    person.context.on('request', (r) => { asked.push(r.url()); });
    const { page } = await person.open(false);
    const entries = page.getByRole('navigation', { name: say('app.shell.main') }).getByRole('button');
    await expect(page.getByRole('main').getByRole('heading', { level: 2 }).first()).toBeVisible();
    const names = await entries.allInnerTexts();
    expect(names.length, 'the views of the build').toBeGreaterThan(5);
    expect(names.join()).not.toMatch(/railgun/i);
    for (const entry of await entries.all()) {
      await entry.click();
      await expect(entry).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('body')).not.toContainText(/railgun/i);
    }
    expect(asked.filter((u) => /railgun/i.test(u))).toEqual([]);
    await expect(page.locator('iframe, .rg-view')).toHaveCount(0);
  });
}

for (const [id, build, reason, reads] of [
  ['RT-E02', 'no-pin', 'unavailable.noRuntime', []],
  ['RT-E03', 'wrong-pin', 'unavailable.runtimeMismatch', ['/railgun-runtime/manifest.json']],
] as const) {
  test(`${id}: a build with ${build === 'no-pin' ? 'no pin' : 'the pin of another runtime'} explains it and starts nothing`, async ({ openSite }) => {
    const { url, person } = await openSite(build);
    const visitor = await person('visitor', '0');
    const asked: string[] = [];
    visitor.context.on('request', (r) => { asked.push(r.url().slice(url.length)); });
    const app = await visitor.open();
    await app.at('unavailable');
    await expect(app.view.getByText(app.x(reason), { exact: true })).toBeVisible();
    await expect(app.view.getByText(app.x('intro'), { exact: true })).toBeVisible();
    await app.button(app.x('again')).click();
    await app.at('unavailable');
    await expect(app.view.getByText(app.x(reason), { exact: true })).toBeVisible();
    await expect(app.page.locator('iframe')).toHaveCount(0);
    await expect(app.view.locator('input:enabled'), 'the choice of the provider is shown, and it is closed').toHaveCount(0);
    expect([...new Set(asked.filter((p) => p.startsWith('/railgun')))]).toEqual(reads);
    expect(asked).not.toContain('/rpc');
    expect(await app.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).filter((n) => /railgun/i.test(n ?? '')))).toEqual([]);
  });
}

test('control: the checks of these specs see a request to another origin, a console error and a refused file', async ({ site }) => {
  const visitor = await site.person('visitor', '0');
  const { page } = await visitor.open(false);
  await page.evaluate(async () => {
    await fetch('https://elsewhere.invalid/x').catch(() => undefined);
    await fetch('./no-such-file').catch(() => undefined);
    console.error('a message of the test');
  });
  await expect.poll(() => visitor.surprises().join('\n')).toContain('visitor: a message of the test');
  expect(visitor.foreign.splice(0)).toEqual(['https://elsewhere.invalid/x']);
  expect(visitor.surprises()).toContain('visitor: 404 /no-such-file');
  visitor.expected.push(/^404 \/no-such-file$/, /^a message of the test$/, /^Failed to load resource/);
});

test('control: evidence is refused for a wrong commit, a changed tree, a missing spec, a failed spec and a skipped one', async () => {
  const { REQUIRED, makeEvidence } = await import(pathToFileURL(join(WEB, 'e2e/railgun/evidence.mjs')).href) as {
    REQUIRED: ReadonlyArray<{ id: string; projects: readonly string[] }>;
    makeEvidence: (report: unknown, now: { head: string; changed: readonly string[]; allowDirty: boolean }) => { problems: string[]; evidence: { dirty: boolean; counts: unknown } };
  };
  const head = 'a'.repeat(40);
  const annotations = [{ type: 'browser', description: 'chromium 1.2.3' }, { type: 'contract-build', description: '0xabc some build' }];
  const spec = (id: string, projectName: string, status = 'passed', expectedStatus = 'passed'): unknown =>
    ({ title: `${id}: text`, tests: [{ projectName, expectedStatus, status: status === expectedStatus ? 'expected' : status === 'skipped' ? 'skipped' : 'unexpected', annotations, results: [{ status, duration: 1 }] }] });
  const all = REQUIRED.flatMap(({ id, projects }) => projects.map((p) => spec(id, p)));
  const problems = (specs: readonly unknown[], run = {}, changed: readonly string[] = [], allowDirty = false): string[] =>
    makeEvidence({ config: { metadata: { railgun: { commit: head, dirty: false, runtimeManifestSha256: 'b'.repeat(64), ...run } } }, suites: [{ specs }] }, { head, changed, allowDirty }).problems;
  expect(all.length).toBeGreaterThan(20);
  expect(problems(all)).toEqual([]);
  expect(problems(all, { commit: 'c'.repeat(40) })).toEqual([expect.stringContaining('the report is from commit')]);
  expect(problems(all, { dirty: true })).toEqual([expect.stringContaining('the tree has changes in the run')]);
  expect(problems(all, {}, ['apps/web/src/x.ts'])).toEqual(['the tree has changes: apps/web/src/x.ts']);
  expect(problems(all, { dirty: true }, ['apps/web/src/x.ts'], true)).toEqual([]);
  expect(problems(all.slice(1))).toEqual(['RT-E01 did not run in railgun-desktop']);
  expect(problems([...all, spec('RT-E04', 'railgun-desktop', 'failed')])).toEqual(['RT-E04: text (railgun-desktop): failed']);
  expect(problems([...all, spec('RT-E04', 'railgun-desktop', 'skipped')])).toEqual(['RT-E04: text (railgun-desktop): skipped']);
  expect(problems([...all, spec('RT-E04', 'railgun-desktop', 'failed', 'failed')]), 'a known defect is counted apart').toEqual([]);
  expect(problems([...all, spec('RT-E04', 'railgun-desktop', 'passed', 'failed')])).toEqual(['RT-E04: text (railgun-desktop): known defect is gone']);
});
