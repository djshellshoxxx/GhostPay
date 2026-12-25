import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ConsoleMessage, type Page } from '@playwright/test';

// Native-browser qualification of @ghostpay/secret-box (DEVIATIONS item 6). Scenario logic lives in
// browser/fixtures/scenarios.mjs and runs inside the engine (page and Workers). Synthetic bytes only.
// SecretBox is a guardrail against ACCIDENTAL exposure: nothing here claims protection from malicious same-realm
// code or physical memory erasure.

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
interface ScenarioResult {
  checks: Check[];
  info?: Record<string, unknown>;
  counts?: Record<string, number>;
  seed?: number;
  ms?: number;
}

const SCENARIOS = [
  'positive-controls',
  'structured-clone',
  'message-channel',
  'worker',
  'indexeddb',
  'serialization-surfaces',
  'explicit-access',
  'scope-cleanup',
  'async-rejection',
  'disposal',
  'payload-guard',
  'random',
  'realm-edges',
  'known-defect-probe',
] as const;
const SPECIAL = ['console-output', 'stress'] as const;
const EXPECTED_STRESS = { cycles: 2000, channel: 500, worker: 200, idb: 100, rejections: 300, failures: 0 };

const evidence: { scenario: string; checks: number; failed: string[]; info?: Record<string, unknown> }[] = [];
let stressEvidence: ScenarioResult | undefined;
let userAgent = '';
let pageErrors: string[] = [];

async function open(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
}

async function run(page: Page, name: string, params?: Record<string, unknown>): Promise<ScenarioResult> {
  return page.evaluate(
    ([n, p]) => (window as unknown as { __run: (n: string, p?: unknown) => Promise<ScenarioResult> }).__run(n, p),
    [name, params] as const,
  );
}

function assertAllOk(scenario: string, r: ScenarioResult): void {
  const failed = r.checks.filter((c) => !c.ok).map((c) => `${c.name}${c.detail ? ` -> ${c.detail}` : ''}`);
  evidence.push({ scenario, checks: r.checks.length, failed, ...(r.info === undefined ? {} : { info: r.info }) });
  expect(r.checks.length, `${scenario} must run checks`).toBeGreaterThan(0);
  expect(failed, `${scenario}: failing checks`).toEqual([]);
}

const UA_MARKER = { chromium: /Chrome\//, firefox: /Firefox\//, webkit: /AppleWebKit\/(?!.*Chrome)/ } as const;

test.beforeEach(async ({ page }, testInfo) => {
  pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await open(page);
  userAgent = await page.evaluate(() => navigator.userAgent);
  const engine = testInfo.project.name as keyof typeof UA_MARKER;
  expect(userAgent, `project ${engine} must run in the ${engine} engine`).toMatch(UA_MARKER[engine]);
  if (engine !== 'chromium') expect(userAgent).not.toMatch(/Chrome\//);
  if (engine === 'webkit') expect(userAgent).not.toMatch(/Firefox\//);
});

// Deliberate rejections (detector positive controls, and the informational withScope probe in its own test) are the only
// page errors allowed; anything else uncaught fails the test.
test.afterEach(({ page }, testInfo) => {
  void page; // Playwright requires object destructuring of the fixtures argument
  const allowed = new Set(['deliberate control rejection']);
  if (testInfo.title.includes('known-defect-probe')) allowed.add('probe');
  expect(
    pageErrors.filter((m) => !allowed.has(m.replace(/^Error: /, ''))), // WebKit prefixes the error name
    'uncaught page errors',
  ).toEqual([]);
});

test('scenario list in the spec is exactly the scenario list in the fixture (no unlisted scenario)', async ({ page }) => {
  const names = await page.evaluate(() => (window as unknown as { __names: string[] }).__names);
  expect([...names].sort()).toEqual([...SCENARIOS, ...SPECIAL].sort());
});

for (const name of SCENARIOS) {
  test(`SecretBox in a native engine: ${name}`, async ({ page }) => {
    assertAllOk(name, await run(page, name));
  });
}

test('SecretBox in a native engine: console text forms show only the marker; object forms serialize to nothing', async ({ page }) => {
  const messages: ConsoleMessage[] = [];
  page.on('console', (m) => messages.push(m));
  await run(page, 'console-output');
  await expect.poll(() => messages.length).toBeGreaterThanOrEqual(8);
  const scan = (t: string): Promise<boolean> => page.evaluate((x) => (window as unknown as { __scan: (t: string) => boolean }).__scan(x), t);
  const byPrefix = (p: string): ConsoleMessage[] => messages.filter((m) => m.text().startsWith(p));
  const control = byPrefix('CONTROL');
  expect(control, 'positive control message arrived').toHaveLength(1);
  expect(await scan(control[0]?.text() ?? ''), 'control: the scanner detects the logged synthetic secret').toBe(true);
  // Text forms: what the engine's console renders for String(box), `${box}` and %s.
  const strs = byPrefix('STR');
  expect(strs).toHaveLength(2);
  for (const m of strs) {
    expect(m.text()).toContain('[SecretBox logged redacted]');
    expect(await scan(m.text())).toBe(false);
  }
  // `%s` substitution is engine-defined: Chromium/Firefox call String(box); WebKit prints only the class name.
  // Either way the rendered text may carry the marker or the class name, never bytes.
  const fmt = byPrefix('FMT');
  expect(fmt).toHaveLength(1);
  expect(fmt[0]?.text()).toMatch(/\[SecretBox logged redacted\]|SecretBox/);
  expect(await scan(fmt[0]?.text() ?? '')).toBe(false);
  // Object forms: the page-side console renders handles; what is observable from outside is the clone of each argument,
  // which for a box is an empty object. This re-checks cloning, not the devtools rendering.
  const objs = byPrefix('OBJ');
  expect(objs).toHaveLength(4);
  for (const m of objs) {
    expect(await scan(m.text())).toBe(false);
    for (const a of m.args()) {
      const v: unknown = await a.jsonValue();
      expect(await scan(JSON.stringify(v))).toBe(false);
    }
  }
  evidence.push({ scenario: 'console-output', checks: messages.length, failed: [] });
});

test('SecretBox native browser stress campaign (bounded, seeded)', async ({ page }) => {
  const r = await run(page, 'stress', { seed: Number(process.env['SECRETBOX_STRESS_SEED'] ?? 20261209) });
  stressEvidence = r;
  assertAllOk('stress', r);
  expect(r.counts, 'stress counts are pinned in the spec, not taken from the fixture').toEqual(EXPECTED_STRESS);
});

test.afterAll(({ browser }, testInfo) => {
  const dir = process.env['SECRETBOX_BROWSER_EVIDENCE_DIR'];
  if (dir === undefined) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${testInfo.project.name}.json`),
    `${JSON.stringify(
      {
        engine: testInfo.project.name,
        version: browser.version(),
        userAgent,
        complete: [...SCENARIOS, ...SPECIAL].every((n) => evidence.some((e) => e.scenario === n)) && evidence.every((e) => e.failed.length === 0),
        scenarios: evidence,
        stress: stressEvidence,
      },
      null,
      2,
    )}\n`,
  );
});
