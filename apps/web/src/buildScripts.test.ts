import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { canonicalManifestJson, loadDeployment, manifestDigest, validateManifest, verifyObjectManifestSignature } from '@ghostpay/chain-adapters';
import { keccak256, toBytes } from 'viem/utils';
import { ESLint, Linter } from 'eslint';
import { afterEach, describe, expect, it } from 'vitest';
import { BROAD, applyConnectSrc, connectSrc, parseOrigins } from '../scripts/csp.mjs';
import { emitEmbedSri } from '../scripts/embed-sri.mjs';
import { parseReleaseKeys, validateDeployments } from '../scripts/validate-deployments.mjs';
import { fakeManifestJson } from './test/fakeManifest';
import { prepareManifestFixture } from '../e2e/prepare-manifest.mjs';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'gp-build-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('validate-deployments (build step for the bundled manifests)', () => {
  it('accepts an empty directory and README, but requires release keys for deployment files', async () => {
    const d = tmp();
    expect(await validateDeployments(d)).toEqual([]);
    expect(await validateDeployments(join(d, 'missing'))).toEqual([]);
    writeFileSync(join(d, 'README.md'), 'x');
    writeFileSync(join(d, '84532.json'), fakeManifestJson(84532));
    expect((await validateDeployments(d)).join()).toMatch(/require at least one configured release verification key/);
  });
  it('fails the build for a wrong file name, a chain mismatch, bad JSON or an invalid manifest', async () => {
    const d = tmp();
    writeFileSync(join(d, 'base.json'), fakeManifestJson(84532));
    writeFileSync(join(d, '1.json'), fakeManifestJson(84532));
    writeFileSync(join(d, '2.json'), '{ nope');
    writeFileSync(join(d, '3.json'), JSON.stringify({ ...(JSON.parse(fakeManifestJson(3)) as object), feeBps: 100 }));
    writeFileSync(join(d, 'notes.txt'), 'x');
    const problems = await validateDeployments(d);
    expect(problems).toHaveLength(5);
    expect(problems.join('\n')).toMatch(/base\.json: only <chainId>\.json/);
    expect(problems.join('\n')).toMatch(/notes\.txt/);
  });
  it('with release keys, an unsigned or wrongly signed manifest fails the build', async () => {
    const sk = secp256k1.utils.randomSecretKey();
    const pub = hex(secp256k1.getPublicKey(sk, true));
    const d = tmp();
    writeFileSync(join(d, '84532.json'), fakeManifestJson(84532));
    expect((await validateDeployments(d, [pub])).join()).toMatch(/signature is missing or invalid/);
    const base = JSON.parse(fakeManifestJson(84532)) as Record<string, unknown>;
    const digest = Uint8Array.from((manifestDigest(validateManifest(base, 84532)).slice(2).match(/../g) ?? []).map((h) => parseInt(h, 16)));
    writeFileSync(join(d, '84532.json'), JSON.stringify({ ...base, signature: `0x${hex(secp256k1.sign(digest, sk, { prehash: false, lowS: true }))}` }));
    expect(await validateDeployments(d, [pub])).toEqual([]);
  });
  it.each(['', 'GhostPay/receipt/v1\n'])('refuses a structured manifest signed with foreign domain %j at build time', async (domain) => {
    const sk = secp256k1.utils.randomSecretKey();
    const pub = hex(secp256k1.getPublicKey(sk, true));
    const base = JSON.parse(fakeManifestJson(84532)) as Record<string, unknown>;
    const manifest = validateManifest(base, 84532);
    const d = tmp();
    const signDigest = (digest: string): string => {
      const bytes = Uint8Array.from(digest.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16));
      return JSON.stringify({ ...base, signature: `0x${hex(secp256k1.sign(bytes, sk, { prehash: false, lowS: true }))}` });
    };
    writeFileSync(join(d, '84532.json'), signDigest(manifestDigest(manifest)));
    expect(await validateDeployments(d, [pub])).toEqual([]);
    writeFileSync(join(d, '84532.json'), signDigest(keccak256(toBytes(domain + canonicalManifestJson(manifest)))));
    expect((await validateDeployments(d, [pub])).join()).toMatch(/signature is missing or invalid/);
  });
  it('parses release keys strictly', () => {
    expect(parseReleaseKeys(undefined)).toEqual([]);
    expect(parseReleaseKeys('')).toEqual([]);
    const k = `02${'ab'.repeat(32)}`;
    expect(parseReleaseKeys(` ${k.toUpperCase()} , ${k}`)).toEqual([k, k]);
    expect(() => parseReleaseKeys(Array.from({ length: 9 }, () => k).join(','))).toThrow(/at most 8/);
    expect(() => parseReleaseKeys('04' + 'ab'.repeat(64))).toThrow(/compressed/);
    expect(() => parseReleaseKeys('0xabc')).toThrow(/compressed/);
  });
});

