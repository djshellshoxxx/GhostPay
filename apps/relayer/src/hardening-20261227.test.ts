import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isPublicIp } from './alerts.js';
import { DailyBudget } from './budget.js';
import { FileStateBackend, StateError, decodeState } from './stateStore.js';
import { startHarness, type Harness } from './harness.testutil.js';

const dirs: string[] = [];
let harness: Harness | undefined;

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gp-relayer-hardening-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('relayer durability and safety regressions (2026-12-27)', () => {
  it('releases restored future-clamped DailyBudget reservations until the day rolls', () => {
    const DAY_MS = 86_400_000;
    let wall = 100 * DAY_MS;
    const mono = 1_000;
    const budget = new DailyBudget(1_000n, () => wall, { day: 105, spentWei: 100n }, () => mono);
    expect(budget.currentDay).toBe(100);
    expect(budget.remaining).toBe(900n);
    // Unrelated future day still ignored.
    budget.release(50n, 106);
    expect(budget.remaining).toBe(900n);
    // Original clamped day releases its reservation.
    budget.release(100n, 105);
    expect(budget.remaining).toBe(1_000n);
    // After rolling to the next day, the cleared clampedFromDay no longer applies.
    wall = 101 * DAY_MS;
    const b2 = new DailyBudget(1_000n, () => wall, { day: 105, spentWei: 100n }, () => mono);
    expect(b2.reserveDay(200n)).toEqual({ ok: true, day: 101 });
    b2.release(100n, 105);
    expect(b2.remaining).toBe(700n);
  });

  it('rejects 16-digit chain IDs above Number.MAX_SAFE_INTEGER in decodeState', () => {
    const doc = JSON.stringify({
      version: 1,
      chains: {
        '9007199254740992': { budget: { day: 1, spentWei: '0' }, sends: [] },
        '9007199254740993': { budget: { day: 1, spentWei: '0' }, sends: [] },
      },
    });
    expect(() => decodeState(doc)).toThrow(StateError);
  });

  it('refuses symlinks in FileStateBackend.read', () => {
    const dir = tmp();
    const real = join(dir, 'real.json');
    const link = join(dir, 'state.json');
    writeFileSync(real, '{"version":1,"chains":{}}', { mode: 0o600 });
    symlinkSync(real, link);
    expect(() => new FileStateBackend(link).read()).toThrow(StateError);
  });

  it('rejects IPv4-compatible, IPv4-translated, and local-use NAT64 IPv6 addresses', () => {
    for (const addr of ['::ffff:0:127.0.0.1', '64:ff9b:1::127.0.0.1', '::127.0.0.1', '::169.254.169.254']) {
      expect(isPublicIp(addr), addr).toBe(false);
    }
  });

  it('answers malformed HTTP request target with 400 invalid_url instead of 500', async () => {
    harness = await startHarness();
    const { port } = new URL(harness.url);
    const response = await new Promise<string>((resolve, reject) => {
      const sock = connect({ host: '127.0.0.1', port: Number(port) });
      let buf = '';
      sock.on('connect', () => { sock.write('GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); });
      sock.on('data', (chunk) => { buf += chunk.toString('utf8'); });
      sock.on('end', () => { resolve(buf); });
      sock.on('error', reject);
    });
    expect(response).toContain('HTTP/1.1 400');
    expect(response).toContain('invalid_url');
  });

  it('refuses zero gas price from the provider with 503 rpc_unavailable', async () => {
    harness = await startHarness();
    harness.fake.gasPrice = 0n;
    const reply = await fetch(`${harness.url}/v1/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chainId: 11155111,
        token: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
        owner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
        destination: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
        amount: '100',
      }),
    });
    expect(reply.status).toBe(503);
    expect(await reply.json()).toMatchObject({ error: { code: 'rpc_unavailable' } });
  });
});
