# Static GhostPay over Tor

This recipe prepares a static nginx site and a Tor sidecar. It reuses the portable
hosting kit's verified archive extraction, header policy, v3 onion configuration,
network isolation and identity-volume contract. It starts no relayer or application
backend. Preparation makes no network requests and starts no services.

The legacy `deploy/docker-compose.yml --profile onion` includes a relayer. Use this
directory for the static browser application.

## 1. Supply a verified static artifact

Use the reviewed lean web build with its matching `_headers` file. Relative asset
URLs allow the same application to run at HTTPS and onion origins. Keys, settings,
storage and permissions remain separate for each browser origin.

Do not use the GitHub Pages output (`scripts/pages/build-pages.sh`): it removes `_headers`
and injects the Pages mirror banner. Build the lean app (`GHOSTPAY_LOCAL_BUILD_PROFILE=lean
npm run build --workspace @ghostpay/web`, the same build the `tor-static` workflow runs) and
package its `dist`. A lean build writes `ghostpay-lean-build.json` (the module report) into
`dist`. It is build evidence, not site content: move it out of the site before packaging and
check the release exclusions against the site first. From the repository root:

```sh
mv /absolute/reviewed/site/ghostpay-lean-build.json /absolute/evidence/
node scripts/release/verify-release-exclusions.mjs /absolute/evidence/ghostpay-lean-build.json /absolute/reviewed/site
node tools/portable-hosting-kit/bin/ghostpay-host.mjs validate /absolute/reviewed/site
node tools/portable-hosting-kit/bin/ghostpay-host.mjs package /absolute/reviewed/site \
  --out /absolute/releases/ghostpay-web.zip --label reviewed-build
```

The canonical Pages build removes `_headers`, because GitHub Pages cannot apply it.
A static nginx/onion artifact must preserve the matching build's response-header
policy; preparation refuses an archive without `_headers`. The hosting kit derives
nginx configuration from it. Do not loosen policy
to make an unsupported RPC endpoint work. Nginx does not serve `_headers` itself.

Publish the archive SHA-256 through the release's signed or otherwise independent
trusted channel. Preparation requires that value. A checksum obtained only beside
an untrusted download does not authenticate the publisher. Existing signed
deployment manifests and payment-enabling gates remain required.

## 2. Prepare without starting anything

Requirements: Node.js 22 or newer. Docker is not needed for preparation.

```sh
node deploy/tor-static/prepare.mjs \
  --archive /absolute/releases/ghostpay-web.zip \
  --expect-sha256 TRUSTED_64_CHARACTER_LOWERCASE_SHA256 \
  --out /absolute/deployments/ghostpay-onion-release
```

Replace the placeholder with the independently obtained hash. A missing or
mismatched hash refuses preparation. The output must be a new directory; existing
deployments are never replaced. Failed generation leaves no deployable output.
Review the resulting `START.md`, `host-config.json` and `container/` files.

The default `publicOrigin` is `null`: no onion address is invented. Explicit offline
initialization creates the identity; normal startup refuses to generate one. Once
known, set the public hostname in a copy of `host.example.json` and pass
`--config host.json` to prepare a new directory. Keep the same `mirrorLabel` so
Compose finds the same private identity volume. The generated read-only
`tor/expected-hostname` file pins the configured hostname separately from the image.
The shared validator requires a canonical v3 onion origin with a valid checksum.
The checksum catches malformed addresses; it does not establish service ownership.
Publish the intended address through a trusted signed channel.

Use `/` unless a dedicated origin needs a subpath. A different `basePath` requires
`--allow-subpath`; the entire origin must still serve only GhostPay. A subpath does
not isolate browser storage from other applications on the same host.

## 3. Review and validate containers