describe('Playwright-only structured manifest fixture', () => {
  const template = fileURLToPath(new URL('../e2e/fixtures/84532.json', import.meta.url));
  it('prepares a verified new-domain manifest without changing the authored source fixture', () => {
    const original = readFileSync(template, 'utf8');
    const prepared = prepareManifestFixture({ tempRoot: tmp() });
    const text = readFileSync(join(prepared.directory, '84532.json'), 'utf8');
    expect(readFileSync(template, 'utf8')).toBe(original);
    expect(Object.keys(prepared).sort()).toEqual(['directory', 'publicKey']);
    expect(verifyObjectManifestSignature(loadDeployment(text, 84532), [prepared.publicKey]).status).toBe('valid');
    expect(canonicalManifestJson(loadDeployment(text, 84532))).toBe(canonicalManifestJson(loadDeployment(original, 84532)));
    const generated = JSON.parse(text) as Record<string, unknown>;
    const source = JSON.parse(original) as Record<string, unknown>;
    expect(generated['signature']).not.toBe(source['signature']);
  });
  it('has reproducible fixture bytes in separate temporary directories', () => {
    const a = prepareManifestFixture({ tempRoot: tmp() });
    const b = prepareManifestFixture({ tempRoot: tmp() });
    expect(a.directory).not.toBe(b.directory);
    expect(a.publicKey).toBe(b.publicKey);
    expect(readFileSync(join(a.directory, '84532.json'), 'utf8')).toBe(readFileSync(join(b.directory, '84532.json'), 'utf8'));
  });
  it('refuses a non-fixture deployment or a mismatched chain', () => {
    const d = tmp();
    const file = join(d, 'input.json');
    const original = JSON.parse(readFileSync(template, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...original, router: '0x5555555555555555555555555555555555555555' }));
    expect(() => prepareManifestFixture({ templateFile: file, tempRoot: d })).toThrow(/authored fake/);
    writeFileSync(file, JSON.stringify({ ...original, chainId: 1 }));
    expect(() => prepareManifestFixture({ templateFile: file, tempRoot: d })).toThrow(/chainId/);
  });
});

describe('connect-src tightening (S3-11)', () => {
  const page = `connect-src 'self' https:; worker-src 'self'`;
  it('leaves the broad default alone when no origins are configured', () => {
    expect(applyConnectSrc(page, [])).toBe(page);
    expect(connectSrc([])).toBe(BROAD);
  });
  it('replaces https: with exactly the configured origins', () => {
    const o = parseOrigins('https://rpc.example.org, https://other.example.org:8546/ ,https://rpc.example.org');
    expect(o).toEqual(['https://rpc.example.org', 'https://other.example.org:8546']);
    expect(applyConnectSrc(page, o)).toBe(`connect-src 'self' https://rpc.example.org https://other.example.org:8546; worker-src 'self'`);
  });
  it('rejects anything that is not a bare https origin, WebSocket origins included', () => {
    for (const bad of ['wss://a.test', 'ws://a.test', 'http://a.test', 'https://a.test/path', 'https://u:p@a.test', 'https://a.test/?q=1', 'ftp://a.test', 'nope', 'https://a.test/#x']) {
      expect(() => parseOrigins(bad)).toThrow(/GHOSTPAY_CONNECT_ORIGINS/);
    }
  });
});

