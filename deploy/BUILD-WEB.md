# Building and verifying the static web bundle

The web app is a static SPA (`apps/web/dist`). Serve exactly the released bytes.

**Option A (recommended): use a release tarball.** Download `ghostpay-web-<ver>.tar.gz`, `SHA256SUMS`, `release-manifest.json` on a different machine than the server. Verify the signed tag, get the commit it points at, run the checks there and note the tarball's SHA-256:
```
scripts/verify-release.sh ghostpay-web-<ver>.tar.gz SHA256SUMS <40-hex-commit> release-manifest.json   # separate machine
gh attestation verify ghostpay-web-<ver>.tar.gz --repo <owner>/<repo> \
  --signer-workflow <owner>/<repo>/.github/workflows/release.yml --source-ref refs/tags/<tag> \
  --source-digest <40-hex-commit> --deny-self-hosted-runners                                         # separate machine
deploy/selfhost.sh --tarball ghostpay-web-<ver>.tar.gz --sums SHA256SUMS --commit <40-hex-commit> \
  --manifest release-manifest.json --expect-sha256 <tarball sha256 from the separate machine>
```
(CI: `.github/actions/release-verify`; with `verify-attestation: 'true'` it also needs `tag: <release tag>` and runs the same pinned `gh attestation verify` as `selfhost.sh`.) Hash checks alone do not prove authenticity; follow `docs/operators/release-and-verify.md` (signed tag, attestation). `selfhost.sh` refuses `--tarball` without `--manifest` and an authenticity check: `--expect-sha256` as above, or `--attest-repo <owner>/<repo> --tag <tag>` to run `gh attestation verify` on the server (needs `gh` and a token). It verifies a private copy, installs it, and then stops: type `start`, or re-run without `--tarball` (`--yes` never starts a bundle it installed in the same run).

**Option B: build yourself, reproducibly.**
```
git checkout <signed-tag> && git verify-tag <tag>
bash scripts/release-build.sh          # needs network for npm ci; output in release-out/
tar -xzf release-out/ghostpay-web-*.tar.gz -C /tmp/x && cp -a /tmp/x/ghostpay-web/. deploy/web-dist/
```
Compare the tarball hash with the published one (`scripts/repro-check.sh`). A bundle built from an untagged tree is for testing only.

**Narrowing `connect-src` (optional, off by default).** The shipped policy is `connect-src 'self' https:` because users choose their own RPC and relayer. If your deployment only needs a fixed set, name every origin when you build:

```
GHOSTPAY_CONNECT_ORIGINS=https://rpc.example.org,https://relayer.example.org npm run build -w apps/web
```

The last build step then rewrites the policy in `dist/index.html` and `dist/_headers` to `'self'` plus exactly those origins (bare `https://` origins, no paths) and fails if there is nothing to rewrite.

- The browser blocks any other endpoint typed into Settings until you rebuild. Editing only the host's headers is not enough, because the meta policy binds too.
- The nginx and Caddy headers are not rewritten. The meta policy limits the page, but background workers (the scanners) take their policy from their own response headers, so narrow `connect-src` in the header config you serve as well. A host that sends no policy header leaves the workers unrestricted.
- `scripts/pages/build-pages.sh` refuses the variable, the Docker images do not pass it in, and `npm run build:privacy-pools` ignores it (that local-only build has no post-build step).
- Published tarballs are built without it, so a build with it set has different hashes. `scripts/release-build.sh` inherits your environment: unset it to reproduce a release.
- It limits which hosts the page can connect to. It does not stop tampered code from navigating elsewhere, or a host from serving different files.

Checks the script runs: `index.html` present, no `*.map`. nginx serves the headers from `apps/web/public/_headers` (mirrored in `nginx/security-headers.conf`; keep both in sync when that file changes).
