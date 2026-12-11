import { describe, expect, it } from 'vitest';
import { addressFor, key, rebuild, receiverCtx, receiverWallet, scenario, utxoFor } from './fixtures.testutil.js';
import { checkOriginal } from './receiver/checks.js';
import { buildProposal } from './receiver/contribute.js';
import { ReceiverSession } from './receiver/session.js';
import { checkFinalFeeRate, verifyProposal } from './sender/checks.js';
import { MAX_PSBT_BASE64, encodePsbt, inputOutpoint } from './psbt.js';
import { parsePayjoinUri, btcToSats } from './uri.js';
import { V1HttpTransport, type HttpHandler, type HttpListener } from './transport/v1-http.js';

const SEED = 0x42504a32;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s;
  };
}

const codeOf = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
    return 'none';
  } catch (e) {
    return (e as { code?: string }).code ?? `other:${e instanceof Error ? e.name : String(e)}`;
  }
};

describe('btc-payjoin audit regressions', () => {
  it('AUD-P1-03: verifyProposal rejects modified or non-default sighashType on sender inputs (including seeded sighash fuzz)', async () => {
    const s = await scenario({ params: { maxAdditionalFeeContributionSats: 1000n } });
    const senderOp = inputOutpoint(s.built.tx, 0);

    // Explicitly test SIGHASH_NONE | SIGHASH_ANYONECANPAY (0x82) and all dangerous non-default flags
    for (const badSighash of [0x02, 0x03, 0x81, 0x82, 0x83]) {
      const evil = rebuild(s.proposal, {
        mapInput: (inp, idx) => (inputOutpoint(s.proposal, idx) === senderOp ? { ...inp, sighashType: badSighash } : inp),
      });
      expect(await codeOf(() => verifyProposal(s.built.tx, evil, s.params, { paymentScript: s.paymentScript }))).toBe(
        'psbt_invalid',
      );
    }

    // Seeded fuzz across non-default sighash values (2..255)
    const rand = lcg(SEED);
    for (let i = 0; i < 32; i++) {
      const sht = 2 + (rand() % 254);
      const evil = rebuild(s.proposal, {
        mapInput: (inp, idx) => (inputOutpoint(s.proposal, idx) === senderOp ? { ...inp, sighashType: sht } : inp),
      });
      expect(await codeOf(() => verifyProposal(s.built.tx, evil, s.params, { paymentScript: s.paymentScript }))).toBe(
        'psbt_invalid',
      );
    }
  });

  it('AUD-P1-04: timed-out openReceiverSession requests are evicted and never served to ReceiverSession.serve', async () => {
    let handler!: HttpHandler;
    const listen = (h: HttpHandler): Promise<HttpListener> => {
      handler = h;
      return Promise.resolve({ url: 'http://127.0.0.1:1/pj', close: () => Promise.resolve() });
    };
    const tr = new V1HttpTransport({ listen, replyTimeoutMs: 15 });
    const rk = key('r-timeout');
    const addr = addressFor(rk, 'wpkh');
    const wallet = receiverWallet(rk, 'wpkh', [utxoFor(rk, 'wpkh', 50_000n)]);
    const rs = await tr.openReceiverSession({ address: addr, network: 'testnet', amountSats: 20_000n, expirySeconds: 120 });

    const s = await scenario({ noBuild: true });
    const origResp = await handler({ method: 'POST', query: 'v=1', body: s.built.psbt });
    expect(origResp.status).toBe(503);

    // After timeout, poll() must return null and ReceiverSession.serve must stay idle without exposing UTXOs
    expect(await rs.poll()).toBeNull();
    const session = new ReceiverSession(receiverCtx(wallet, addr, { amountSats: 20_000n, mode: 'interactive' }));
    expect(await session.serve(rs)).toBe('idle');
    expect(session.status).toBe('open');
  });

  it('AUD-P2-01 & AUD-P3-03: sendOriginal cancels oversized streams before buffering and rejects trailing # in v1 pj URL', async () => {
    const addr = addressFor(key('r-stream'), 'wpkh');
    let cancelled = false;
    let pulledChunks = 0;

    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulledChunks >= 10) {
          controller.close();
          return;
        }
        pulledChunks++;
        controller.enqueue(new Uint8Array(64 * 1024).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });

    const t = new V1HttpTransport({
      fetch: (() => Promise.resolve(new Response(hugeStream, { status: 200 }))) as unknown as typeof fetch,
    });
    const sess = await t.sendOriginal(
      { address: addr, pj: 'https://pj.example/p', outputSubstitution: true, network: 'testnet' },
      'ORIG',
      { v: 1, disableOutputSubstitution: false },
    );
    expect(await sess.poll()).toEqual({ error: 'transport_failed' });
    expect(cancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(5); // stopped at MAX_PSBT_BASE64 (plus 1 highWaterMark chunk), before all 10 chunks

    // AUD-P3-03: trailing '#' on v1 pj URL must fail uri_invalid
    expect(
      await codeOf(() =>
        t.sendOriginal(
          { address: addr, pj: 'https://pj.example/p#', outputSubstitution: true, network: 'testnet' },
          'ORIG',
          { v: 1, disableOutputSubstitution: false },
        ),
      ),
    ).toBe('uri_invalid');
  });

  it('AUD-P2-02: rejects 0 BTC, leading zeros, >21M BTC, raw #fragment, and dual pj+req-pj parameters', async () => {
    const addr = addressFor(key('uri-test'), 'wpkh');
    expect(await codeOf(() => btcToSats('0'))).toBe('uri_invalid');
    expect(await codeOf(() => btcToSats('0.00000000'))).toBe('uri_invalid');
    expect(await codeOf(() => btcToSats('01'))).toBe('uri_invalid');
    expect(await codeOf(() => btcToSats('21000000.00000001'))).toBe('uri_invalid');
    expect(await codeOf(() => btcToSats('99999999'))).toBe('uri_invalid');
    expect(btcToSats('21000000')).toBe(2_100_000_000_000_000n);

    expect(
      await codeOf(() => parsePayjoinUri(`bitcoin:${addr}?amount=1&pj=https%3A%2F%2Fa.example%2Fp#frag`, 'testnet')),
    ).toBe('uri_invalid');
    expect(
      await codeOf(() =>
        parsePayjoinUri(
          `bitcoin:${addr}?amount=1&pj=https%3A%2F%2Fa.example%2Fp&req-pj=https%3A%2F%2Fb.example%2Fp`,
          'testnet',
        ),
      ),
    ).toBe('uri_invalid');
  });

  it('AUD-P2-03: rejects/ignores invalid additionalFeeOutputIndex (-1, 0.5) and rejects non-finite/negative fee rates cleanly', async () => {
    const s = await scenario({ params: { maxAdditionalFeeContributionSats: 1000n } });

    // Negative / non-integer additionalFeeOutputIndex must never throw raw out-of-range error in buildProposal or verifyProposal
    for (const badIdx of [-1, 0.5, Number.NaN, 99]) {
      const prop = await buildProposal(
        s.checked,
        {
          v: 1,
          disableOutputSubstitution: false,
          additionalFeeOutputIndex: badIdx,
          maxAdditionalFeeContributionSats: 500n,
        },
        s.ctx,
      );
      expect(prop.contributed).toBe(true);
      expect(() =>
        verifyProposal(
          s.built.tx,
          s.proposal,
          {
            v: 1,
            disableOutputSubstitution: false,
            additionalFeeOutputIndex: badIdx,
            maxAdditionalFeeContributionSats: 500n,
          },
          { paymentScript: s.paymentScript },
        ),
      ).not.toThrow(/index|RangeError/i);
    }

    // Non-finite / negative fee rates fail with PayjoinError instead of RangeError
    for (const badRate of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(
        await codeOf(() =>
          buildProposal(
            s.checked,
            { v: 1, disableOutputSubstitution: false, minFeeRateSatPerVb: badRate },
            s.ctx,
          ),
        ),
      ).toBe('uri_invalid');
      expect(
        await codeOf(() =>
          buildProposal(s.checked, s.params, { ...s.ctx, maxContributionFeeRate: badRate }),
        ),
      ).toBe('uri_invalid');
      expect(
        await codeOf(() =>
          checkOriginal(s.built.psbt, { ...s.ctx, minOriginalFeeRate: badRate }),
        ),
      ).toBe('uri_invalid');
      expect(
        await codeOf(() =>
          checkFinalFeeRate(s.proposal, { v: 1, disableOutputSubstitution: false, minFeeRateSatPerVb: badRate }),
        ),
      ).toBe('uri_invalid');
    }

    // Sanity check MAX_PSBT_BASE64 remains intact
    expect(MAX_PSBT_BASE64).toBe(200_000);
    expect(encodePsbt(s.built.tx).length).toBeLessThan(MAX_PSBT_BASE64);
  });

  it('AUD-P1-04 & AUD-P2-01 stress: interleaved timed-out and live receiver requests + Content-Length pre-reject', async () => {
    let handler!: HttpHandler;
    const tr = new V1HttpTransport({
      listen: (h) => {
        handler = h;
        return Promise.resolve({ url: 'http://127.0.0.1:1/pj', close: () => Promise.resolve() });
      },
      replyTimeoutMs: 40,
    });
    const rk = key('r-stress');
    const addr = addressFor(rk, 'wpkh');
    const rs = await tr.openReceiverSession({ address: addr, network: 'testnet', amountSats: 20_000n, expirySeconds: 120 });

    // Park 2 requests that will time out
    const r1 = handler({ method: 'POST', query: 'v=1', body: 'EXPIRED_1' });
    const r2 = handler({ method: 'POST', query: 'v=1', body: 'EXPIRED_2' });
    expect((await r1).status).toBe(503);
    expect((await r2).status).toBe(503);

    // Send a 3rd live request while polling immediately
    const r3 = handler({ method: 'POST', query: 'v=1', body: 'LIVE_3' });
    const inc = await rs.poll();
    expect(inc?.originalPsbt).toBe('LIVE_3');
    await inc?.reply('PROPOSAL_3');
    expect(await r3).toMatchObject({ status: 200, body: 'PROPOSAL_3' });
    expect(await rs.poll()).toBeNull();

    // Content-Length exceeding MAX_PSBT_BASE64 cancels body before reading any chunks
    let readStarted = false;
    let headerStreamCancelled = false;
    const hugeHeaderStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          readStarted = true;
          controller.enqueue(new Uint8Array([65]));
        },
        cancel() {
          headerStreamCancelled = true;
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    const senderTr = new V1HttpTransport({
      fetch: (() =>
        Promise.resolve(
          new Response(hugeHeaderStream, {
            status: 200,
            headers: { 'Content-Length': String(MAX_PSBT_BASE64 + 1) },
          }),
        )) as unknown as typeof fetch,
    });
    const sess = await senderTr.sendOriginal(
      { address: addr, pj: 'https://pj.example/p', outputSubstitution: true, network: 'testnet' },
      'ORIG',
      { v: 1, disableOutputSubstitution: false },
    );
    expect(await sess.poll()).toEqual({ error: 'transport_failed' });
    expect(readStarted).toBe(false);
    expect(headerStreamCancelled).toBe(true);
  });
});
