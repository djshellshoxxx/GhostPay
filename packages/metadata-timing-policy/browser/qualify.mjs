// Reproducible offline smoke using the built package and real browser Web Crypto.
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from '@playwright/test';
import { build } from 'vite';

const bundle = await build({ configFile: false, logLevel: 'warn', build: {
  write: false, lib: { entry: fileURLToPath(new URL('scenario.ts', import.meta.url)), formats: ['iife'], name: 'p11Scenario' },
} });
const script = bundle[0].output.find(file => file.type === 'chunk' && file.isEntry).code;
const folder = await mkdtemp(join(tmpdir(), 'p11-offline-'));
const document = join(folder, 'index.html');
try {
  await writeFile(document, '<!doctype html><title>P11 qualification</title>');
  for (const engine of [chromium, firefox, webkit]) {
    const executablePath = process.env['P11_' + engine.name().toUpperCase() + '_EXECUTABLE'];
    const browser = await engine.launch({ executablePath });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(pathToFileURL(document).href);
      const requests = [];
      page.on('request', req => requests.push(req.resourceType()));
      await context.setOffline(true);
      await page.addScriptTag({ content: script });
      const result = await page.evaluate(() => globalThis.p11Scenario.run());
      assert.deepEqual(result, { disclosed: [['memo'], ['lineItems']], encrypted: true, verified: true, privateFieldsRemoved: true,
        amountsPreserved: true, oldSignatureRefused: true, due: [100, 120], feeChangeRefused: true });
      assert.deepEqual(requests, []);
      console.log(engine.name(), browser.version(), 'passed offline invoice and timing review, zero requests');
    } finally { await browser.close(); }
  }
} finally { await rm(folder, { recursive: true, force: true }); }