// Salvaged from PR #836 (donor PR #249, 221cfa0d): strict origin validation before an origin is written into HTML/CSP/nginx text.
describe('connect-src origin validation is strict and never echoes input', () => {
  it('rejects wildcards, policy syntax, quoting and whitespace that URL() would repair or accept', () => {
    for (const bad of ['https://*.a.test', "https://a.test'", 'https://a.test;script-src', 'https://a test', 'https://a.test\\',
      'https://a.test"', 'https://a.test<x>', 'https://a.test`', 'https://a.$test', 'https://a_b.test', ' https://a.test/ ,', 'HTTPS://a.test:99999']) {
      expect(() => parseOrigins(bad), bad).toThrow(/GHOSTPAY_CONNECT_ORIGINS/);
    }
    expect(() => connectSrc(["https://a.test; script-src 'unsafe-inline'"])).toThrow(/GHOSTPAY_CONNECT_ORIGINS/);
    expect(parseOrigins('  ')).toEqual([]);
    expect(parseOrigins(undefined)).toEqual([]);
    expect(parseOrigins('https://[::1]:8545')).toEqual(['https://[::1]:8545']);
  });
  it('does not echo a mistaken path, query or userinfo that may carry an endpoint credential', () => {
    for (const bad of ['https://rpc.example/v2/SECRETfixture123', 'https://user:SECRETfixture123@rpc.example', 'https://rpc.example/?apikey=SECRETfixture123',
      "https://rpc.example';SECRETfixture123", 'not a url SECRETfixture123']) {
      let message = '';
      try { parseOrigins(bad); } catch (e) { message = (e as Error).message; }
      expect(message, bad).toMatch(/GHOSTPAY_CONNECT_ORIGINS/);
      expect(message, bad).not.toContain('SECRETfixture123');
    }
  });
  it('accepted origins never contain CSP or HTML metacharacters (seeded light fuzz)', () => {
    let seed = 0xc59;
    const next = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const safe = 'ab9.-';
    const hostile = "-:/[]*;'\" <>`$,_@?#%\\";
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 3000; i++) {
      // Mostly valid hosts, with one hostile character injected half of the time, so both outcomes are exercised.
      let tail = 'a';
      const n = next() % 12;
      for (let j = 0; j < n; j++) tail += safe[next() % safe.length];
      if (next() % 2 === 0) {
        const at = next() % (tail.length + 1);
        tail = tail.slice(0, at) + hostile[next() % hostile.length] + tail.slice(at);
      }
      const raw = (next() % 2 === 0 ? 'https://' : 'wss://') + tail;
      let out: string[] | undefined;
      try { out = parseOrigins(raw); } catch { rejected += 1; continue; }
      for (const origin of out) { accepted += 1; expect(origin, raw).toMatch(/^https:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/); }
    }
    // A fuzz that only ever rejects (or only ever accepts) proves nothing.
    expect(accepted).toBeGreaterThan(200);
    expect(rejected).toBeGreaterThan(200);
  });
});

