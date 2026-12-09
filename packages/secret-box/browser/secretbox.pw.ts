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
] as const;

const evidence: { scenario: string; checks: number; failed: string[] }[] = [];
let stressEvidence: ScenarioResult | undefined;

async function open(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
}

async function run(page: Page, name: string, params?: Record<string, unknown>): Promise<ScenarioResult> {
  return page.evaluate(
    ([n, p]) => (window as unknown as { __run: (n: string, p?: unknown) => Promise<ScenarioResult> }).__run(n as string, p),
    [name, params] as const,
  );
}

function assertAllOk(scenario: string, r: ScenarioResult): void {
  const failed = r.checks.filter((c) => !c.ok).map((c) => `${c.name}${c.detail ? ` -> ${c.detail}` : ''}`);
  evidence.push({ scenario, checks: r.checks.length, failed });
  expect(r.checks.length, `${scenario} must run checks`).toBeGreaterThan(0);
  expect(failed, `${scenario}: failing checks`).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await open(page);
});

for (const name of SCENARIOS) {
  test(`SecretBox in a native engine: ${name}`, async ({ page }) => {
    assertAllOk(name, await run(page, name));
  });
}

test('SecretBox in a native engine: console output never carries the secret (control detects it)', async ({ page }) => {
  const messages: ConsoleMessage[] = [];
  page.on('console', (m) => messages.push(m));
  await run(page, 'console-output');
  await expect.poll(() => messages.length).toBeGreaterThanOrEqual(7);
  const rendered: string[] = [];
  for (const m of messages) {
    rendered.push(m.text());
    for (const a of m.args()) rendered.push(JSON.stringify(await a.jsonValue().catch(() => null)));
  }
  const all = rendered.join('\n');
  const control = messages.filter((m) => m.text().startsWith('CONTROL'));
  expect(control, 'positive control message arrived').toHaveLength(1);
  // The control logs the synthetic secret as hex; the detector (hex needle) must see it in that message only.
  const hexNeedle = await page.evaluate(async () => {
    const H = await import('/harness.mjs');
    return H.hex(H.SECRET);
  });
  expect(control[0]?.text()).toContain(hexNeedle);
  const withoutControl = rendered.filter((t) => !t.includes('CONTROL') && !t.includes(hexNeedle)).join('\n');
  expect(withoutControl).not.toContain(hexNeedle);
  expect(all).toContain('redacted]');
  evidence.push({ scenario: 'console-output', checks: messages.length, failed: [] });
});

test('SecretBox native browser stress campaign (bounded, seeded)', async ({ page }) => {
  const r = await run(page, 'stress', { seed: Number(process.env['SECRETBOX_STRESS_SEED'] ?? 20261209) });
  stressEvidence = r;
  assertAllOk('stress', r);
});

test.afterAll(async ({ browser }, testInfo) => {
  const dir = process.env['SECRETBOX_BROWSER_EVIDENCE_DIR'];
  if (dir === undefined) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${testInfo.project.name}.json`),
    `${JSON.stringify({ engine: testInfo.project.name, version: browser.version(), scenarios: evidence, stress: stressEvidence }, null, 2)}\n`,
  );
});
