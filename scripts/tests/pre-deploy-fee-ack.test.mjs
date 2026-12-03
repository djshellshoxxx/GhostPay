import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Offline probes (no RPC_URL). The configuration-digest path is covered by deploy-policy-preflight.test.mjs.
const script = fileURLToPath(new URL('../../packages/contracts/scripts/pre-deploy-check.sh', import.meta.url));
const token = '0x55649E01B5Df198D18D95b5cc5051630cfD45564';

function preflight(fee, acknowledgement) {
  const env = {
    PATH: process.env.PATH,
    FEE_RECIPIENT: '0x0000000000000000000000000000000000000002',
    FEE_TOKEN: token,
    FLAT_FEE: fee,
    MAX_FLAT_FEE: '10',
    FEE_TOKEN_FREEZE_ACK: acknowledgement,
  };
  const result = spawnSync('bash', [script, 'policy'], { env, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('positive fees require the exact token spelling used by the deployment script', () => {
  for (const acknowledgement of ['', token.toLowerCase(), '0x0000000000000000000000000000000000000003']) {
    const result = preflight('01', acknowledgement);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL +FLAT_FEE != 0 needs|FAIL +FEE_TOKEN_FREEZE_ACK must exactly match/);
  }
});

test('positive fees cannot pass offline even with the exact token acknowledgement', () => {
  const result = preflight('01', token);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FAIL +RPC_URL is required to verify FEE_TOKEN_FREEZE_ACK_CONFIG/);
});

test('zero fees need no acknowledgement and invalid fees never report zero', () => {
  assert.equal(preflight('000', '').status, 0);
  for (const fee of ['', 'invalid']) {
    const result = preflight(fee, '');
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /FLAT_FEE is 0/);
  }
});
