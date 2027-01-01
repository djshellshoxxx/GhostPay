import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NOT_KEPT, cleaner, expect, keptText, test, type App } from './railgun/app';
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

// V4E2E-5: a change of the page must not put words into what a failed run keeps.
for (const [what, change] of [
  ['shows 11 of the 12 words', 'drop'], ['shows the words in other markup', 'paragraph'], ['puts a number next to each word', 'number'],
] as const) {
  test(`control: no word is kept when the page ${what}`, async ({ site }) => {
    const visitor = await site.person('visitor', '0');
    const app = await visitor.open();
    const shown = await changeSeed(app, change);
    const error = await app.create().then(() => null, (e: unknown) => String(e));
    const words = await shown();
    expect(words.length, 'the words were on the page').toBeGreaterThan(9);
    const kept = await keptText(visitor, app.page, cleaner([visitor]));
    // Only booleans go into the messages here, because a text in them could be the words.
    expect(error !== null, 'create() stops').toBe(true);
    expect(kept === NOT_KEPT, 'nothing of the page is kept').toBe(true);
    // The second line of defence knows no words at all.
    const raw = await app.page.locator('main').innerText();
    const cleaned = cleaner([])(raw);
    const row = words.map((_, i) => words.slice(i, i + 2)).filter((r) => r.length === 2).map((r) => new RegExp(`\\b${r.join('[^a-z]+')}\\b`));
    expect(row.some((r) => r.test(raw)), 'the page has the words in a row').toBe(true);
    expect(row.some((r) => r.test(cleaned) || r.test(cleaner([])(error ?? ''))), 'two words in a row are left').toBe(false);
  });
}
test('control: words are taken out of a text in every form, and other text stays', () => {
  const clean = cleaner([]);
  for (const text of ['abandon about zoo able', 'abandonaboutzooableacid', '1. abandon\n2. about\n3. zoo\n4. able', '- listitem: abandon\n- listitem: about\n- listitem: zoo\n- listitem: able', '<li>abandon</li><li>about</li><li>zoo</li><li>able</li>', 'abandon about zoo able aci…']) {
    expect(clean(text)).toMatch(/^(?:\d\. |- listitem: |<li>)?\[words\](?:<\/li>)?$/);
  }
  for (const text of ['Failed to load resource: net::ERR_NAME_NOT_RESOLVED', 'apps/web/e2e/railgun-payments.spec.ts:11:3', 'Nothing was sent. The wallet refused it.']) expect(clean(text)).toBe(text);
  expect(cleaner([{ words: ['abandon', 'about'] }])('the abandon aboutabandon ab… and about')).toBe('the [words] and [words]');
});
/** Changes the list of words as soon as it is on the page. The result reads the words that the list had. */
async function changeSeed({ page }: App, change: 'drop' | 'paragraph' | 'number'): Promise<() => Promise<string[]>> {
  await page.evaluate((how) => {
    const store = window as unknown as { __shown: string[] };
    store.__shown = [];
    const observer = new MutationObserver(() => {
      const list = document.querySelector('.rg-seed');
      if (list === null || list.children.length === 0) return;
      observer.disconnect();
      const items = [...list.children];
      store.__shown = items.map((c) => c.textContent);
      if (how === 'drop') items.at(-1)?.remove();
      if (how === 'number') items.forEach((c, i) => { c.textContent = `${String(i + 1)}. ${c.textContent}`; });
      if (how === 'paragraph') {
        const text = document.createElement('p');
        text.textContent = store.__shown.join(' ');
        list.replaceWith(text);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }, change);
  return () => page.evaluate(() => (window as unknown as { __shown: string[] }).__shown);
}

test('control: evidence is refused for a wrong commit, a changed tree and every required spec that did not pass at once', async () => {
  const { REQUIRED, KNOWN_DEFECTS, makeEvidence } = await import(pathToFileURL(join(WEB, 'e2e/railgun/evidence.mjs')).href) as {
    REQUIRED: ReadonlyArray<{ id: string; tests: number; projects: readonly string[] }>;
    KNOWN_DEFECTS: ReadonlyArray<{ id: string }>;
    makeEvidence: (report: unknown, now: { head: string; changed: readonly string[]; allowDirty: boolean }) => { problems: string[]; evidence: { dirty: boolean; counts: unknown } };
  };
  const head = 'a'.repeat(40);
  const annotations = [{ type: 'browser', description: 'chromium 1.2.3' }, { type: 'contract-build', description: '0xabc some build' }];
  type Spec = { title: string; tests: Array<{ projectName: string; expectedStatus: string; status: string; annotations: unknown; results: unknown[] }> };
  const spec = (id: string, projectName: string, status = 'passed', expectedStatus = 'passed', n = 0): Spec =>
    ({ title: `${id}: text${n === 0 ? '' : String(n)}`, tests: [{ projectName, expectedStatus, status: status === expectedStatus ? 'expected' : status === 'skipped' ? 'skipped' : 'unexpected', annotations, results: [{ status, duration: 1 }] }] });
  const required = REQUIRED.flatMap(({ id, tests, projects }) => projects.flatMap((p) => Array.from({ length: tests }, (_, n) => spec(id, p, 'passed', 'passed', n))));
  const all = required;
  const problems = (specs: readonly unknown[], run = {}, changed: readonly string[] = [], allowDirty = false): string[] =>
    makeEvidence({ config: { metadata: { railgun: { commit: head, dirty: false, runtimeManifestSha256: 'b'.repeat(64), ...run } } }, suites: [{ specs }] }, { head, changed, allowDirty }).problems;
  // W5-INTEGRATION-2: the list is written out here, so a spec cannot vanish from both sides at once.
  const once = [
    'RT-E02', 'RT-E03', 'RT-E04', 'RT-E05', 'RT-E06', 'RT-E07', 'RT-E08', 'RT-R02', 'RT-R03', 'RT-R04', 'RT-R05', 'RT-S07', 'RT-S08', 'RT-S09', 'RT-S13', 'RT-S14', 'RT-S15',
    'ASMV-F1', 'ASMV-F2', 'ASMV-F3', 'V5-FIX-1', 'W6-APPROVAL-1', 'V3-ASM-F2', 'E2E-RG-01',
  ];
  expect(REQUIRED.map(({ id, tests, projects }) => [id, tests, projects])).toEqual([
    ['RT-E01', 2, ['railgun-desktop']], ...once.map((id) => [id, 1, ['railgun-desktop']]),
    ['RT-E09', 1, ['railgun-desktop', 'railgun-pixel-7', 'railgun-iphone-se', 'railgun-ipad-mini', 'railgun-pixel-7-arabic']],
  ]);
  expect(problems(all)).toEqual([]);
  expect(problems(all, { commit: 'c'.repeat(40) })).toEqual([expect.stringContaining('the report is from commit')]);
  expect(problems(all, { dirty: true })).toEqual([expect.stringContaining('the tree has changes in the run')]);
  expect(problems(all, {}, ['apps/web/src/x.ts'])).toEqual(['the tree has changes: apps/web/src/x.ts']);
  expect(problems(all, { dirty: true }, ['apps/web/src/x.ts'], true)).toEqual([]);
  expect(problems(all, { runtimeManifestSha256: undefined })).toEqual(['the report names no runtime build']);
  expect(problems(all.slice(1))).toEqual(['RT-E01 ran 1 of 2 tests in railgun-desktop']);
  expect(problems(all.slice(2))).toEqual(['RT-E01 did not run in railgun-desktop']);
  const one = (status: string, expectedStatus = 'passed'): string[] => problems([...all, spec('RT-E04', 'railgun-desktop', status, expectedStatus)]);
  expect(one('failed')).toEqual(['RT-E04: text (railgun-desktop): failed']);
  expect(one('skipped')).toEqual(['RT-E04: text (railgun-desktop): skipped']);
  expect(one('passed', 'failed')).toEqual(['RT-E04: text (railgun-desktop): known defect is gone']);

  // V4E2E-2: a required spec counts only when it passed, and at the first try.
  expect(one('failed', 'failed')).toEqual(['RT-E04: text (railgun-desktop): known-defect, and passed is needed']);
  const marked = required.map((s) => spec(s.title.split(':')[0] ?? '', s.tests[0]?.projectName ?? '', 'failed', 'failed', s.title.endsWith('1') ? 1 : 0));
  expect(problems(marked)).toHaveLength(required.length);
  const second = required.map((s) => ({ ...s, tests: s.tests.map((t) => ({ ...t, status: 'flaky', results: [{ status: 'failed', duration: 1 }, ...t.results] })) }));
  expect(problems(second)).toHaveLength(required.length);
  expect(problems(second)[1]).toBe('RT-E01: text1 (railgun-desktop): flaky');
  expect(problems([...all, { ...spec('x', 'railgun-desktop', 'failed', 'failed'), title: 'control: text' }]), 'a mark on a spec without an id').toHaveLength(1);
  // There is no known defect now, so no spec may carry the mark, also not under a new id.
  expect(KNOWN_DEFECTS).toEqual([]);
  expect(problems([...all, spec('E2E-RG-99', 'railgun-desktop', 'failed', 'failed')])).toEqual(['E2E-RG-99: text (railgun-desktop): known-defect, and passed is needed']);
});