describe('GHOSTPAY_CONNECT_ORIGINS is applied to the built site (apply-csp, S3-11)', () => {
  const web = fileURLToPath(new URL('..', import.meta.url));
  const origins = 'https://rpc.example.org, https://relay.example.org:8443';
  const narrowed = "connect-src 'self' https://rpc.example.org https://relay.example.org:8443;";
  // The tracked sources stand in for their built copies: Vite copies _headers and keeps the meta policy as written.
  const shipped = {
    'index.html': readFileSync(join(web, 'index.html'), 'utf8'),
    _headers: readFileSync(join(web, 'public', '_headers'), 'utf8'),
  };
  const names = ['index.html', '_headers'] as const;
  const site = (files: Partial<Record<(typeof names)[number], string>> = shipped): string => {
    const dir = tmp();
    for (const name of names) if (files[name] !== undefined) writeFileSync(join(dir, name), files[name]);
    return dir;
  };
  const read = (dir: string, name: string): string => readFileSync(join(dir, name), 'utf8');
  const apply = (dir: string, value: string | undefined): { status: number | null; stderr: string } =>
    spawnSync(process.execPath, [join(web, 'scripts', 'apply-csp.mjs'), dir], { encoding: 'utf8', env: { ...process.env, GHOSTPAY_CONNECT_ORIGINS: value } });

  it('runs in npm run build, after the bundle scan', () => {
    const pkg = JSON.parse(readFileSync(join(web, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['postbuild']).toBe('node scripts/scan-bundle.mjs && node scripts/apply-csp.mjs');
  });
  it('leaves the default build byte for byte unchanged when the variable is unset or blank', () => {
    for (const value of [undefined, '', '  ']) {
      const dir = site();
      expect(apply(dir, value)).toMatchObject({ status: 0, stderr: '' });
      for (const name of names) expect(read(dir, name)).toBe(shipped[name]);
    }
  });
  it('replaces the broad connect-src in the meta CSP and _headers with exactly the configured origins', () => {
    const dir = site();
    expect(apply(dir, origins)).toMatchObject({ status: 0, stderr: '' });
    for (const name of names) expect(read(dir, name)).toBe(shipped[name].replace(`${BROAD};`, narrowed));
    for (const name of names) expect(read(dir, name)).toContain(narrowed);
  });
  it('fails and writes nothing when either file has nothing to replace', () => {
    for (const stale of names) {
      for (const content of [shipped[stale].replace(`${BROAD};`, `${BROAD} data:;`), shipped[stale].replace(`${BROAD};`, narrowed), undefined]) {
        const files = { ...shipped, [stale]: content };
        const dir = site(files);
        const out = apply(dir, origins);
        expect(out.status, stale).toBe(1);
        expect(out.stderr).toMatch(new RegExp(`apply-csp FAILED: .*${stale}`));
        for (const name of names) if (files[name] !== undefined) expect(read(dir, name)).toBe(files[name]);
      }
    }
  });
  it('fails on an invalid origin without writing or echoing it', () => {
    const dir = site();
    const out = apply(dir, 'https://rpc.example.org/v2/SECRETfixture123');
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/apply-csp FAILED: GHOSTPAY_CONNECT_ORIGINS/);
    expect(out.stderr).not.toContain('SECRETfixture123');
    for (const name of names) expect(read(dir, name)).toBe(shipped[name]);
  });
});

describe('release boundary: preserved scan-source code stays out of apps/web (audit L8-04)', () => {
  const RESTRICTED = ['createScanSource', 'createPir2Source', 'createLightSource', 'createQuorumSource', 'describeScanMode', 'SCAN_MODE_CLAIMS'];
  const web = fileURLToPath(new URL('..', import.meta.url));
  const repo = join(web, '..', '..');
  const ruleFor = async (cwd: string, file: string): Promise<Linter.RuleEntry | undefined> => {
    const eslint = new ESLint({ cwd, overrideConfigFile: join(repo, 'eslint.config.js') });
    const config = (await eslint.calculateConfigForFile(file)) as Linter.Config | undefined;
    return config?.rules?.['no-restricted-imports'];
  };

  it('ESLint refuses the preserved factories and claims in apps/web, from the app directory and from the root', async () => {
    const appFile = join(web, 'src', 'lib', 'scanPrivacy.ts');
    for (const cwd of [web, repo]) {
      const rule = await ruleFor(cwd, appFile);
      expect(rule, cwd).toBeDefined();
      const linter = new Linter();
      const lint = (code: string): string[] => linter.verify(code, [{ rules: { 'no-restricted-imports': rule } }], 'probe.js').map((m) => m.message);
      for (const name of RESTRICTED) {
        expect(lint(`import { ${name} } from '@ghostpay/scan-source';`).join('\n'), name).toMatch(new RegExp(`'${name}' import from '@ghostpay/scan-source' is restricted`));
      }
      expect(lint("import * as scan from '@ghostpay/scan-source';")).toHaveLength(1);
      expect(lint("export { createScanSource } from '@ghostpay/scan-source';")).toHaveLength(1);
      expect(lint("import { createIndexerSource, padWindow, ScanSourceError, TESTNET_CHAIN_IDS } from '@ghostpay/scan-source';")).toEqual([]);
    }
    // Scoped to apps/web: the package itself (and every other workspace) may use its own factories.
    expect(await ruleFor(repo, join(repo, 'packages', 'scan-source', 'src', 'create.ts'))).toBeUndefined();
  });

  it('limits the browser entry to the existing indexer and window helpers', async () => {
    const browser = await import('@ghostpay/scan-source/browser');
    const root = await import('@ghostpay/scan-source');
    const allowed = ['createIndexerSource', 'padWindow', 'ScanSourceError', 'TESTNET_CHAIN_IDS'] as const;
    expect(Object.keys(browser).sort()).toEqual([...allowed].sort());
    for (const name of allowed) expect(browser[name]).toBe(root[name]);
  });

  it('every restricted name is a real export of @ghostpay/scan-source', async () => {
    const mod = (await import('@ghostpay/scan-source')) as Record<string, unknown>;
    for (const name of RESTRICTED) expect(mod[name], name).toBeDefined();
  });
});

describe('embed SDK SRI (S3-10)', () => {
  it('writes a content-addressed copy, the SHA-384 SRI value and an immutable header rule', () => {
    const d = tmp();
    const body = 'console.log("embed v1");\n';
    writeFileSync(join(d, 'ghostpay-embed-v1.js'), body);
    writeFileSync(join(d, '_headers'), '/*\n  X: y\n');
    const r = emitEmbedSri(d);
    const sha256 = createHash('sha256').update(body).digest('hex');
    expect(r.file).toBe(`ghostpay-embed-v1.${sha256.slice(0, 12)}.js`);
    expect(r.integrity).toBe(`sha384-${createHash('sha384').update(body).digest('base64')}`);
    expect(readFileSync(join(d, r.file), 'utf8')).toBe(body);
    expect(JSON.parse(readFileSync(join(d, 'embed-sri.json'), 'utf8'))).toEqual(r);
    const headers = readFileSync(join(d, '_headers'), 'utf8');
    expect(headers).toContain(`/${r.file}\n  Access-Control-Allow-Origin: *\n  Cross-Origin-Resource-Policy: cross-origin\n  Cache-Control: public, max-age=31536000, immutable`);
    // different bytes, different name
    writeFileSync(join(d, 'ghostpay-embed-v1.js'), `${body}//`);
    expect(emitEmbedSri(d).file).not.toBe(r.file);
  });
  it('works without a _headers file and fails when the SDK is missing', () => {
    const d = tmp();
    expect(() => emitEmbedSri(d)).toThrow(/missing/);
    mkdirSync(join(d, 'x'));
    writeFileSync(join(d, 'ghostpay-embed-v1.js'), 'a');
    expect(emitEmbedSri(d).integrity).toMatch(/^sha384-/);
    expect(existsSync(join(d, '_headers'))).toBe(false);
  });
});
