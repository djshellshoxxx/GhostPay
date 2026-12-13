import { createConnection } from 'node:net';
import fc from 'fast-check';
import { GuardedBreaker, LossBudget, TokenBucketLimiter } from '@ghostpay/relayer-guard';
import { afterAll, describe, expect, it } from 'vitest';
import { buildConfig } from './config.js';
import { RelayerError } from './errors.js';
import { FEE_TO, POOL, config, fakeChain, goodRequest } from './harness.testutil.js';
import { nullLogger } from './log.js';
import { PoolRelayerHttpServer } from './server.js';
import { PoolRelayerService } from './service.js';

function rawHttpGet(port: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const firstLine = text.split('\r\n', 1)[0] ?? '';
      const m = /^HTTP\/1\.1 (\d{3})\b/.exec(firstLine);
      const status = m ? Number(m[1]) : 0;
      const bodyIdx = text.indexOf('\r\n\r\n');
      resolve({ status, body: bodyIdx >= 0 ? text.slice(bodyIdx + 4) : '' });
    });
    sock.on('error', reject);
  });
}

describe('ZK20 QA2 Round-2 seeded fuzz campaigns (pool-relayer)', () => {
  let server: PoolRelayerHttpServer | undefined;

  afterAll(async () => {
    await server?.close();
    server = undefined;
  });

  it('Property 1 [seed=2026120904]: HTTP server handles smuggled/malformed request targets cleanly without HTTP 500', async () => {
    const cfg = config({ port: 0 });
    const service = new PoolRelayerService({
      config: cfg,
      chains: new Map([[31337, fakeChain()]]),
      verifyProof: () => Promise.resolve(true),
      limiter: new TokenBucketLimiter({ ratePerSecond: 10_000, burst: 10_000, maxKeys: 100 }),
      logger: nullLogger,
      receiptTimeoutMs: 10,
    });
    server = new PoolRelayerHttpServer({
      config: cfg,
      service,
      logger: nullLogger,
      newRequestId: () => 'aaaaaaaa-bbbb',
    });
    const { port } = await server.listen();

    const targetArb = fc.oneof(
      fc.constant('//evil.example/v1/info'),
      fc.constant('//127.0.0.1/healthz'),
      fc.constant('http://evil.example/v1/info'),
      fc.constant('https://evil.example/healthz'),
      fc.constant('/\\evil.example/v1/info'),
      fc.constant('*'),
      fc.constant('/%2e%2e/etc/passwd'),
      fc.constant('/healthz?ignored=1'),
      fc.constant('/v1/info'),
      fc.stringMatching(/^\/[A-Za-z0-9_.~/%?=&-]{0,32}$/).filter((s) => !s.startsWith('//')),
    );

    await fc.assert(
      fc.asyncProperty(targetArb, async (target) => {
        const res = await rawHttpGet(port, target);
        expect(res.status).toBeGreaterThanOrEqual(200);
        expect(res.status).toBeLessThan(500);
        if (!target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\')) {
          expect(res.status).toBe(400);
          if (target !== '*') expect(res.body).toContain('bad_request');
        }
      }),
      { seed: 2026120904, numRuns: 60 },
    );
  });

  it('Property 2 [seed=2026120905]: queued gas spikes, receipt throws, and neutral breaker noise preserve LossBudget & probe liveness', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<'neutral' | 'gas_spike' | 'send_fail' | 'receipt_throw' | 'ok'>('neutral', 'gas_spike', 'send_fail', 'receipt_throw', 'ok'),
          { minLength: 2, maxLength: 8 },
        ),
        async (ops) => {
          const clock = { t: 0 };
          const breaker = new GuardedBreaker(
            { windowSize: 4, minSamples: 1, failureRatio: 0.5, cooldownMs: 1000, probeTimeoutMs: 1000, maxNeutralProbes: 1 },
            () => clock.t,
          );
          const limit = 250_000_000n;
          const loss = new LossBudget({ windowMs: 1e9, perKeyLimit: limit, globalLimit: limit, maxKeys: 10 });
          const cfg = buildConfig({
            pools: [{ chainId: 31337, pool: POOL, rate: { num: 1n, den: 1n } }],
            feeTo: FEE_TO,
            gasEstimate: 100_000n,
          });
          const chain = fakeChain(31337);
          const svc = new PoolRelayerService({
            config: cfg,
            chains: new Map([[31337, chain]]),
            verifyProof: () => Promise.resolve(true),
            breaker,
            limiter: new TokenBucketLimiter({ ratePerSecond: 10_000, burst: 10_000, maxKeys: 100 }),
            lossBudget: loss,
            logger: nullLogger,
            receiptTimeoutMs: 10,
          });

          let trackedSettled = 0n;
          const req = goodRequest();
          const fee = req.withdrawal.relayerFee;
          const baseGasLimit = 120_000n;
          const baseGasPrice = 1_000n;
          const reservedPerTx = baseGasLimit * baseGasPrice;

          for (let i = 0; i < ops.length; i += 1) {
            const op = ops[i];
            if (op === undefined) continue;
            if (breaker.state === 'open') clock.t += 1_000;
            if (op === 'neutral') {
              await breaker.run(() => Promise.resolve('noop'), () => 'neutral').catch(() => undefined);
              continue;
            }
            if (op === 'gas_spike') {
              let calls = 0;
              chain.getGasPrice = () => {
                calls += 1;
                return Promise.resolve(calls === 1 ? baseGasPrice : 10n ** 15n);
              };
              chain.state.send = 'ok';
              chain.waitForReceipt = () => Promise.resolve({ status: 'success', costWei: 77n });
            } else if (op === 'send_fail') {
              chain.getGasPrice = () => Promise.resolve(baseGasPrice);
              chain.state.send = 'fail';
              chain.waitForReceipt = () => Promise.resolve({ status: 'success', costWei: 77n });
            } else if (op === 'receipt_throw') {
              chain.getGasPrice = () => Promise.resolve(baseGasPrice);
              chain.state.send = 'ok';
              chain.waitForReceipt = () => Promise.reject(new Error('receipt-down'));
            } else {
              chain.getGasPrice = () => Promise.resolve(baseGasPrice);
              chain.state.send = 'ok';
              chain.waitForReceipt = () => Promise.resolve({ status: 'success', costWei: fee + 50_000_000n });
            }

            try {
              await svc.relay(req, { clientKey: 'qa2-fuzz', requestId: `qa2-${String(i)}` });
              if (op === 'ok') trackedSettled += 50_000_000n;
            } catch (e) {
              expect(e).toBeInstanceOf(RelayerError);
              const re = e as RelayerError;
              if (re.code === 'rpc_error' && op === 'receipt_throw') {
                trackedSettled += reservedPerTx;
              }
              if (re.code === 'loss_budget_exhausted') {
                expect(trackedSettled + reservedPerTx).toBeGreaterThan(limit);
              }
            }
            expect(trackedSettled).toBeLessThanOrEqual(limit);
          }

          // Recover: with fresh room in budget and neutral probes noisy while half-open, validated relay still closes breaker
          if (breaker.state === 'open') clock.t += 1_000;
          if (breaker.state === 'half_open') {
            await breaker.run(() => Promise.resolve('noise'), () => 'neutral').catch(() => undefined);
          }
          chain.getGasPrice = () => Promise.resolve(baseGasPrice);
          chain.state.send = 'ok';
          chain.waitForReceipt = () => Promise.resolve({ status: 'success', costWei: 0n });
          if (trackedSettled + reservedPerTx <= limit) {
            await expect(svc.relay(req, { clientKey: 'qa2-fuzz', requestId: 'qa2-recover' })).resolves.toMatchObject({ status: 'confirmed' });
            expect(breaker.state).toBe('closed');
          }
        },
      ),
      { seed: 2026120905, numRuns: 40 },
    );
  });
});
