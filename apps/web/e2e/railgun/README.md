# Browser tests of the RAILGUN view

These specs run the built app with the real RAILGUN runtime and a local anvil chain (31337, test tokens only). They need no
public network, and they use no real keys or funds. The view is experimental and has had no external review.

```bash
npm run test:e2e:railgun -w @ghostpay/web
```

The run starts only when these are there. It never skips a test: it stops and names what is missing.

- `forge` and `anvil` v1.8.5 on `PATH`, or in `FORGE_BIN` and `ANVIL_BIN`
- the upstream contract source: `node scripts/integration/prepare-external-fixtures.mjs` (`RG_FIXTURES` names another folder)
- the dependencies of `tools/railgun-qualification` and `tools/railgun-runtime`: `npm ci --ignore-scripts` in each of them
- the circuit files of the runtime: `npm run artifacts` in `tools/railgun-runtime`
- no `.env` file in `apps/web`: Vite would read it, and git does not show it
- Chromium. `GHOSTPAY_CHROMIUM` or `RG_CHROMIUM` names the program.

The run first builds the packages that the app uses (into their own `dist`) and the runtime (into
`apps/web/test-results/railgun/runtime`) from the source of the commit, so an old build cannot be tested by mistake. Then it
makes five builds in `apps/web/test-results/railgun/builds` and scans each of them with the bundle scan: the default build,
the lean build, the build with the view and the pin of the runtime, one with a wrong pin, and one without a pin. Your own
`apps/web/dist` stays as it is. The chain and the server use free ports on `127.0.0.1`.

| Spec | What it covers |
|---|---|
| `railgun-gates.spec.ts` | RT-E01 to RT-E03: builds without the view, without a pin, with a wrong pin |
| `railgun-payments.spec.ts` | RT-E04 to RT-E08, ASMV-F1 to ASMV-F3, V5-FIX-1, W6-APPROVAL-1: deposit, request, withdrawal, reload, lock, wrong answers of the public wallet, an approval that it replaced or lowered |
| `railgun-recovery.spec.ts` | RT-R02 to RT-R05, V3-ASM-F2, E2E-RG-01: lost and old databases, a restore that is stopped |
| `railgun-storage.spec.ts` | RT-S07 to RT-S09, RT-S13 to RT-S15: two tabs, an aborted transaction, no space left, a page that is killed at a write, a payment record that does not open |
| `railgun-layout.spec.ts` | RT-E09: axe, sideways scroll and 44 px targets on the desktop, Pixel 7, iPhone SE, iPad Mini and in Arabic |

The device projects emulate the screen, touch and user agent on the Chromium engine. They are no test of WebKit or of a real
device. The sizes are measured for the controls in the main part of the page and in an open dialog, not for the frame of the
app around it.

A spec that shows a known defect is marked with `test.fail` and named in `KNOWN_DEFECTS` of `evidence.mjs`. There is none now.

Every spec also fails when a page asks another origin for something, or when the console has an error. The mark of a known
defect does not cover these errors. The browser uses no proxy, so a request to another host cannot leave the computer.

The specs show and type recovery words. So there is no trace, no video and no screenshot, and the error texts are cleaned. A
failed spec keeps the text of its pages without the words, and it keeps nothing while the page may show words that the spec
did not read.
Do not switch traces on for a run that you share.

## Evidence

```bash
node apps/web/e2e/railgun/evidence.mjs
```

This turns the report of the last complete run into `evidence/railgun-browser.json`. It refuses:

- a report from another commit, and a tree with changes (`--allow-dirty` allows them and writes it down)
- a run in which a required spec is missing, was skipped, failed, needed a second try, or is marked with `test.fail`
- a mark on any spec that is not in `KNOWN_DEFECTS` of `evidence.mjs`, and a run that does not show each defect of that list

When a known defect is fixed, take away its `test.fail` and move its id from `KNOWN_DEFECTS` to `REQUIRED`.
