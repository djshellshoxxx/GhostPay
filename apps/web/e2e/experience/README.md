# Browser experience checks

These specs walk the lean GitHub Pages build the way a first-time seller and payer would: keys, backup, invoice, payment,
scan and sweep. They run in Chromium, Firefox and WebKit at four sizes. Everything is local. The chain is a throwaway
anvil that poses as Base Sepolia, the keys are the public anvil development keys, and no real network is used.

Emulation is not a real device. A green run here says nothing about Safari on a phone, Tor Browser, a real wallet
extension or a screen reader.

## Run

Needs `npm ci --ignore-scripts && npm run build:libs`, plus Foundry (`forge`, `cast`, `anvil`) on `PATH`,
solc 0.8.28 in Foundry's cache (one online `forge build` in `packages/contracts` puts it there) and the browsers of the pinned
Playwright version (`npx playwright install --with-deps chromium firefox webkit`).

```bash
export EXPERIENCE_DIR="${TMPDIR:-/tmp}/ghostpay-experience"
bash e2e/experience/fixture.sh up
npx playwright test -c e2e/experience/playwright.config.ts --trace off --project=chromium-desktop
bash e2e/experience/fixture.sh down
```

Run these from `apps/web`. `fixture.sh` builds once and keeps serving the same bytes, so every engine and measurement tests
the same site. After a product change, run `down` and then `up`.

Projects are named `<engine>-<size>`: `chromium`, `firefox` or `webkit`, and `reflow-320` (320x640), `phone` (390x844),
`tablet` (768x1024) or `desktop` (1280x800).

| Variable | Default | Use |
|---|---|---|
| `EXPERIENCE_DIR` | `$TMPDIR/ghostpay-experience` | Fixture state, an absolute path. Give the same value to every command. |
| `EXPERIENCE_WEB_PORT`, `EXPERIENCE_RPC_PORT` | 4185, 8556 | Loopback ports |
| `EXPERIENCE_WORKERS` | 3 | Parallel browser workers |
| `EXPERIENCE_REPORT` | unset | Also write a JSON report to this path |

Specs end in `.exp.ts`, so the other Playwright configs, which collect `*.spec.ts`, never pick them up.

## Known defects

Some steps show defects that sit in files another change was holding when these specs were written. They are listed in
`known-defects.ts` with the file each one belongs to. Such a step does not turn the run red. It adds a `held defect`
annotation to the report, so read those before you call a run clean. Once a defect is fixed its step fails and tells you to
remove the entry.

## Speed

Run these while the fixture is up, before `fixture.sh down`.

```bash
node e2e/experience/size-budget.mjs "$EXPERIENCE_DIR/pages/site"
node e2e/experience/measure.mjs load "$EXPERIENCE_DIR/pages/site"
node e2e/experience/measure.mjs scan "$EXPERIENCE_DIR/pages/site"
```

`size-budget.mjs` exits 1 when a file is larger than `size-budget.json` allows (gzip bytes). Raise a limit only with a reason
in the pull request.

`load` throttles to a slow phone profile: 1.6 Mbit/s, 150 ms latency, 4x slower CPU. `scan` times the built scan worker and
prints a digest of what it found. A scanner change must keep that digest. Compare timings only on the same quiet machine.
