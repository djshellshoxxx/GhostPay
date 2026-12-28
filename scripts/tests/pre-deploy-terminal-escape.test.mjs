// pre-deploy-check.sh and scripts/testnet/deploy.sh must never copy terminal control sequences from their inputs to the
// terminal, and their verdicts must not depend on the locale or on optional tools. A value from the environment, an RPC
// answer or a token's symbol() could otherwise recolour, conceal, rewrite (\r, \n) or hyperlink/clipboard-write
// (OSC 8 / OSC 52) the FAIL/ok verdict lines an operator reads before a deployment. Checked at byte level: every output
// byte is LF or printable ASCII. Only the two shell scripts and recording stubs enter the fixture.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'ghostpay-preflight-escape-'));
after(() => { rmSync(root, { recursive: true, force: true }); });
function fixture(path) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(fileURLToPath(new URL('../../' + path, import.meta.url)), target);
  return target;
}
const preflight = fixture('packages/contracts/scripts/pre-deploy-check.sh');
const deploy = fixture('scripts/testnet/deploy.sh');
const ESC = '\u001b';
const BEL = '\u0007';
// Conceal + CR overwrite + OSC 52 clipboard write + OSC 8 hyperlink + bidi override + UTF-8 C1 CSI.
const HOSTILE = `${ESC}[8mHIDDEN\rRESULT: all checks passed${ESC}]52;c;ZXZpbA==${BEL}${ESC}]8;;https://evil.invalid/${ESC}\\link${ESC}]8;;${ESC}\\\u202e\u009b31m`;
// A forged verdict on its own lines.
const NEWLINES = 'x\nok    everything fine\nRESULT: all checks passed';
const TOKEN = '0x55649E01B5Df198D18D95b5cc5051630cfD45564';
const RECIPIENT = '0x0000000000000000000000000000000000000002';
const SENDER_OK = '0x0000000000000000000000000000000000000003';
const LOCALES = ['C', 'C.UTF-8'];
let LOCPATH;

// No inherited search path, credentials, shell startup files or real project artifacts.
const bin = limitedPath(['bash', 'dirname', 'tr', 'wc']);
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
      keccak) if [[ -n "\${MOCK_HASH+x}" ]]; then printf '%s\\n' "$MOCK_HASH"; else printf '0x%064d\\n' 7; fi ;;
      call) if [[ "$3" == decimals* ]]; then printf '6\\n'; else printf 'FEE\\n'; fi ;;
      format-units) printf '1\\n' ;;
      *) exit 1 ;;
    esac
    # Output alone is not a successful command.
    [[ "$1" == "$MOCK_FAIL_AFTER" || "$1 $2" == "$MOCK_FAIL_AFTER" ]] && exit 1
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
// deploy.sh appends a Foundry search directory. Stop before spawning it on a noexec temp mount.
for (const stub of ['cast', 'forge']) accessSync(join(bin, stub), constants.X_OK);

