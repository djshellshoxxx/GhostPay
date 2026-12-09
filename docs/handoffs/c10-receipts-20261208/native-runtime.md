# C10 native browser runtime preparation

Environment-only support; no repository source, dependency version, lockfile, system package database, protected path or credentials changed. No privileged execution or validation bypass was used.

## WebKit

Pinned Playwright 1.64.1 / WebKit revision 2370 was already downloaded by the browser QA worker. Normal Playwright host validation initially refused missing GTK4/Graphene libraries. The standard `playwright install-deps webkit` attempt failed at its `su` authentication step. A separate unprivileged `apt-get download` attempt could not find packages because the local apt metadata is absent.

Downloaded four public Debian Trixie amd64 packages over HTTPS from the official Debian repository. Extracted them with `dpkg-deb -x` into `sysroot` in this scratch directory; no package scripts were executed. All downloaded SHA256 values match the official index at https://deb.debian.org/debian/dists/trixie/main/binary-amd64/Packages.xz. The exact package records are retained in `package-provenance.json`.

| Package | Version | SHA256 |
| --- | --- | --- |
| libcairo-script-interpreter2 | 1.18.4-1+b1 | `52b45eb6e49c53c0a35ef45555a9457b094482eafef27d27cd777b916a2f06de` |
| libgraphene-1.0-0 | 1.10.8-5 | `ddcf98f17f6c0a7c76974d7238be1468e59c186034c1b806638d32d9f446ea6e` |
| libgtk-4-1 | 4.18.6+ds-2 | `51ab1114a57702e703cce745c24caf5bd31ec1d2a900c72fd15fe47c6c030e68` |
| liblzo2-2 | 2.10-3+b1 | `f3032201fe2928a87e13f05ce256ff3ac2a7860c7e594dc51ae6d7348a4466ce` |

For subsequent C10 WebKit runs, prepend:

```bash
LD_LIBRARY_PATH=/workspace/scratch/0d3243ee1417/c10-native-runtime/sysroot/usr/lib/x86_64-linux-gnu
```

The normal Playwright validator remains enabled. A real headless launch, local HTML load, title read and button-focus assertion completed successfully. `webkit-launch.log` records:

```json
{"engine":"webkit","version":"27.2","title":"C10 native WebKit probe","buttonFocused":true}
```

This is engine readiness evidence, not application receipt workflow qualification. The browser QA worker owns the actual full/lean receipt suite.

## Chromium

One bounded normal retry used the pinned package CLI:

```bash
node node_modules/@playwright/test/cli.js install chromium-headless-shell
```

It failed (exit 1) with HTTP 403 for https://cdn.playwright.dev/builds/cft/156.0.8078.4/linux64/chrome-headless-shell-linux64.zip. The retained log is `chromium-install.log`. Installed Playwright 1.64.1 `cftUrl` in `node_modules/playwright-core/lib/coreBundle.js` specifies only that official CDN for CFT artifacts; no documented fallback was available. No alternate mirror, browser-version substitution, credential use or access-control workaround was attempted. Chromium remains unverified.

## Handed off

The verified WebKit runtime command was sent to the C10 browser QA worker and coordinator. Firefox remains managed by that worker. Artifacts in this directory are intermediate runtime preparation only.
