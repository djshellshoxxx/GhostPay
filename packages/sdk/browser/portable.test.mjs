// After building the workspace libraries, run node --test packages/sdk/browser/portable.test.mjs.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { chromium } from '@playwright/test';
import { rolldown } from 'rolldown';

const bundle = await rolldown({ input: fileURLToPath(new URL('./entry.mjs', import.meta.url)), platform: 'browser' });
const { output } = await bundle.generate({ format: 'iife', name: 'GhostPay', codeSplitting: false });
await bundle.close();
assert.equal(output.length, 1);
const browser = await chromium.launch({ executablePath: process.env.GHOSTPAY_CHROMIUM });
after(() => browser.close());

async function isolatedPage(run, arg) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block', offline: true,
  });
  try {
    // A secure local context for Web Crypto. No server, external requests or link in the address bar.
    const shell = 'http://127.0.0.1:41793/';
    let unexpected = 0;
    await context.route('**/*', (route) => {
      if (route.request().url() === shell && route.request().isNavigationRequest()) {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Offline exchange</title>' });
      }
      unexpected++;
      return route.abort();
    });
    const page = await context.newPage();
    await page.goto(shell);
    await page.addScriptTag({ content: output[0].code });
    const result = await page.evaluate(run, arg);
    assert.equal(unexpected, 0);
    return result;
  } finally {
    await context.close();
  }
}

test('seller SDK → PNG QR images → independent payer checkout and SDK', { timeout: 30_000 }, async () => {
  const key = (n) => Uint8Array.of(...new Uint8Array(31), n);
  // Pin the synthetic seller independently of both the file and the QR images.
  const trusted = signerPublicKeyHex(key(7));
  const meta = 'st:eth:0x' + signerPublicKeyHex(key(3)) + signerPublicKeyHex(key(4));
  const images = await isolatedPage(async ({ secret, meta }) => {
    const { createClient, signerPublicKeyHex, serializePaymentRequestFile, qrMatrix, encodeMultipart } = GhostPay;
    const api = createClient().invoices;
    const signingKey = Uint8Array.from(secret);
    const invoice = api.build({
      chainId: 84532, signer: signerPublicKeyHex(signingKey), metaAddress: meta,
      fiat: { currency: 'USD', minorUnits: '0' }, token: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
      amountPolicy: { mode: 'fixed_token', tokenAmount: '9007199254740993' },
      quote: { source: 'seller:fixed', timestamp: 1800000000, expiresAt: 1800003600, maxSlippageBps: 0 },
      expiresAt: 1800003600, tax: { rateBps: 0, minorUnits: '0' }, feePolicy: 'seller_pays',
      memo: 'Private request 🌐', lineItems: [],
      bufferPolicy: { accepted: true, minWei: '1', maxWei: '1000000000000000', refund: 'none' },
    });
    const signed = api.sign(invoice, signingKey);
    signingKey.fill(0);
    const link = await api.toLink(signed, { encrypt: true });
    const file = serializePaymentRequestFile(link);
    return encodeMultipart(new TextEncoder().encode(file)).map((text) => {
      const { size, dark } = qrMatrix(text, 'M');
      const canvas = document.createElement('canvas');
      // Four pixels per module and a quiet zone of four modules on all sides.
      canvas.width = canvas.height = (size + 8) * 4;
      const g = canvas.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.fillStyle = '#000';
      dark.forEach((cell, i) => {
        if (cell) g.fillRect((4 + i % size) * 4, (4 + Math.floor(i / size)) * 4, 4, 4);
      });
      return canvas.toDataURL('image/png').split(',')[1];
    });
  }, { secret: [...key(7)], meta });
  assert.ok(images.length > 1);

  const checked = await isolatedPage(async ({ images, trusted }) => {
    const { createClient, parsePaymentRequestFile, decodeQrImage, Assembler } = GhostPay;
    const assembler = new Assembler();
    let result;
    for (const data of images) {
      const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
      const file = new File([bytes], 'frame.png', { type: 'image/png' });
      // Require the local PNG path without a platform detector or canvas readback.
      const text = await decodeQrImage(file, { env: {} });
      if (!text) throw new Error('QR image did not decode');
      result = assembler.add(text);
    }
    if (!result.complete) throw new Error('Incomplete transfer');
    const { fragment } = parsePaymentRequestFile(new TextDecoder('utf-8', { fatal: true }).decode(result.payload));
    const api = createClient({ now: () => 1800000000000 }).invoices;
    const policy = { expectedChainId: 84532, pinnedSigners: [trusted] };
    const { invoice, verdict } = await api.verify(fragment, policy);
    const expired = await api.verify(fragment, { ...policy, nowSeconds: 1800003600 });
    const unpinned = await api.verify(fragment, { expectedChainId: 84532 });
    const otherChain = await api.verify(fragment, { ...policy, expectedChainId: 11155111 });
    const { encrypted } = await api.parseLink(fragment, { pinnedSigners: [trusted], requirePinnedSigner: true });
    return {
      encrypted, version: invoice.v, amount: invoice.amountPolicy.tokenAmount, fee: invoice.feePolicy,
      buffer: invoice.bufferPolicy.minWei, memoPreserved: invoice.memo === 'Private request 🌐',
      valid: verdict.ok, trust: verdict.trust, unpinned: unpinned.verdict.trust,
      expired: expired.verdict.blockers, otherChain: otherChain.verdict.blockers,
    };
  }, { images: images.reverse(), trusted });
  assert.deepEqual(checked, {
    encrypted: true, version: 2, amount: '9007199254740993', fee: 'seller_pays', buffer: '1',
    memoPreserved: true, valid: true, trust: 'trusted-seller', unpinned: 'valid-signature',
    expired: ['invoice-expired'], otherChain: ['chain-mismatch'],
  });
});

test('losing a live video track stops the scan and detaches the element', { timeout: 10_000 }, async () => {
  const outcome = await isolatedPage(async () => {
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d');
    const stream = canvas.captureStream(15);
    const track = stream.getVideoTracks()[0];
    const video = document.createElement('video');
    video.muted = video.playsInline = true;
    video.srcObject = stream;
    const draw = setInterval(() => g.fillRect(0, 0, canvas.width, canvas.height), 60);
    try {
      await video.play();
      let received = false;
      const scan = GhostPay.scanFromVideo(video, () => { received = true; return true; }, { intervalMs: 30 })
        .then(() => 'RESOLVED', (err) => err.code);
      await new Promise((resolve) => setTimeout(resolve, 120));
      const before = track.readyState;
      track.stop();
      return { status: await scan, received, before, after: track.readyState, detached: video.srcObject === null };
    } finally {
      clearInterval(draw);
      track.stop();
    }
  });
  assert.deepEqual(outcome, {
    status: 'CAMERA_UNAVAILABLE', received: false, before: 'live', after: 'ended', detached: true,
  });
});
