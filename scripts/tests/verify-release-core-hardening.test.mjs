import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateSbom, verifyDetachedSignature, verifyRelease, verifySignedPolicy } from '../release/verify-release-core.mjs';

const PRIMARY_FPR = '1111111111111111111111111111111111111111';
const SUBKEY_FPR = '2222222222222222222222222222222222222222';
const COMMIT = 'a'.repeat(40);

function withFakeGpg(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-fake-gpg-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const gpg = join(bin, 'gpg');
  writeFileSync(
    gpg,
    '#!/usr/bin/env node\n'
    + 'const args = process.argv.slice(2);\n'
    + 'if (args.includes("--import") || args.includes("--import-ownertrust")) process.exit(0);\n'
    + 'if (args.includes("--with-colons")) {\n'
    + `  process.stdout.write("pub:u:4096:1:${PRIMARY_FPR.slice(-16)}:1700000000:::u:::scESC::::::\\nfpr:::::::::${PRIMARY_FPR}:\\n");\n`
    + '  process.exit(0);\n'
    + '}\n'
    + 'if (args.includes("--verify")) {\n'
    + '  process.stdout.write(\n'
    + '    "[GNUPG:] GOODSIG 1111111111111111 Test Signer\\n"\n'
    + `    + "[GNUPG:] VALIDSIG ${SUBKEY_FPR} 2026-12-26 1798243200 0 4 0 1 8 00 ${PRIMARY_FPR}\\n"\n`
    + '  );\n'
    + '  process.exit(0);\n'
    + '}\n'
    + 'process.exit(1);\n',
  );
  chmodSync(gpg, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ''}`;
  try {
    fn(dir);
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('validateSbom rejects truncated or overlong even-length SHA-512 hex digests', () => {
  const bom = (hex) => Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [{
      type: 'library',
      name: 'demo',
      version: '1.0.0',
      hashes: [{ alg: 'SHA-512', content: hex }],
    }],
  }));
  const lock = Buffer.from(JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'root', version: '1.0.0' },
      'node_modules/demo': { version: '1.0.0' },
    },
  }));
  const shortRes = validateSbom(bom('ab'.repeat(32)), { lockfileBytes: lock });
  assert.ok(shortRes.errors.some((e) => /malformed SHA-512 hex digest/.test(e)), shortRes.errors.join('\n'));
  const longRes = validateSbom(bom('ab'.repeat(65)), { lockfileBytes: lock });
  assert.ok(longRes.errors.some((e) => /malformed SHA-512 hex digest/.test(e)), longRes.errors.join('\n'));
  const exactRes = validateSbom(bom('ab'.repeat(64)), { lockfileBytes: lock });
  assert.ok(!exactRes.errors.some((e) => /malformed SHA-512 hex digest/.test(e)), exactRes.errors.join('\n'));
});

test('verifyDetachedSignature extracts PGP signing subkey fingerprint and verifySignedPolicy revokes it', () => {
  withFakeGpg((dir) => {
    const trustDir = join(dir, 'trust');
    const artDir = join(dir, 'art');
    mkdirSync(trustDir, { recursive: true });
    mkdirSync(artDir, { recursive: true });
    const keys = join(trustDir, 'keys.asc');
    const sig = join(artDir, 'SHA256SUMS.asc');
    const policyPath = join(trustDir, 'policy.json');
    const policySig = join(trustDir, 'policy.json.asc');
    writeFileSync(keys, '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake\n-----END PGP PUBLIC KEY BLOCK-----\n');
    writeFileSync(sig, '-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----\n');
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      revokedSigners: [SUBKEY_FPR],
    }));
    writeFileSync(policySig, '-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----\n');

    const detached = verifyDetachedSignature({
      payloadBytes: Buffer.from('hello'),
      signaturePath: sig,
      pgpKeysPath: keys,
      artifactDirs: [artDir],
    });
    assert.equal(detached.ok, true, detached.error ?? '');
    assert.equal(detached.fingerprint, PRIMARY_FPR);
    assert.equal(detached.signingFingerprint, SUBKEY_FPR);

    const pol = verifySignedPolicy({
      policyPath,
      policySigPath: policySig,
      pgpKeysPath: keys,
      artifactDirs: [artDir],
      signers: [{ format: 'pgp', principal: detached.principal, fingerprint: detached.fingerprint, signingFingerprint: detached.signingFingerprint }],
      nowMs: Date.parse('2026-12-26T00:00:00Z'),
    });
    assert.equal(pol.status, 'revoked', JSON.stringify(pol));
    assert.ok(pol.errors.some((e) => /REVOKED/.test(e)));
  });
});

test('verifyRelease preserves downgrade-rejected policyStatus when policy also reports stale-warning', () => {
  withFakeGpg((dir) => {
    const trustDir = join(dir, 'trust');
    const artDir = join(dir, 'art');
    mkdirSync(trustDir, { recursive: true });
    mkdirSync(artDir, { recursive: true });
    const bundle = Buffer.from('fake-bundle');
    const bundleSha = createHash('sha256').update(bundle).digest('hex');
    const tarPath = join(artDir, 'ghostpay-v1.0.0.tar.gz');
    writeFileSync(tarPath, bundle);
    const manifestObj = {
      format: 'ghostpay-release-manifest/1',
      version: 'v1.0.0',
      commit: COMMIT,
      artifacts: { 'ghostpay-v1.0.0.tar.gz': { sha256: bundleSha, bytes: bundle.length } },
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj));
    const manifestSha = createHash('sha256').update(manifestBuf).digest('hex');
    const manifestPath = join(artDir, 'release-manifest.json');
    const sumsPath = join(artDir, 'SHA256SUMS');
    writeFileSync(manifestPath, manifestBuf);
    writeFileSync(sumsPath, `${bundleSha}  ghostpay-v1.0.0.tar.gz\n${manifestSha}  release-manifest.json\n`);
    const keys = join(trustDir, 'keys.asc');
    const policyPath = join(trustDir, 'policy.json');
    const policySig = join(trustDir, 'policy.json.asc');
    writeFileSync(keys, '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake\n-----END PGP PUBLIC KEY BLOCK-----\n');
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2026-12-01T00:00:00Z',
    }));
    writeFileSync(policySig, '-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----\n');

    const res = verifyRelease({
      tarballPath: tarPath,
      sumsPath,
      manifestPath,
      expectedCommit: COMMIT,
      minVersion: 'v2.0.0',
      policyPath,
      policySigPath: policySig,
      pgpKeysPath: keys,
      nowMs: Date.parse('2026-12-26T00:00:00Z'),
    });
    assert.equal(res.ok, false);
    assert.ok(res.warnings.length > 0, JSON.stringify(res));
    assert.equal(res.verdicts.policyStatus, 'downgrade-rejected', JSON.stringify(res));
  });
});

import { gzipSync } from 'node:zlib';
import { inspectTarGzBuffer, scanHtmlDocument } from '../release/verify-release-core.mjs';

function makeTarGz(entries) {
  const blocks = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, 'utf8');
    hdr.write('0000644\0', 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr.write('00000000000\0', 136, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr.write('0', 156, 'ascii');
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(hdr, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

const VALID_BUNDLE_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'">`;

test('scanHtmlDocument resets prev after closing quote so stray quote cannot hide following <script>', () => {
  const html = `<script src="a.js" "foo></script><script>alert(1)</script>`;
  const scan = scanHtmlDocument(html);
  assert.equal(scan.scripts.length, 2, `expected 2 scripts, got ${scan.scripts.length}: ${JSON.stringify(scan.scripts)}`);
  assert.equal(scan.scripts[1].body, 'alert(1)');
});

test('inspectTarGzBuffer enforces all CSP metas, exact directives, script-src-elem, entity/backslash URLs, iframe srcdoc, refresh, and stray quote reset', () => {
  const baseEntries = (indexHtml) => ({
    'ghostpay-web/index.html': indexHtml,
    'ghostpay-web/assets/app.js': 'export const ok = true;\n',
  });
  const baseHtml = `<!doctype html><html><head>${VALID_BUNDLE_CSP}</head><body><script src="./assets/app.js"></script></body></html>`;
  const cases = [
    ['second loose CSP', baseHtml.replace('</head>', `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'unsafe-inline'; object-src 'none'; base-uri 'none'"></head>`), /script-src/],
    ['broadened default-src', baseHtml.replace("default-src 'self'", "default-src 'self' https://evil.example"), /default-src/],
    ['script-src-elem override', baseHtml.replace("script-src 'self'", "script-src 'self'; script-src-elem 'unsafe-inline'"), /script-src-elem/],
    ['entity-encoded javascript href', baseHtml.replace('</body>', `<a href="&#106;avascript:alert(1)">x</a></body>`), /scheme|reference/],
    ['tab-split scheme href', baseHtml.replace('</body>', `<a href="java&#x09;script:alert(1)">x</a></body>`), /scheme|reference/],
    ['backslash non-relative src', baseHtml.replace('./assets/app.js', '\\\\evil.example/a.js'), /non-relative/],
    ['xlink:href external', baseHtml.replace('</body>', `<svg><image xlink:href="https://evil.example/x.svg"/></svg></body>`), /non-relative/],
    ['srcset external', baseHtml.replace('</body>', `<img srcset="./assets/app.js 1x, https://evil.example/x.png 2x"></body>`), /non-relative/],
    ['meta refresh', baseHtml.replace('</head>', `<meta http-equiv="refresh" content="0;url=https://evil.example/"></head>`), /non-relative|refresh/],
    ['iframe srcdoc', baseHtml.replace('</body>', `<iframe srcdoc="<script>alert(1)</script>"></iframe></body>`), /srcdoc/],
    ['stray quote in img tag hides script', baseHtml.replace('</body>', `<img src="./assets/app.js" "foo"><script>alert(1)</script></body>`), /inline <script>/],
  ];
  for (const [label, html, re] of cases) {
    const res = inspectTarGzBuffer(makeTarGz(baseEntries(html)), { strictBundle: true });
    assert.ok(res.errors.some((e) => re.test(e)), `${label}: expected ${re} in:\n${res.errors.join('\n')}`);
  }
});

test('inspectTarGzBuffer treats whitespace-padded CSP http-equiv values as missing', () => {
  const policy = `content="default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'"`;
  for (const tag of [
    `<meta http-equiv=" Content-Security-Policy" ${policy}>`,
    `<meta http-equiv="Content-Security-Policy " ${policy}>`,
    `<meta http-equiv="Content-Security-Policy\u00a0" ${policy}>`,
  ]) {
    const html = `<!doctype html><html><head>${tag}</head><body><script src="./assets/app.js"></script></body></html>`;
    const res = inspectTarGzBuffer(makeTarGz({
      'ghostpay-web/index.html': html,
      'ghostpay-web/assets/app.js': 'export const ok = true;\n',
    }), { strictBundle: true });
    assert.ok(res.errors.some((e) => /missing meta Content-Security-Policy/.test(e)), `${tag}: ${res.errors.join('\n')}`);
  }
});
