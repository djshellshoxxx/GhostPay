// pre-deploy-check.sh must never copy terminal control sequences from its inputs to the terminal. A value from the
// environment, an RPC answer or a token's symbol() could otherwise recolour, rewrite (\r) or hyperlink (OSC 8) the
// FAIL/ok verdict lines an operator reads before a deployment. Offline except for a mocked `cast`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';

const preflight = fileURLToPath(new URL('../../packages/contracts/scripts/pre-deploy-check.sh', import.meta.url));
const ESC = '\u001b';
const BEL = '\u0007';
// SGR colour, carriage return, bell and an OSC 8 hyperlink: each would change what the terminal shows.
const HOSTILE = `${ESC}[31mRED\rOVER${BEL}${ESC}]8;;https://evil.invalid/${ESC}\\link${ESC}]8;;${ESC}\\`;
// Bytes that must never reach stdout or stderr: C0 controls other than \n and \t, DEL, and C1 controls (raw or UTF-8).
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

const bin = mkdtempSync(join(tmpdir(), 'ghostpay-preflight-escape-'));
after(() => { rmSync(bin, { recursive: true, force: true }); });
// A hostile chain: the chain id, the token's symbol() and decimals() answers all carry control sequences.
writeFileSync(join(bin, 'cast'), `#!/bin/bash
H=$(printf '\\033[31mRED\\rOVER\\007\\033]8;;https://evil.invalid/\\033\\\\link\\033]8;;\\033\\\\')
case "$1" in
  chain-id) printf '%s\\n' "$H" ;;
  code) printf '0x6001\\n' ;;
  keccak) printf '%s\\n' "$H" ;;
  call) printf '%s\\n' "$H" ;;
  *) printf '%s\\n' "$H" ;;
esac
`, { mode: 0o700 });

function run(mode, vars) {
  const result = spawnSync('bash', [preflight, mode], { encoding: 'utf8', env: { PATH: `${bin}${delimiter}${process.env.PATH}`, LC_ALL: 'C', ...vars } });
  assert.equal(result.error, undefined);
  return `${result.stdout}${result.stderr}`;
}

const TOKEN = '0x55649E01B5Df198D18D95b5cc5051630cfD45564';
const RECIPIENT = '0x0000000000000000000000000000000000000002';

test('hostile environment values never reach the terminal (policy)', () => {
  const out = run('policy', { FEE_RECIPIENT: HOSTILE, FEE_TOKEN: HOSTILE, FLAT_FEE: HOSTILE, MAX_FLAT_FEE: HOSTILE, SENDER: HOSTILE, ALLOWED_CHAIN_IDS: `1,${HOSTILE}`, ALLOW_LOCAL: HOSTILE });
  assert.doesNotMatch(out, CONTROL, JSON.stringify(out));
  assert.doesNotMatch(out, /evil\.invalid/);
  assert.match(out, /FAIL/);
});

test('hostile environment values never reach the terminal (router)', () => {
  const out = run('router', { FEE_RECIPIENT: RECIPIENT, ANNOUNCER: HOSTILE, ALLOW_CUSTOM_ANNOUNCER: HOSTILE, EXPECTED_ANNOUNCER_CODEHASH: HOSTILE });
  assert.doesNotMatch(out, CONTROL, JSON.stringify(out));
  assert.doesNotMatch(out, /evil\.invalid/);
});

test('hostile RPC answers (chain id, codehash, token symbol/decimals) never reach the terminal', () => {
  for (const mode of ['router', 'policy']) {
    const out = run(mode, { RPC_URL: 'https://offline.invalid', FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '0' });
    assert.doesNotMatch(out, CONTROL, `${mode}: ${JSON.stringify(out)}`);
    assert.doesNotMatch(out, /evil\.invalid/, mode);
  }
});

test('ordinary printable values are still shown verbatim', () => {
  const out = run('policy', { FEE_RECIPIENT: RECIPIENT, FEE_TOKEN: TOKEN, FLAT_FEE: '0', MAX_FLAT_FEE: '10', ALLOWED_CHAIN_IDS: '8453, 10' });
  assert.match(out, new RegExp(`FEE_TOKEN +: ${TOKEN}`));
  assert.match(out, /ALLOWED_CHAIN_IDS +: 8453, 10/);
  assert.match(out, /MAX_FLAT_FEE +: 10/);
});

test('scripts/testnet/deploy.sh does not echo a hostile RPC chain id into its refusal', () => {
  const deploy = fileURLToPath(new URL('../testnet/deploy.sh', import.meta.url));
  // The mocked cast answers chain-id with control sequences; a stub forge only has to exist on PATH.
  writeFileSync(join(bin, 'forge'), '#!/bin/bash\nexit 0\n', { mode: 0o700 });
  const result = spawnSync('bash', [deploy, 'base-sepolia', 'simulate'], {
    encoding: 'utf8',
    env: { PATH: `${bin}${delimiter}${process.env.PATH}`, LC_ALL: 'C', FEE_RECIPIENT: RECIPIENT, RPC_URL: 'https://offline.invalid' },
  });
  assert.equal(result.error, undefined);
  const out = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, out);
  assert.match(out, /REFUSED: RPC_URL reports chain id '/);
  assert.doesNotMatch(out, CONTROL, JSON.stringify(out));
});
