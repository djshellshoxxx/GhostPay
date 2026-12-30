// pre-deploy-check.sh and scripts/testnet/deploy.sh must never copy terminal control sequences from their inputs to the
// terminal, and their verdicts must not depend on the locale or on optional tools. A value from the environment, an RPC
// answer or a token's symbol() could otherwise recolour, conceal, rewrite (\r, \n) or hyperlink/clipboard-write
// (OSC 8 / OSC 52) the FAIL/ok verdict lines an operator reads before a deployment. Checked at byte level: every output
// byte is \n or printable ASCII. Offline except for mocked `cast` and `forge`.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';

const preflight = fileURLToPath(new URL('../../packages/contracts/scripts/pre-deploy-check.sh', import.meta.url));
const deploy = fileURLToPath(new URL('../testnet/deploy.sh', import.meta.url));
const ESC = '\u001b';
const BEL = '\u0007';
// Conceal + CR overwrite + OSC 52 clipboard write + OSC 8 hyperlink + bidi override + UTF-8 C1 CSI.
const HOSTILE = `${ESC}[8mHIDDEN\rRESULT: all checks passed${ESC}]52;c;ZXZpbA==${BEL}${ESC}]8;;https://evil.invalid/${ESC}\\link${ESC}]8;;${ESC}\\‮\u009b31m`;
// A forged verdict on its own lines.
const NEWLINES = 'x\nok    everything fine\nRESULT: all checks passed';
const TOKEN = '0x55649E01B5Df198D18D95b5cc5051630cfD45564';
const RECIPIENT = '0x0000000000000000000000000000000000000002';
const SENDER_OK = '0x0000000000000000000000000000000000000003';
const LOCALES = ['C', 'C.UTF-8'];
let LOCPATH;

const bin = mkdtempSync(join(tmpdir(), 'ghostpay-preflight-escape-'));
after(() => { rmSync(bin, { recursive: true, force: true }); });
// A chain shaped like real cast: `code` of a non-address fails with empty stdout. MOCK_PAYLOAD selects the answers:
// hostile (default), raw9b, c1, nl (forged verdict lines), xpg (literal backslash escapes) or honest (a normal chain).
// Every call is appended to CAST_LOG when set.
writeFileSync(join(bin, 'cast'), `#!/bin/bash
[[ -n "\${CAST_LOG:-}" ]] && printf '%s\\n' "$*" >> "$CAST_LOG"
case "\${MOCK_PAYLOAD:-hostile}" in
  raw9b) H=$(printf 'x\\233[31my') ;;
  c1) H=$(printf 'x\\302\\233[31my') ;;
  nl) H=$(printf 'x\\nok    everything fine\\nRESULT: all checks passed') ;;
  xpg) H='\\033[8mX\\rRESULT: all checks passed' ;;
  honest)
    case "$1" in
      chain-id) printf '%s\\n' "\${MOCK_CHAIN:-84532}" ;;
      code) if [[ "$2" =~ ^0x[0-9a-fA-F]{40}$ && -z "\${MOCK_CODE_FAIL:-}" ]]; then printf '%s\\n' "\${MOCK_CODE:-0x6080604052}"; else exit 1; fi ;;
      keccak) printf '0x%064d\\n' 7 ;;
      call) if [[ "$3" == decimals* ]]; then printf '6\\n'; else printf 'FEE\\n'; fi ;;
      format-units) printf '1\\n' ;;
      *) exit 1 ;;
    esac
    exit 0 ;;
  *) H=$(printf '\\033[8mHIDDEN\\rRESULT: all checks passed\\033]52;c;ZXZpbA==\\007\\033]8;;https://evil.invalid/\\033\\\\link\\033]8;;\\033\\\\\\342\\200\\256') ;;
esac
case "$1" in
  code) if [[ "$2" =~ ^0x[0-9a-fA-F]{40}$ ]]; then printf '0x6001\\n'; else exit 1; fi ;;
  *) printf '%s\\n' "$H" ;;
esac
`, { mode: 0o700 });
writeFileSync(join(bin, 'forge'), '#!/bin/bash\nprintf "forge %s\\n" "$*" > "$FORGE_LOG"\nexit 0\n', { mode: 0o700 });
const forgeLog = join(bin, 'forge.log');
const castLog = join(bin, 'cast.log');

