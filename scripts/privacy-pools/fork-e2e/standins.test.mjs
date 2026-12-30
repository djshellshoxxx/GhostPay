// Unit tests for the fork harness stand-ins. Run: node --test scripts/privacy-pools/fork-e2e/standins.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAspStandin, pageOf, prefixWithRoot } from './asp-standin.mjs';
import { createRelayerStandin } from './relayer-standin.mjs';
import { closedTransport } from './transport.mjs';

const sum = (leaves) => leaves.reduce((a, b) => a + b, 0n);
const SCOPE = 7n;
const BASE = 'https://asp.example';

test('a request to any other host is refused and recorded, never forwarded', async () => {
  const { transport, refused } = closedTransport({
    routes: { [BASE]: () => Promise.resolve(new Response('ok')) },
  });
  assert.equal(await (await transport.fetch(`${BASE}/x`)).text(), 'ok');
  await assert.rejects(
    transport.fetch('https://testnet-relayer.privacypools.com/relayer/request', { method: 'POST' }),
    /refused/,
  );
  assert.deepEqual(refused, ['https://testnet-relayer.privacypools.com']);
});

test('events pages are requested from 1 and answered from 0, as the live list does', () => {
  const events = [1, 2, 3, 4, 5];
  assert.deepEqual(pageOf(events, 1, 2), { page: 0, perPage: 2, total: 5, events: [1, 2] });
  assert.deepEqual(pageOf(events, 3, 2), { page: 2, perPage: 2, total: 5, events: [5] });
});

test('a list is cut back to the prefix that matches the root on chain, and refused if none does', () => {
  assert.deepEqual(prefixWithRoot([1n, 2n, 3n], 3n, sum), [1n, 2n]);
  assert.throws(() => prefixWithRoot([1n, 2n], 9n, sum), /root/);
});

function standin() {
  return createAspStandin({
    baseUrl: BASE,
    chainId: 11155111,
    aspLeaves: [10n],
    pools: new Map([
      [SCOPE, { stateLeaves: [1n, 2n], events: [{ type: 'deposit', precommitmentHash: '5' }] }],
    ]),
    forkActivity: () =>
      Promise.resolve({
        leaves: [3n],
        deposits: [{ precommitment: 6n, label: 11n, value: 100n, depositor: '0xd', txHash: '0xt' }],
      }),
  });
}
const get = async (asp, path, scope = SCOPE) => {
  const res = await asp.handle(new URL(`${BASE}/11155111/public/${path}`), {
    headers: { 'x-pool-scope': String(scope) },
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : undefined };
};

test('mt-leaves serves the set and the fork state tree; a deposit is listed as pending until approved', async () => {
  const asp = standin();
  assert.deepEqual((await get(asp, 'mt-leaves')).body, {
    aspLeaves: ['10'],
    stateTreeLeaves: ['1', '2', '3'],
  });
  const listed = (await get(asp, 'events?page=1&perPage=500')).body;
  assert.equal(listed.total, 2);
  assert.equal(listed.events[0].precommitmentHash, '6');
  assert.equal(listed.events[0].amount, '100');
  assert.equal(listed.events[0].reviewStatus, 'pending');
  asp.review(6n, 'approved');
  assert.equal((await get(asp, 'events?page=1&perPage=500')).body.events[0].reviewStatus, 'approved');
  asp.include([11n]);
  assert.deepEqual((await get(asp, 'mt-leaves')).body.aspLeaves, ['10', '11']);
  assert.deepEqual(asp.leaves(), [10n, 11n]);
});

test('anything but the two public lists is not served and is recorded', async () => {
  const asp = standin();
  assert.equal((await get(asp, 'deposits-by-label')).status, 404);
  assert.equal((await get(asp, 'mt-leaves', 8n)).status, 404);
  assert.deepEqual(asp.asked(), ['deposits-by-label', 'mt-leaves']);
});

function relayer(submitted) {
  return createRelayerStandin({
    chainId: 11155111,
    relayers: { 'https://r.example': { feeBPS: 10n, feeReceiver: `0x${'12'.repeat(20)}` } },
    submit: (body) => {
      submitted.push(body);
      return Promise.resolve(`0x${'ab'.repeat(32)}`);
    },
    now: () => 1_000,
  });
}
const post = (r, mode) => {
  r.setMode(mode);
  return r.handle(new URL('https://r.example/relayer/request'), {
    method: 'POST',
    body: JSON.stringify({ chainId: 11155111 }),
  });
};

test('a dropped request never reaches the chain; a lost response does', async () => {
  const submitted = [];
  const r = relayer(submitted);
  await assert.rejects(post(r, 'drop'), /lost/);
  assert.equal(submitted.length, 0);
  await assert.rejects(post(r, 'lose-response'), /lost/);
  assert.equal(submitted.length, 1);
  assert.equal((await (await post(r, 'ok')).json()).success, true);
  assert.equal(r.requests(), 3);
});

test('refuse-gas answers as upstream does above its relay gas limit, and sends nothing', async () => {
  const submitted = [];
  const answer = await (await post(relayer(submitted), 'refuse-gas')).json();
  assert.equal(answer.success, false);
  assert.match(answer.error, /^WithdrawalValidationError::RELAY_GAS_TOO_HIGH\(/);
  assert.equal(submitted.length, 0);
});
