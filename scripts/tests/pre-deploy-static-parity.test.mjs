// pre-deploy-check.sh must not pass inputs the forge deploy scripts refuse: exact EIP-55 spelling
// (_parseChecksummedAddress) and uint256 bounds (vm.parseUint). Offline: no RPC_URL, mocked cast.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';

const preflight = fileURLToPath(new URL('../../packages/contracts/scripts/pre-deploy-check.sh', import.meta.url));
// Synthetic EIP-55 vectors, verified with pinned Foundry cast 1.8.5 to-check-sum-address.
const token = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const recipient = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const announcer = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB';
const UINT256_MAX = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
const withCast = mkdtempSync(join(tmpdir(), 'ghostpay-preflight-parity-'));
const withoutCast = mkdtempSync(join(tmpdir(), 'ghostpay-preflight-nocast-'));
after(() => { rmSync(withCast, { recursive: true, force: true }); rmSync(withoutCast, { recursive: true, force: true }); });
const table = [token, recipient, announcer].map((a) => `    ${a.toLowerCase()}) printf '%s\\n' '${a}' ;;`).join('\n');
writeFileSync(join(withCast, 'cast'), `#!/bin/bash
[[ "$1" == to-check-sum-address ]] || exit 1
case "\${2,,}" in
${table}
  *) exit 1 ;;
esac
`, { mode: 0o700 });
// Minimal PATH without cast: bash and coreutils only.
for (const tool of ['tr', 'wc']) {
  const which = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(withoutCast, tool), `#!/bin/bash\nexec ${which} "$@"\n`, { mode: 0o700 });
}

const bash = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();

function run(mode, vars = {}, path = `${withCast}${delimiter}${process.env.PATH}`) {
  const result = spawnSync(bash, [preflight, mode], {
    encoding: 'utf8',
    env: { PATH: path, LC_ALL: 'C', FEE_RECIPIENT: recipient, FEE_TOKEN: token, FLAT_FEE: '0', MAX_FLAT_FEE: '0', ...vars },
  });
  assert.equal(result.error, undefined);
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test('zero-fee policy preflight passes checksummed addresses', () => {
  const r = run('policy');
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /ok +FEE_TOKEN uses its EIP-55 checksummed spelling/);
});

test('zero-fee policy preflight rejects a non-checksummed FEE_TOKEN or FEE_RECIPIENT', () => {
  for (const vars of [{ FEE_TOKEN: token.toLowerCase() }, { FEE_RECIPIENT: recipient.toLowerCase() }, { FEE_TOKEN: token.toUpperCase().replace('0X', '0x') }]) {
    const r = run('policy', vars);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /FAIL +FEE_(TOKEN|RECIPIENT) must use its exact EIP-55 spelling/);
  }
});

test('router preflight rejects a non-checksummed custom ANNOUNCER and FEE_RECIPIENT', () => {
  assert.equal(run('router', { ANNOUNCER: announcer, ALLOW_CUSTOM_ANNOUNCER: '1' }).status, 0);
  for (const vars of [{ ANNOUNCER: announcer.toLowerCase(), ALLOW_CUSTOM_ANNOUNCER: '1' }, { FEE_RECIPIENT: recipient.toLowerCase() }]) {
    const r = run('router', vars);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /must use its exact EIP-55 spelling/);
  }
});

test('without cast the spelling is reported as unverified, not as checked', () => {
  const r = run('policy', { FEE_TOKEN: token.toLowerCase() }, withoutCast);
  assert.match(r.output, /WARN +cast not found: cannot verify the EIP-55 spelling of FEE_TOKEN/);
  assert.doesNotMatch(r.output, /uses its EIP-55 checksummed spelling/);
});

test('fees above uint256 are rejected; uint256 max and padded values are accepted', () => {
  for (const vars of [{ MAX_FLAT_FEE: `${UINT256_MAX.slice(0, -1)}6` }, { MAX_FLAT_FEE: `1${UINT256_MAX}` }, { FLAT_FEE: `1${UINT256_MAX}`, MAX_FLAT_FEE: '0' }]) {
    const r = run('policy', vars);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /FAIL +(MAX_)?FLAT_FEE exceeds uint256/);
  }
  for (const vars of [{ MAX_FLAT_FEE: UINT256_MAX }, { MAX_FLAT_FEE: `000${UINT256_MAX}` }]) {
    const r = run('policy', vars);
    assert.equal(r.status, 0, r.output);
  }
});