// en_US.UTF-8 is where [0-9] and [[:space:]] widen to non-ASCII characters. Build it with localedef when it is missing.
before(() => {
  const probe = (env) => spawnSync('bash', ['-c', '[[ "５" =~ ^[0-9]$ ]]'], { env: { ...process.env, ...env, LC_ALL: 'en_US.UTF-8' } }).status === 0;
  if (probe({})) { LOCALES.push('en_US.UTF-8'); return; }
  if (spawnSync('bash', ['-c', 'command -v localedef'], {}).status === 0) {
    const dir = join(bin, 'locales');
    mkdirSync(dir);
    spawnSync('localedef', ['-i', 'en_US', '-f', 'UTF-8', join(dir, 'en_US.UTF-8')]);
    if (probe({ LOCPATH: dir })) { LOCPATH = dir; LOCALES.push('en_US.UTF-8'); }
  }
});
const haveEnUs = () => LOCALES.includes('en_US.UTF-8');
function needEnUs(t) {
  if (haveEnUs()) return true;
  if (process.env.REQUIRE_LOCALE === '1') assert.fail('en_US.UTF-8 unavailable and REQUIRE_LOCALE=1');
  t.skip('en_US.UTF-8 unavailable');
  return false;
}

/** Every output byte must be LF or printable ASCII (0x20-0x7e). */
function assertPrintable(buf, label) {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b !== 0x0a && (b < 0x20 || b > 0x7e)) assert.fail(`${label}: byte 0x${b.toString(16)} at ${i}: ${JSON.stringify(buf.toString('latin1'))}`);
  }
}

function runScript(script, args, vars, locale = 'C', path = `${bin}${delimiter}${process.env.PATH}`) {
  rmSync(forgeLog, { force: true });
  const env = { PATH: path, LC_ALL: locale, FORGE_LOG: forgeLog, ...(LOCPATH === undefined ? {} : { LOCPATH }), ...vars };
  const result = spawnSync(path.includes(bin) ? 'bash' : join(path, 'bash'), [script, ...args], { env });
  assert.equal(result.error, undefined);
  const out = Buffer.concat([result.stdout, result.stderr]);
  return { status: result.status, out, text: out.toString('latin1'), forgeRan: existsSync(forgeLog) };
}
const run = (mode, vars, locale) => runScript(preflight, [mode], vars, locale);
const lines = (text) => text.split('\n');

/** Runs with a variable set to a raw single byte 0x9b, which Node's env cannot carry. */
function runRawByte(mode, name, vars) {
  const result = spawnSync('bash', ['-c', `export ${name}=$(printf 'x\\233[31my'); exec bash "$0" "$1"`, preflight, mode], { env: { PATH: `${bin}${delimiter}${process.env.PATH}`, LC_ALL: 'C', ...vars } });
  const out = Buffer.concat([result.stdout, result.stderr]);
  return { status: result.status, out, text: out.toString('latin1') };
}

/** Inputs that pass every check against the honest mock chain. */
const HONEST = {
  router: { MOCK_PAYLOAD: 'honest', RPC_URL: 'https://offline.invalid', FEE_RECIPIENT: RECIPIENT },
  policy: { MOCK_PAYLOAD: 'honest', RPC_URL: 'https://offline.invalid', FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '1', MAX_FLAT_FEE: '1' },
};

test('honest inputs pass in both modes and every locale (control for the refusals below)', () => {
  for (const locale of LOCALES) for (const mode of ['router', 'policy']) {
    const r = run(mode, HONEST[mode], locale);
    assert.equal(r.status, 0, `${mode} ${locale}: ${r.text}`);
    assertPrintable(r.out, `${mode} ${locale}`);
  }
});

test('router with RPC: a hostile ANNOUNCER is hidden, and cast is never asked for the code of a non-address', () => {
  for (const locale of LOCALES) {
    rmSync(castLog, { force: true });
    const r = run('router', { RPC_URL: 'http://127.0.0.1:1', FEE_RECIPIENT: RECIPIENT, ANNOUNCER: HOSTILE, CAST_LOG: castLog }, locale);
    assertPrintable(r.out, `router ${locale}`);
    assert.equal(r.status, 1);
    assert.match(r.text, /<hidden:/);
    assert.match(r.text, /RESULT: FAILED/);
    assert.doesNotMatch(r.text, /announcer .* has no code/);
    const calls = existsSync(castLog) ? readFileSync(castLog, 'latin1').split('\n').filter((l) => l.startsWith('code ')) : [];
    for (const call of calls) assert.match(call, /^code 0x[0-9a-fA-F]{40} /, `cast code with a non-address: ${JSON.stringify(call)}`);
  }
});

