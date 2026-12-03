// pre-deploy-check.sh and scripts/testnet/deploy.sh must never copy terminal control sequences from their inputs to the
// terminal. A value from the environment, an RPC answer or a token's symbol() could otherwise recolour, conceal,
// rewrite (\r) or hyperlink/clipboard-write (OSC 8 / OSC 52) the FAIL/ok verdict lines an operator reads before a
// deployment. Checked at byte level: every output byte is \n or printable ASCII. Offline except for a mocked `cast`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';

const preflight = fileURLToPath(new URL('../../packages/contracts/scripts/pre-deploy-check.sh', import.meta.url));
const deploy = fileURLToPath(new URL('../testnet/deploy.sh', import.meta.url));
const ESC = '\u001b';
const BEL = '\u0007';
// Conceal + CR overwrite + OSC 52 clipboard write + OSC 8 hyperlink + bidi override + UTF-8 C1 CSI.
const HOSTILE = `${ESC}[8mHIDDEN\rRESULT: all checks passed${ESC}]52;c;ZXZpbA==${BEL}${ESC}]8;;https://evil.invalid/${ESC}\\link${ESC}]8;;${ESC}\\‮\u009b31m`;
const TOKEN = '0x55649E01B5Df198D18D95b5cc5051630cfD45564';
const RECIPIENT = '0x0000000000000000000000000000000000000002';
const LOCALES = ['C', 'C.UTF-8'];

const bin = mkdtempSync(join(tmpdir(), 'ghostpay-preflight-escape-'));
after(() => { rmSync(bin, { recursive: true, force: true }); });
// A hostile chain, shaped like real cast: `code` of a non-address fails with empty stdout; a valid address has code.
// MOCK_PAYLOAD selects what every other answer carries: the HOSTILE string, a raw 0x9b byte, or UTF-8 C1 (c2 9b).
writeFileSync(join(bin, 'cast'), `#!/bin/bash
case "\${MOCK_PAYLOAD:-hostile}" in
  raw9b) H=$(printf 'x\\233[31my') ;;
  c1) H=$(printf 'x\\302\\233[31my') ;;
  *) H=$(printf '\\033[8mHIDDEN\\rRESULT: all checks passed\\033]52;c;ZXZpbA==\\007\\033]8;;https://evil.invalid/\\033\\\\link\\033]8;;\\033\\\\\\342\\200\\256') ;;
esac
case "$1" in
  code) if [[ "$2" =~ ^0x[0-9a-fA-F]{40}$ ]]; then printf '0x6001\\n'; else exit 1; fi ;;
  *) printf '%s\\n' "$H" ;;
esac
`, { mode: 0o700 });
writeFileSync(join(bin, 'forge'), '#!/bin/bash\nprintf "forge %s\\n" "$*" > "$FORGE_LOG"\nexit 0\n', { mode: 0o700 });

/** Every output byte must be LF or printable ASCII (0x20-0x7e). */
function assertPrintable(buf, label) {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b !== 0x0a && (b < 0x20 || b > 0x7e)) assert.fail(`${label}: byte 0x${b.toString(16)} at ${i}: ${JSON.stringify(buf.toString('latin1'))}`);
  }
}

function runScript(script, args, vars, locale = 'C') {
  const result = spawnSync('bash', [script, ...args], { env: { PATH: `${bin}${delimiter}${process.env.PATH}`, LC_ALL: locale, FORGE_LOG: join(bin, 'forge.log'), ...vars } });
  assert.equal(result.error, undefined);
  const out = Buffer.concat([result.stdout, result.stderr]);
  return { status: result.status, out, text: out.toString('latin1') };
}
const run = (mode, vars, locale) => runScript(preflight, [mode], vars, locale);

/** Runs with ANNOUNCER (or another variable) set to a raw single byte 0x9b, which Node's env cannot carry. */
function runRawByte(mode, name, vars) {
  const result = spawnSync('bash', ['-c', `export ${name}=$(printf 'x\\233[31my'); exec bash "$0" "$1"`, preflight, mode], { env: { PATH: `${bin}${delimiter}${process.env.PATH}`, LC_ALL: 'C', ...vars } });
  const out = Buffer.concat([result.stdout, result.stderr]);
  return { status: result.status, out, text: out.toString('latin1') };
}

test('router with RPC: a hostile ANNOUNCER is hidden in every line and its chain queries are skipped', () => {
  for (const locale of LOCALES) {
    const r = run('router', { RPC_URL: 'http://127.0.0.1:1', FEE_RECIPIENT: RECIPIENT, ANNOUNCER: HOSTILE }, locale);
    assertPrintable(r.out, `router ${locale}`);
    assert.equal(r.status, 1);
    assert.match(r.text, /<hidden:/);
    assert.match(r.text, /RESULT: FAILED/);
    assert.doesNotMatch(r.text, /announcer .* has no code/);
  }
});

test('hostile environment values never reach the terminal (both modes, both locales, raw and UTF-8 C1 bytes)', () => {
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

test('DRY_RUN=1 refuses a non-address SENDER without running forge', () => {
  const log = join(bin, 'forge.log');
  rmSync(log, { force: true });
  const r = run('router', { DRY_RUN: '1', RPC_URL: 'https://offline.invalid', FEE_RECIPIENT: RECIPIENT, SENDER: HOSTILE, MOCK_PAYLOAD: 'hostile' });
  assertPrintable(r.out, 'dry run');
  assert.equal(r.status, 1);
  assert.match(r.text, /FAIL +SENDER is not an address: <hidden:/);
  assert.equal(existsSync(log), false, 'forge must not run');
});

test('locale: non-ASCII digits never pass the address or decimal checks (FLAT_FEE=U+FF15)', () => {
  for (const locale of ['C', 'C.UTF-8', 'en_US.UTF-8']) {
    const r = run('policy', { FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '５', MAX_FLAT_FEE: '9' }, locale);
    assert.equal(r.status, 1, `${locale}: ${r.text}`);
    assert.match(r.text, /FAIL +FLAT_FEE unset or not a decimal integer/);
    const a = run('policy', { FEE_RECIPIENT: `0x${'１'.repeat(40)}`, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '0' }, locale);
    assert.equal(a.status, 1, `${locale}: ${a.text}`);
  }
});

test('scripts/testnet/deploy.sh does not echo a hostile RPC chain id into its refusal', () => {
  for (const payload of ['hostile', 'raw9b', 'c1']) {
    const r = runScript(deploy, ['base-sepolia', 'simulate'], { FEE_RECIPIENT: RECIPIENT, RPC_URL: 'https://offline.invalid', MOCK_PAYLOAD: payload });
    assert.equal(r.status, 1, r.text);
    assert.match(r.text, /REFUSED: RPC_URL reports chain id '<hidden:/);
    assertPrintable(r.out, `deploy ${payload}`);
  }
});
