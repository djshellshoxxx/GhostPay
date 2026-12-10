// Mirrors the exact-membership check used for ERC-20 QA in #753. The expected
// cases are independent of Playwright discovery so a removed case still fails.
import { fileURLToPath } from 'node:url';

export const specFile = fileURLToPath(new URL('../../../../apps/web/e2e/c07-durable-attempts.spec.ts', import.meta.url));
export const titles = [
  'serializes cross-tab payment requests and survives winning-tab close + reload',
  'survives wiped localStorage mirror via authoritative IndexedDB snapshot after reload',
  'fails closed without overwriting corrupt localStorage mirror across reload',
  'retains submitted transaction hash across reload with zero unexpected network egress',
];
export const browsers = ['chromium', 'firefox', 'webkit'];
export const viewports = {
  desktop: { width: 1280, height: 720 },
  mobile: { width: 390, height: 844 },
};

export function completeMatrix(tests) {
  const missing = new Set();
  for (const browser of browsers) {
    for (const size of Object.keys(viewports)) {
      for (const title of titles) missing.add(`${browser}-${size}/${title}`);
    }
  }
  for (const test of tests) {
    const project = test.parent.project();
    if (!project || test.location.file !== specFile || !missing.delete(`${project.name}/${test.title}`)) return false;
    const { browserName, viewport } = project.use;
    const [expectedBrowser, size] = project.name.split('-');
    const expectedViewport = viewports[size];
    if (browserName !== expectedBrowser || viewport?.width !== expectedViewport.width || viewport.height !== expectedViewport.height) return false;

    const [run] = test.results;
    if (test.expectedStatus !== 'passed' || test.outcome() !== 'expected' || test.results.length !== 1
      || run.status !== 'passed' || run.retry !== 0 || run.errors.length !== 0) return false;
  }
  return missing.size === 0;
}