Use Docker Compose **2.24.4 or newer**. The final file uses documented `!reset` and
`!override` operators to remove published web ports and the web publishing network.
Older Compose must fail; do not omit this file. Docker's
[merge documentation](https://docs.docker.com/reference/compose-file/merge/)
defines these operators and their version requirement.

From the generated `container/` directory:

```sh
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml config
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml build --pull tor
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml run --rm --no-deps tor --check-runtime
```

The combined model has exactly the web and Tor services, without host-published
ports. Web joins only the internal `site_internal` network. Tor joins it and a
separate egress network. Site files are read-only; only Tor mounts the identity
volume. Both containers use non-root users, read-only filesystems, dropped
capabilities and `no-new-privileges`. Tor waits for nginx's health check.

The Tor image builds fixed source release **0.4.9.17**, with GPL puzzle support,
instead of relying on an older distribution Tor package. It checks the source
archive before extraction. Image construction and every start check the stable
version floor, PoW module and GPL support. Normal startup also requires a data
directory owned by the non-root user with mode `0700`, a complete private identity
matching the configured hostname, and valid torrc before connecting. Identity
verification uses Tor's key loader against a private temporary copy with
`DisableNetwork 1`; the live key files are never repaired or replaced. Failures do
not downgrade the transport or disable defenses.

The generated torrc enables v3 services, introduction rate limiting, adaptive PoW
and per-circuit stream limits. It exposes no SOCKS, control or relay port. These
mitigations do not guarantee availability under denial of service. Tor's
[DoS guidance](https://community.torproject.org/onion-services/advanced/dos/)
documents the capability checks and required GPL puzzle libraries.

The Docker build context allowlists only the Dockerfile and three startup scripts.
Accidental identity backups or other files in `tor/` are excluded. The identity is
generated later in a named volume, outside the image and web root.

## 4. Initialize and pin the identity offline

Run this only for a new service whose `publicOrigin` is still `null`:

```sh
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml -f compose.identity.yaml config
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml -f compose.identity.yaml run --rm --no-deps tor --initialize-identity
```

The offline override sets the Tor container's `network_mode` to `none`. The
initializer additionally uses a minimal torrc with `DisableNetwork 1`, numeric
loopback targets and no listener or control endpoint. Expected result: one public
hostname with a 56-character label ending in `.onion`, exit zero, and no running service.
Private files stay in the named volume. Any existing identity directory causes
refusal; initialization never overwrites a backup or creates a replacement for an
already configured origin.

Set `publicOrigin` in the reviewed host JSON to `http://` plus that hostname, with
no trailing slash. Keep `mirrorLabel` unchanged and prepare a new release directory
using `--config /absolute/reviewed/host.json`. From its `container/` directory:

```sh
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml -f compose.identity.yaml run --rm --no-deps tor --check-identity
```

Expected result: exit zero and no private output. A missing, malformed, wrong,
incomplete or mixed identity refuses startup. A copied `hostname` file alone cannot
pass: Tor derives the hostname from the copied keys, verifies the split keypair,
and the guard checks that Tor has not repaired or replaced either key file.
The expected hostname is the operator's public configuration, not a secret.

The implementation uses Tor's documented source behavior:
[`load_service_keys()`](https://tpo.pages.torproject.net/core/doc/tor/hs__service_8c_source.html)
loads onion keys and writes their derived hostname;
[`ed_key_init_from_file()`](https://tpo.pages.torproject.net/core/doc/tor/loadkey_8c_source.html)
derives and compares the public key against the secret. Tor's
[`DisableNetwork` manual](https://manpages.debian.org/unstable/tor/tor.1.en.html)
notes that configuration-time DNS may still occur, which is why the isolated
verification torrc uses numeric targets instead of the production `web` hostname.
The pinned binary must pass the real-container identity acceptance below; source
review and a mocked Tor process are not sufficient runtime evidence.

## 5. Authorized activation, backup and recovery

After reviewing the exact build and obtaining deployment authorization:

```sh
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml up -d
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml logs --tail=40 tor
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml exec tor cat /var/lib/tor/ghostpay/hostname
```

Use the normal **three** Compose files for activation; `compose.identity.yaml`
deliberately prevents network access and belongs only to offline identity commands.
Only `hostname` is public. Back up the `tor-data` volume while Tor is stopped, to
encrypted offline storage outside the repository, deployment output, build context
and web artifacts. Its private identity key permits impersonating the onion service.
The [Tor setup guide](https://community.torproject.org/onion-services/setup/)
explains identity directories, web targets and the hostname file.

Preserve the Compose project name in `container/compose.yaml` when changing output
directories. Compose uses that name to find the existing named volume. Restore the
same identity files with the restrictive owner/mode. Do not use `down --volumes`
for routine updates: it deletes the identity volume. Roll out updates with a new
image build, health checks and a retained identity backup.
Recreate/restart the Tor sidecar when recreating the web container: Tor resolves
the `web` target on startup and does not track a later container-address change.

### Encrypted backup and a separate restore test

These Bash commands require the `age` encryption tool and an offline backup
directory. They assume the default `mirrorLabel: ghostpay-onion`, no Compose
project-name override and the reviewed image shown above. Confirm the actual
`tor-data` volume name with `docker compose ... config` before substituting it.
The default volume name is `hk-ghostpay-onion_tor-data`.

```bash
set -o pipefail
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml stop tor
docker run --rm --pull never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --mount type=volume,source=hk-ghostpay-onion_tor-data,target=/var/lib/tor,readonly \
  --entrypoint tar ghostpay-static-tor:0.4.9.17 \
  -C /var/lib/tor -cf - ghostpay/hostname ghostpay/hs_ed25519_public_key ghostpay/hs_ed25519_secret_key \
  | age --passphrase -o /offline/ghostpay-onion-identity.tar.age
```

Expected result: both commands exit zero and the encrypted backup is created
outside every repository, deployment output and image context. Enter the
passphrase at `age`'s prompt; do not place it in a command or log. Record the public
hostname separately through the trusted operator channel.

Test restoration into a fresh, separate volume while the production identity
remains untouched:

```bash
docker volume create hk-ghostpay-onion-restore-test
age --decrypt /offline/ghostpay-onion-identity.tar.age \
  | docker run --rm -i --pull never --network none --read-only --cap-drop ALL \
      --security-opt no-new-privileges:true \
      --mount type=volume,source=hk-ghostpay-onion-restore-test,target=/var/lib/tor \
      --entrypoint /bin/sh ghostpay-static-tor:0.4.9.17 -c \
      'set -eu; umask 077; test ! -e /var/lib/tor/ghostpay; tar --no-same-owner --no-same-permissions -C /var/lib/tor -xf - ghostpay/hostname ghostpay/hs_ed25519_public_key ghostpay/hs_ed25519_secret_key; chmod 700 /var/lib/tor/ghostpay; chmod 600 /var/lib/tor/ghostpay/hostname /var/lib/tor/ghostpay/hs_ed25519_public_key /var/lib/tor/ghostpay/hs_ed25519_secret_key'
```

Use this public configuration in a local `compose.restore-test.yaml`:

```yaml
volumes:
  tor-data:
    name: hk-ghostpay-onion-restore-test
    external: true
```

Check the restored keys against the already pinned original origin:

```sh
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml -f compose.identity.yaml -f compose.restore-test.yaml run --rm --no-deps tor --check-identity
```

Expected result: exit zero, with no running service and no key output. A failed
restore check is not repaired by initializing a new identity. Preserve the backup,
check that all three files belong to the same service, and restore their ownership
to the container UID/GID `10001:10001`, directory mode `0700` and file modes `0600`.
This recipe refuses symlinks, hardlinked identity files and permissive modes.

The lock directory contains an `owner` record (PID of the checker process that holds the
lock, its process start time, kernel boot id and PID-namespace id). A finishing check removes
the lock only while that record is still its own, so it never removes another holder's lock. A later start reclaims a lock automatically, and says so on stderr,
only when that record proves the owner is gone: another boot, or the same boot and PID
namespace with no such process or a different start time (a reused PID). It never reclaims
a live owner's lock, a lock from another PID namespace (for example another container on
the same volume, which cannot be inspected), or a lock with a missing or malformed
record, and it refuses a `.ghostpay-identity-lock.reclaim` guard left by a crash during
reclaim. A killed container normally leaves a lock from another namespace, so it normally
needs the manual recovery below.

Manual lock recovery. If an interrupted operation leaves `.ghostpay-identity-lock`, the lock
directory still holds its `owner` record, so a plain `rmdir` fails. First prove that the
recorded holder is gone: stop the Tor service and confirm that no running container (no
`docker compose run` identity check or initializer) uses the identity volume.

```bash
docker compose -f compose.yaml -f tor/compose.tor.yml -f compose.onion.yaml stop tor
docker ps --filter volume=hk-ghostpay-onion_tor-data --format '{{.ID}} {{.Names}} {{.Status}}'
```

Expected result: the second command prints nothing. If it lists any container, stop here:
the holder may still be alive. Next, read the owner record without changing the volume:

```bash
docker run --rm --pull never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --mount type=volume,source=hk-ghostpay-onion_tor-data,target=/var/lib/tor,readonly \
  --entrypoint /bin/sh ghostpay-static-tor:0.4.9.17 -c \
  'cat /var/lib/tor/.ghostpay-identity-lock/owner; cat /proc/sys/kernel/random/boot_id'
```

The first line is the record `pid=... start=... boot=... ns=...`, the second the host's
current boot id. The holder is dead when its `boot=` differs from the current boot id, or when
its `ns=` is another container's PID namespace and the `docker ps` check above listed no
container. Only then remove the lock directory together with its `owner` record, and a
leftover `.ghostpay-identity-lock.reclaim` guard, in an offline container on the same volume:

```bash
docker run --rm --pull never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --mount type=volume,source=hk-ghostpay-onion_tor-data,target=/var/lib/tor \
  --entrypoint /bin/sh ghostpay-static-tor:0.4.9.17 -c \
  'set -eu; lock=/var/lib/tor/.ghostpay-identity-lock; test -d "$lock"; test ! -L "$lock"; rm -f -- "$lock/owner" "$lock/owner.tmp"; rmdir -- "$lock"; if [ -d "$lock.reclaim" ] && [ ! -L "$lock.reclaim" ]; then rmdir -- "$lock.reclaim"; fi'
```

Expected result: exit zero. `rmdir` refuses a lock that holds anything besides the owner
record; investigate such a lock instead of forcing it. Then run the `--check-identity` command above
before starting Tor. Never delete identity files to clear a
lock. Any `.ghostpay-identity-init.*` staging directory contains private material:
keep it private, inspect the completed `ghostpay` identity and retained backup,
and resolve the interrupted initialization explicitly. Normal startup does not
guess which incomplete identity to use.

Identity checks copy the private key files to a temporary directory under `/tmp`. The
check refuses to run (before copying any key byte) unless `stat -f -c %T` reports
`tmpfs` or `ramfs` for that directory. The generated compose files and
`identity-container.mjs` mount `/tmp` as `tmpfs` with `noexec,nosuid,nodev`; an operator
who runs the image another way must do the same. tmpfs can still be swapped to disk by the
host, so enable encrypted swap or no swap on the Docker host.

## 6. Offline runtime qualification

After building the reviewed image, from the repository root:

```sh
node --test scripts/tor/hosting-config.test.mjs scripts/tor/identity.test.mjs
node scripts/tor/identity-container.mjs ghostpay-static-tor:0.4.9.17 /absolute/evidence/identity.json
```

The container check creates disposable private volumes; every container has
`--network none`, and actual Tor processes also receive `DisableNetwork 1`. It
checks first initialization, the normal entrypoint, restart, recreation using the
same image, empty and wrong replacement volumes, a separate backup/restore copy,
mismatched keypairs and partial restores. It removes its private volumes before
success and records only pass/fail results and the image digest. It does not
publish an onion service. A new Tor binary/image still needs this check again;
recreation with an unchanged image is not an upgrade test for a different binary.

`--verify-config` remains syntax/topology validation and does not certify identity
loading. `--check-identity` is offline identity validation and does not certify Tor
bootstrap, real Tor Browser access, production recovery or payment behavior.

## 7. Browser acceptance and boundaries

Use current Tor Browser. Verify secure-context and WebCrypto availability on the
actual onion page before key or backup operations. Exercise the intended root or
subpath, record browser requests and confirm visible failure without a clearnet
redirect. A local hostname mapping, generic Chromium or fake SOCKS test is not
real-Tor proof.

Onion delivery does not establish privacy for external wallets, RPC services or
public-chain transactions. GhostPay cannot force an external wallet onto Tor or
prove its route. Existing RPC validation, consent and signed-manifest payment
refusals remain intact. This recipe does not silently enable HTTP onion RPC.

## Source pin and remaining qualification

Research date: **2026-11-19**. Tor's official download page and
[0.4.9.17 announcement](https://forum.torproject.org/t/security-release-0-4-9-17/22454)
identify that stable release. Tor's
[0.4.8 sunset announcement](https://blog.torproject.org/sunsetting-tor-048/)
documents that older series' end of life and planned compatibility cutoff.

| Input | Pin / provenance |
|---|---|
| Source URL | `https://dist.torproject.org/tor-0.4.9.17.tar.gz` |
| Source SHA-256 | `ff372c41ee7013557fe5b7acd96c909950b27a7959c59fcb87c02591682fabe2` |
| Hash source | [Buildroot maintainer's update](https://lists.busybox.net/pipermail/buildroot/2026-November/816677.html), explicitly copied from Tor's upstream checksum |
| Debian base | Existing hosting-kit `trixie-slim` digest; review/update it with the generated recipe |
| Runtime floor | Stable Tor `>= 0.4.9.17`, `pow: yes` and GPL puzzle support |

Authenticity. Besides the SHA-256 check, the build stage (`verify-source.sh`, tested in
`scripts/tor/source-verification.test.mjs`) requires a valid detached OpenPGP signature on
Tor's `tor-0.4.9.17.tar.gz.sha256sum` from a pinned maintainer **primary** key, and the signed
hash must equal the pin above. Any one pinned signer suffices. A signature by a pinned key that
gpg reports as revoked (`REVKEYSIG`/`KEYREVOKED`) is refused; a signature by an unpinned
co-signer whose key is not imported (`NO_PUBKEY`) is ignored rather than failing the check. The
tool also refuses extra list entries, a different file name, a link or a malformed fingerprint.

| Pinned signer | Primary fingerprint |
|---|---|
| David Goulet | `B74417EDDF22AC9F9E90F49142E86A2A11F48D36` |
| Alexander Faeroey | `1C1BC007A9F607AA8152C040BEA7B180B1491921` |

Provenance, checked on 2026-12-03: the fingerprints are from "Keys that CAN sign a release" in
the README of the Tor source repository (`tpo/core/tor`, main branch). That list shows
Alexander's *signing subkey* `514102454D0A87DB0767A1EBBE6A0531C18A9179` as link text but links
his primary `1C1BC007...`; the primary is pinned because gpg reports it as the signer's primary
key. Both signatures on the 0.4.9.17 list verified against keys fetched by fingerprint from
keys.openpgp.org, and the signed hash equals the pin above. Nick Mathewson (listed there as
`2133BC600AB133E1D826D173FE43009C4607B1FB`) did not sign 0.4.9.17 and is not pinned. Keys are
fetched at build time over HTTPS from keys.openpgp.org by fingerprint; a forged key cannot carry
a pinned primary fingerprint. Residual trust: the maintainers list is read from Tor's own
repository over TLS, and any key rotation needs a reviewed fingerprint update here, in the
Dockerfile and in `THIRD_PARTY.md`. The build needs network access to dist.torproject.org and
keys.openpgp.org; a failure to verify fails the image build.

The base image and Tor source are pinned. Debian packages (compiler, `gnupg` and runtime
libraries) are **not** version-pinned: `apt-get` takes the current trixie repository state
at build time, and pinning exact versions would break once Debian replaces them. Their
residual trust is Debian's signed archive over the pinned base image; only the build stage
carries `gnupg` and the compiler, and the runtime stage installs only
`libevent-2.1-7t64 libssl3t64 zlib1g passwd`. Distribution compiler/runtime packages are
installed at build time. The complete image is not bit-reproducible. Review newer
Tor security releases before rollout: a version floor cannot predict future fixes.
Local tests do not imply Docker execution, live onion reachability, Tor Browser
payment acceptance, external-wallet routing or a professional audit.
