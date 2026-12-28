"""Exercise the lab report with synthetic browser results, no device or network."""
import json
from pathlib import Path
import shutil
import subprocess
import unittest

HERE = Path(__file__).resolve().parent
CHECK_JS = HERE / "web" / "check.js"
NODE = shutil.which("node")

RUNNER = r"""
const fs = require('node:fs');
const vm = require('node:vm');

const scriptPath = process.argv[1];
const statuses = JSON.parse(process.argv[2]);
const labels = [
  'Secure browser context',
  'WebCrypto SHA-256 known-answer test',
  'Temporary browser storage round trip',
  'Temporary browser database (IndexedDB) round trip',
  'Browser tab coordination (Web Locks)',
];
const routes = [
  ['Home', 'home-h'],
  ['Seller keys', 'keys-h'],
  ['Create invoice', 'inv-h'],
  ['Pay', 'pay-h'],
  ['Scan and receive', 'scan-h'],
  ['Sweep', 'sw-h'],
  ['Public registry', 'reg-h'],
  ['Settings', 'set-h'],
  ['About and privacy', 'about-h'],
];

let activeRoute = 'home-h';
const navButtons = routes.map(([name, id]) => ({
  textContent: name,
  getAttribute(attr) {
    if (attr === 'aria-label') return name;
    if (attr === 'aria-current') return activeRoute === id ? 'page' : null;
    return null;
  },
  click() { activeRoute = id; },
  getClientRects() { return [{}]; },
  getBoundingClientRect() { return { left: 0, right: 100, width: 100, height: 24 }; },
}));

const checkNodes = statuses.map((status, idx) => ({
  dataset: { result: status },
  parentNode: {
    querySelector(sel) {
      return sel === 'span' ? { textContent: labels[idx] || 'Additional check' } : null;
    },
  },
}));

const appDocument = {
  documentElement: { clientWidth: 1024, scrollWidth: 1024 },
  body: { scrollWidth: 1024 },
  querySelector(sel) {
    const match = /^main #(.+)$/.exec(sel);
    if (match && match[1] === activeRoute) {
      return { getBoundingClientRect() { return { height: 24 }; } };
    }
    return null;
  },
  querySelectorAll(sel) {
    if (sel === '.browser-checks-list strong[data-result]') return checkNodes;
    if (sel === 'nav button' || sel.startsWith('nav button,')) return navButtons;
    return [];
  },
};

// The lab opens GhostPay in a separate top-level tab. Only the lab owns the report.
const app = {
  document: appDocument,
  innerHeight: 768,
  requestAnimationFrame(cb) { cb(); },
  getComputedStyle() { return { visibility: 'visible' }; },
  close() { this.closed = true; },
};
const elements = new Map();
function getEl(id) {
  if (!elements.has(id)) elements.set(id, { value: '' });
  return elements.get(id);
}

let fakeNow = 0;
const sandbox = {
  document: { getElementById: getEl },
  window: { open: () => app },
  navigator: { userAgent: 'synthetic-test-agent' },
  fetch: async () => ({
    ok: true,
    json: async () => ({ source: '1'.repeat(40), tree_sha256: '2'.repeat(64) }),
  }),
  URL: {
    createObjectURL: () => 'blob:synthetic',
    revokeObjectURL: () => {},
  },
  Blob: class {},
  // Advance polling without spending twelve seconds on each missing-result case.
  Date: class extends Date { static now() { return fakeNow; } },
  setTimeout(cb, ms) { fakeNow += ms; cb(); },
};

vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), sandbox, { filename: scriptPath });
const btn = getEl('run');
btn.onclick().then(() => {
  if (!app.closed) throw new Error('Application tab was not closed');
  process.stdout.write(getEl('result').textContent);
});
"""


@unittest.skipUnless(NODE, "node is required to run web/check.js regression tests")
class CheckScriptTests(unittest.TestCase):
    def run_check(self, statuses):
        proc = subprocess.run(
            [NODE, "-e", RUNNER, str(CHECK_JS), json.dumps(statuses)],
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_accepts_all_five_passing_browser_self_checks(self):
        result = self.run_check(["pass"] * 5)
        self.assertEqual(result["status"], "pass")
        self.assertEqual(len(result["checks"]), 11)
        self.assertEqual(result["checks"][1]["name"], "Browser self-checks")
        self.assertEqual(result["checks"][1]["status"], "pass")
        self.assertEqual(len(result["checks"][1]["detail"]), 5)

    def test_fails_when_one_browser_check_does_not_pass(self):
        for index, status, label in [
            (1, "fail", "WebCrypto SHA-256 known-answer test"),
            (4, "unavailable", "Browser tab coordination (Web Locks)"),
        ]:
            with self.subTest(label=label, status=status):
                statuses = ["pass"] * 5
                statuses[index] = status
                result = self.run_check(statuses)
                self.assertEqual(result["status"], "fail")
                check = result["checks"][1]
                self.assertEqual(check["status"], "fail")
                self.assertIn(f"{label} = {status}", check["detail"])

    def test_includes_additional_checks_in_the_result(self):
        for status in ["pass", "fail"]:
            with self.subTest(status=status):
                result = self.run_check(["pass"] * 5 + [status])
                self.assertEqual(result["status"], status)
                self.assertEqual(result["checks"][1]["status"], status)
                self.assertIn(f"Additional check = {status}", result["checks"][1]["detail"])

    def test_fails_when_only_four_checks_are_rendered(self):
        result = self.run_check(["pass"] * 4)
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["checks"][1]["status"], "fail")
        self.assertEqual(result["checks"][1]["detail"], "Capability results unavailable")


if __name__ == "__main__":
    unittest.main()