test('hostile environment values never reach the terminal (both modes, every locale, raw and UTF-8 C1 bytes)', () => {
  for (const locale of LOCALES) {
    for (const value of [HOSTILE, '\u009b31m', '‮abc', `1,${HOSTILE}`]) {
      const p = run('policy', { FEE_RECIPIENT: value, FEE_TOKEN: value, FLAT_FEE: value, MAX_FLAT_FEE: value, SENDER: value, ALLOWED_CHAIN_IDS: `1,${value}`, ALLOW_LOCAL: value }, locale);
      assertPrintable(p.out, `policy ${locale}`);
      assert.match(p.text, /FAIL/);
      const r = run('router', { FEE_RECIPIENT: RECIPIENT, ANNOUNCER: value, ALLOW_CUSTOM_ANNOUNCER: value, EXPECTED_ANNOUNCER_CODEHASH: value }, locale);
      assertPrintable(r.out, `router ${locale}`);
    }
  }
  for (const name of ['ANNOUNCER', 'SENDER', 'EXPECTED_ANNOUNCER_CODEHASH']) {
    const r = runRawByte('router', name, { FEE_RECIPIENT: RECIPIENT, RPC_URL: 'http://127.0.0.1:1' });
    assertPrintable(r.out, `raw 0x9b in ${name}`);
  }
});

test('hostile RPC answers (chain id, codehash, token symbol/decimals) never reach the terminal', () => {
  for (const locale of LOCALES) {
    for (const payload of ['hostile', 'raw9b', 'c1']) {
      for (const mode of ['router', 'policy']) {
        const r = run(mode, { RPC_URL: 'https://offline.invalid', FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '0', MOCK_PAYLOAD: payload }, locale);
        assertPrintable(r.out, `${mode} ${payload} ${locale}`);
        assert.match(r.text, /<hidden:/, `${mode} ${payload} ${locale}`);
      }
    }
  }
});

test('forged verdict lines (embedded \\n) in a value or an RPC answer are hidden, never printed as lines', () => {
  for (const locale of LOCALES) {
    const viaEnv = run('router', { ...HONEST.router, SENDER: NEWLINES }, locale);
    const viaRpc = run('router', { ...HONEST.router, MOCK_PAYLOAD: 'nl' }, locale);
    for (const [label, r] of [['env', viaEnv], ['rpc', viaRpc]]) {
      assertPrintable(r.out, `${label} ${locale}`);
      assert.match(r.text, /<hidden:/, `${label} ${locale}`);
      assert.equal(lines(r.text).filter((l) => l === 'ok    everything fine').length, 0, `${label} ${locale}`);
      // The only RESULT line is the script's own, with its fixed suffix; the forged bare line never appears.
      assert.equal(lines(r.text).filter((l) => l === 'RESULT: all checks passed').length, 0, `${label} ${locale}`);
      assert.equal(lines(r.text).filter((l) => l.startsWith('RESULT:')).length, 1, `${label} ${locale}`);
    }
  }
});

test('the 200-character cap: 200 printable characters are shown verbatim, 201 are hidden', () => {
  const at = (n) => 'a'.repeat(n);
  assert.match(run('policy', { FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '0', SENDER: at(200) }).text, new RegExp(`SENDER +: ${at(200)}\n`));
  const hidden = run('policy', { FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '0', SENDER: at(201) }).text;
  assert.match(hidden, /SENDER +: <hidden: 201 bytes, not plain printable text>/);
  assert.doesNotMatch(hidden, new RegExp(at(201)));
});

test('ordinary printable values are still shown verbatim', () => {
  const out = run('policy', { FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '10', ALLOWED_CHAIN_IDS: '8453, 10' }).text;
  assert.match(out, new RegExp(`FEE_TOKEN +: ${TOKEN}`));
  assert.match(out, /ALLOWED_CHAIN_IDS +: 8453, 10/);
  assert.match(out, /MAX_FLAT_FEE +: 10/);
});

test('DRY_RUN=1: a non-address SENDER fails and forge never runs; a valid SENDER passes and forge runs', () => {
  for (const mode of ['router', 'policy']) {
    for (const sender of [HOSTILE, 'notanaddr']) {
      const r = run(mode, { ...HONEST[mode], DRY_RUN: '1', SENDER: sender });
      assertPrintable(r.out, `dry run ${mode}`);
      assert.equal(r.status, 1, `${mode}: ${r.text}`);
      assert.match(r.text, /FAIL +SENDER is not an address/);
      assert.equal(r.forgeRan, false, `${mode}: forge must not run`);
    }
    const good = run(mode, { ...HONEST[mode], DRY_RUN: '1', SENDER: SENDER_OK });
    assert.equal(good.status, 0, `${mode}: ${good.text}`);
    assert.equal(good.forgeRan, true, `${mode}: forge must run`);
  }
});

test('locale: non-ASCII digits never pass the address or decimal checks under en_US.UTF-8', (t) => {
  if (!needEnUs(t)) return;
  const r = run('policy', { FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '５', MAX_FLAT_FEE: '9' }, 'en_US.UTF-8');
  assert.equal(r.status, 1, r.text);
  assert.match(r.text, /FAIL +FLAT_FEE unset or not a decimal integer/);
  const a = run('policy', { FEE_RECIPIENT: `0x${'１'.repeat(40)}`, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '0' }, 'en_US.UTF-8');
  assert.equal(a.status, 1, a.text);
});