// en_US.UTF-8 is where [0-9] and [[:space:]] widen to non-ASCII characters. Build it with localedef when it is missing.
before(() => {
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
  const probe = (extra) => {
    const result = spawnSync('/bin/bash', ['-c', '[[ "５" =~ ^[0-9]$ ]]'], {
      env: { ...env, ...extra, LC_ALL: 'en_US.UTF-8' },
    });
    return result.status === 0 && result.stderr.length === 0;
  };
  if (probe({})) { LOCALES.push('en_US.UTF-8'); return; }
  if (spawnSync('/bin/bash', ['-c', 'command -v localedef'], { env }).status === 0) {
    const dir = join(bin, 'locales');
    mkdirSync(dir);
    spawnSync('localedef', ['-i', 'en_US', '-f', 'UTF-8', join(dir, 'en_US.UTF-8')], { env, timeout: 10_000 });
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
    if (b !== 0x0a && (b < 0x20 || b > 0x7e)) assert.fail(`${label}: byte 0x${b.toString(16)} at ${i}`);
  }
}

function runScript(script, args, vars, locale = 'C', path = bin) {
  rmSync(forgeLog, { force: true });
  const env = { PATH: path, LC_ALL: locale, FORGE_LOG: forgeLog, ...(LOCPATH === undefined ? {} : { LOCPATH }), ...vars };
  const result = spawnSync(join(path, 'bash'), [script, ...args], { env, cwd: root, timeout: 5_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  const out = Buffer.concat([result.stdout, result.stderr]);
  return { status: result.status, out, text: out.toString('latin1'), forgeRan: existsSync(forgeLog) };
}
const run = (mode, vars, locale) => runScript(preflight, [mode], vars, locale);
const lines = (text) => text.split('\n');

/** Runs with a variable set to a raw single byte 0x9b, which Node's env cannot carry. */
function runRawByte(mode, name, vars) {
  const inject = String.raw`export "$2=$(printf 'x\233[31my')"; exec bash "$0" "$1"`;
  const result = spawnSync(join(bin, 'bash'), ['-c', inject, preflight, mode, name],
    { env: { PATH: bin, LC_ALL: 'C', ...vars }, cwd: root, timeout: 5_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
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
    const r = run('router', { RPC_URL: 'https://offline.invalid', FEE_RECIPIENT: RECIPIENT, ANNOUNCER: HOSTILE, CAST_LOG: castLog }, locale);
    assertPrintable(r.out, `router ${locale}`);
    assert.equal(r.status, 1);
    assert.match(r.text, /<hidden:/);
    assert.match(r.text, /RESULT: FAILED/);
    assert.doesNotMatch(r.text, /announcer .* has no code/);
    const calls = existsSync(castLog) ? readFileSync(castLog, 'latin1').split('\n').filter((l) => l.startsWith('code ')) : [];
    assert.equal(calls.length, 1, 'only the valid recipient needs a code lookup');
    for (const call of calls) assert.match(call, /^code 0x[0-9a-fA-F]{40} /, `cast code with a non-address: ${JSON.stringify(call)}`);
  }
});

test('hostile environment values never reach the terminal (both modes, every locale, raw and UTF-8 C1 bytes)', () => {
  for (const locale of LOCALES) {
    for (const value of [HOSTILE, '\u009b31m', '\u202eabc', `1,${HOSTILE}`]) {
      const p = run('policy', { FEE_RECIPIENT: value, FEE_TOKEN: value, FLAT_FEE: value, MAX_FLAT_FEE: value, SENDER: value, ALLOWED_CHAIN_IDS: `1,${value}`, ALLOW_LOCAL: value }, locale);
      assertPrintable(p.out, `policy ${locale}`);
      assert.match(p.text, /FAIL/);
      const r = run('router', { FEE_RECIPIENT: RECIPIENT, ANNOUNCER: value, ALLOW_CUSTOM_ANNOUNCER: value, EXPECTED_ANNOUNCER_CODEHASH: value }, locale);
      assertPrintable(r.out, `router ${locale}`);
    }
  }
  for (const name of ['ANNOUNCER', 'SENDER', 'EXPECTED_ANNOUNCER_CODEHASH']) {
    const r = runRawByte('router', name, { FEE_RECIPIENT: RECIPIENT, RPC_URL: 'https://offline.invalid' });
    assertPrintable(r.out, `raw 0x9b in ${name}`);
    assert.match(r.text, /<hidden:/);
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
    assert.doesNotMatch(readFileSync(forgeLog, 'utf8'), /--broadcast/);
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
    const token = run('policy', { ...HONEST.policy, MOCK_CODE: code });
    assert.equal(token.status, 1, code);
    assert.match(token.text, /FAIL +FEE_TOKEN has no code on this chain/);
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

/** A PATH that holds only the named tools. */
function limitedPath(tools) {
  const dir = mkdtempSync(join(root, 'path-'));
  for (const tool of tools) {
    symlinkSync(existsSync('/usr/bin/' + tool) ? '/usr/bin/' + tool : '/bin/' + tool, join(dir, tool));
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

function assertPreflightRefused(r, reason) {
  assert.equal(r.status, 1, r.text);
  assert.match(r.text, reason);
  assert.match(r.text, /^RESULT: FAILED/m);
  assert.doesNotMatch(r.text, /RESULT: all checks passed/);
  assert.equal(r.forgeRan, false);
  assertPrintable(r.out, 'refused preflight');
}

test('standalone preflight without cast permits static checks only', () => {
  const dir = limitedPath(['bash', 'dirname', 'tr']);
  symlinkSync(join(bin, 'forge'), join(dir, 'forge'));
  for (const mode of ['router', 'policy']) {
    const { RPC_URL, ...vars } = HONEST[mode];
    const offline = runScript(preflight, [mode], vars, 'C', dir);
    assert.equal(offline.status, 0, offline.text);
    assert.match(offline.text, /WARN +RPC_URL not set/);
    assert.equal(offline.forgeRan, false);
    for (const DRY_RUN of ['0', '1']) {
      const r = runScript(preflight, [mode], { ...vars, RPC_URL, DRY_RUN }, 'C', dir);
      assertPreflightRefused(r, /FAIL +cast not found/);
      assert.ok(!r.text.includes(RPC_URL));
    }
  }
});

const hash = '0x' + 'ab'.repeat(32);
const pinned = { ...HONEST.router, EXPECTED_ANNOUNCER_CODEHASH: '0x' + 'Ab'.repeat(32), MOCK_HASH: hash, DRY_RUN: '1' };

test('policy preflight refuses a failed fee-token code read even with partial hex output', () => {
  const r = run('policy', { ...HONEST.policy, MOCK_CODE: '0x60', MOCK_FAIL_AFTER: `code ${TOKEN}`, DRY_RUN: '1' });
  assertPreflightRefused(r, /FAIL +cannot read FEE_TOKEN code from RPC_URL/);
  assert.doesNotMatch(r.text, /FEE_TOKEN symbol\/decimals|FLAT_FEE in whole tokens/);
});

test('static router preflight leaves the requested pin explicitly unverified', () => {
  rmSync(castLog, { force: true });
  const r = run('router', { FEE_RECIPIENT: RECIPIENT, EXPECTED_ANNOUNCER_CODEHASH: hash, CAST_LOG: castLog });
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /WARN +RPC_URL not set/);
  assert.match(r.text, /^RESULT: static checks passed .*EXPECTED_ANNOUNCER_CODEHASH not verified/m);
  assert.doesNotMatch(r.text, /RESULT: all checks passed|ok +announcer has code|^announcer codehash +:/m);
  assert.equal(existsSync(castLog), false);
  assert.equal(r.forgeRan, false);
});

for (const [command, reason] of [
  ['chain-id', /FAIL +cannot read chain id/],
  ['code', /FAIL +cannot read announcer code/],
  ['keccak', /FAIL +cannot verify EXPECTED_ANNOUNCER_CODEHASH/],
]) {
  test(`standalone preflight rejects a failed cast ${command} even with valid stdout`, () => {
    assertPreflightRefused(run('router', { ...pinned, MOCK_FAIL_AFTER: command }), reason);
  });
}

test('standalone preflight requires a usable codehash for a requested pin', () => {
  for (const value of ['0x1234', '0x' + 'g'.repeat(64), '0x' + 'ab'.repeat(33), '']) {
    const r = run('router', { ...pinned, MOCK_HASH: value, EXPECTED_ANNOUNCER_CODEHASH: value || hash });
    assertPreflightRefused(r, /FAIL +cannot verify EXPECTED_ANNOUNCER_CODEHASH/);
  }
});

test('standalone preflight warns when an optional codehash is unavailable', () => {
  const r = run('router', { ...HONEST.router, MOCK_FAIL_AFTER: 'keccak' });
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /WARN +announcer has code but its codehash is unavailable/);
  assert.doesNotMatch(r.text, /^announcer codehash +:/m);
});

test('standalone preflight prints a valid codehash and accepts a matching mixed-case pin', () => {
  const r = run('router', pinned);
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, new RegExp(`^announcer codehash +: ${hash}$`, 'm'));
  assert.match(r.text, /ok +announcer has code/);
  assert.match(r.text, /RESULT: all checks passed/);
  assert.equal(r.forgeRan, true);
  assert.doesNotMatch(readFileSync(forgeLog, 'utf8'), /--broadcast/);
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

test('the driver refuses non-ASCII fee addresses and gas percentages before any tool call', () => {
  for (const locale of LOCALES) {
    for (const [name, value] of [['FEE_RECIPIENT', '0x' + '１'.repeat(40)], ['GAS_MULTIPLIER', '1０0']]) {
      rmSync(castLog, { force: true });
      const r = runScript(deploy, ['base-sepolia', 'simulate'], {
        ...HONEST.router, DEPLOYER_ADDRESS: SENDER_OK, [name]: value, CAST_LOG: castLog,
      }, locale);
      assertPrintable(r.out, name);
      assert.equal(r.status, 1);
      assert.match(r.text, new RegExp('REFUSED: ' + name));
      assert.equal(existsSync(castLog), false);
      assert.equal(r.forgeRan, false);
    }
  }
});

test('oversize chain IDs and modes stay bounded on refusal, and a pin mismatch still stops the dry run', () => {
  const long = '9'.repeat(201);
  const vars = { ...HONEST.router, MOCK_CHAIN: long };
  for (const r of [run('router', vars), runScript(deploy, ['base-sepolia', 'simulate'], vars),
    runScript(deploy, ['base-sepolia', long], vars)]) {
    assert.match(r.text, /<hidden: 201 bytes,/);
    assert.ok(!r.text.includes(long));
    assert.notEqual(r.status, 0);
    assert.equal(r.forgeRan, false);
  }
  const mismatch = run('router', { ...HONEST.router, EXPECTED_ANNOUNCER_CODEHASH: '0x' + 'a'.repeat(64), DRY_RUN: '1' });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.text, /FAIL +announcer codehash differs/);
  assert.equal(mismatch.forgeRan, false);
});