test('ALLOWED_CHAIN_IDS trims only space and tab, and refuses a newline, in every locale', () => {
  for (const locale of LOCALES) {
    for (const ids of ['　31337', '\r31337', '31337\nX', '31337\n']) {
      const r = run('router', { ...HONEST.router, MOCK_CHAIN: '31337', ALLOWED_CHAIN_IDS: ids }, locale);
      assert.equal(r.status, 1, `${JSON.stringify(ids)} ${locale}: ${r.text}`);
      assertPrintable(r.out, `${JSON.stringify(ids)} ${locale}`);
    }
    assert.equal(run('router', { ...HONEST.router, MOCK_CHAIN: '31337', ALLOWED_CHAIN_IDS: ' 31337\t' }, locale).status, 0, locale);
  }
});

test('code checks: an unreadable recipient is not called an EOA, and malformed code is not code', () => {
  const unreadable = run('router', { ...HONEST.router, MOCK_CODE_FAIL: '1' });
  assert.match(unreadable.text, /WARN +cannot read FEE_RECIPIENT code from RPC_URL/);
  assert.doesNotMatch(unreadable.text, /FEE_RECIPIENT is an EOA/);
  for (const code of ['0xzz12', '0x6', '0x', 'x0x6080']) {
    const r = run('router', { ...HONEST.router, MOCK_CODE: code });
    assert.match(r.text, /FAIL +announcer 0x[0-9a-fA-F]{40} has no code on this chain/, code);
    assert.equal(r.status, 1, code);
  }
});

test('BASHOPTS=xpg_echo cannot make echo interpret backslash escapes in values', () => {
  const literal = '\\033[8mX\\rRESULT: all checks passed';
  const r = run('router', { ...HONEST.router, BASHOPTS: 'xpg_echo', SENDER: literal });
  assertPrintable(r.out, 'xpg router');
  assert.ok(r.text.includes('\\033[8m'), r.text);
  const d = runScript(deploy, ['base-sepolia', 'simulate'], { FEE_RECIPIENT: RECIPIENT, RPC_URL: 'https://offline.invalid', MOCK_PAYLOAD: 'xpg', BASHOPTS: 'xpg_echo' });
  assertPrintable(d.out, 'xpg deploy');
  assert.ok(d.text.includes('\\033[8m'), d.text);
});

/** A PATH that holds only the named tools (and the mocks). */
function limitedPath(tools) {
  const dir = mkdtempSync(join(bin, 'path-'));
  for (const tool of tools) {
    const where = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(where, join(dir, tool));
  }
  return dir;
}

test('show() needs no external tool: without wc a hostile value is still hidden', () => {
  const dir = limitedPath(['bash', 'dirname', 'cat', 'tr']);
  const r = runScript(preflight, ['router'], { FEE_RECIPIENT: RECIPIENT, SENDER: HOSTILE }, 'C', dir);
  assertPrintable(r.out, 'no wc');
  assert.match(r.text, /SENDER +: <hidden:/);
});

test('without tr the preflight refuses to run instead of failing open', () => {
  const dir = limitedPath(['bash', 'dirname', 'cat']);
  const r = runScript(preflight, ['router'], { FEE_RECIPIENT: RECIPIENT }, 'C', dir);
  assert.equal(r.status, 2, r.text);
  assert.doesNotMatch(r.text, /RESULT: all checks passed/);
});

test('scripts/testnet/deploy.sh: hostile chain id and mode are hidden; locale cannot widen its address checks', (t) => {
  for (const payload of ['hostile', 'raw9b', 'c1', 'nl']) {
    const r = runScript(deploy, ['base-sepolia', 'simulate'], { FEE_RECIPIENT: RECIPIENT, RPC_URL: 'https://offline.invalid', MOCK_PAYLOAD: payload });
    assert.equal(r.status, 1, r.text);
    assert.match(r.text, /REFUSED: RPC_URL reports chain id '<hidden:/);
    assertPrintable(r.out, `deploy ${payload}`);
  }
  const mode = runScript(deploy, ['base-sepolia', HOSTILE], { FEE_RECIPIENT: RECIPIENT });
  assert.notEqual(mode.status, 0);
  assertPrintable(mode.out, 'deploy mode');
  if (!needEnUs(t)) return;
  const wide = runScript(deploy, ['base-sepolia', 'simulate'], { ...HONEST.router, DEPLOYER_ADDRESS: `0x${'１'.repeat(40)}` }, 'en_US.UTF-8');
  assert.equal(wide.status, 1, wide.text);
  assert.match(wide.text, /REFUSED/);
  assert.equal(wide.forgeRan, false, 'forge must not run');
});
