/**
 * Keeps `packages/sdk/README.md` honest. The README snippets are real code that runs here against the built
 * invoice-schema package. Each `// readme:start NAME` ... `// readme:end NAME` region must appear verbatim (after
 * removing the common indent) inside a fenced `ts` block of the README, so a doc edit or an API change that drifts
 * from the tested code fails this file. Every runtime export of the package must also be named in the README.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { signerPublicKeyHex, type NewInvoice } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import * as sdk from './index.js';
import { createClient, createReactHooks, SdkInvoiceError, type ReactLike, type SdkEvent } from './index.js';
import { NOW, key, testRng } from './fixtures.testutil.js';

const SELF = readFileSync(fileURLToPath(import.meta.url), 'utf8');
const README = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');

/** Source text of a marked region, with the common indent removed. */
function region(name: string): string {
  const lines = SELF.split('\n');
  const start = lines.findIndex((line) => line.trim() === `// readme:start ${name}`);
  const end = lines.findIndex((line) => line.trim() === `// readme:end ${name}`);
  if (start === -1 || end === -1 || end <= start) throw new Error(`missing region ${name}`);
  const body = lines.slice(start + 1, end);
  const indent = Math.min(...body.filter((line) => line.trim() !== '').map((line) => /^ */.exec(line)?.[0].length ?? 0));
  return body.map((line) => line.slice(indent)).join('\n');
}

/** All fenced `ts` blocks of the README, joined. */
function tsBlocks(): string {
  return [...README.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? '').join('\n');
}

// Inputs the reader supplies themselves: a key they hold, their stealth meta-address, a clock value.
const signingKey = key(7);
const signer = signerPublicKeyHex(signingKey);
const metaAddress = `st:eth:0x${signerPublicKeyHex(key(3))}${signerPublicKeyHex(key(4))}`;
const nowSeconds = NOW;

function fields(): NewInvoice {
  // readme:start fields
  const newInvoice: NewInvoice = {
    chainId: 84532, // Base Sepolia (testnet)
    metaAddress, // the receiving meta-address you generated
    fiat: { currency: 'USD', minorUnits: '12345' }, // $123.45, integer minor units as a string
    token: 'native',
    amountPolicy: { mode: 'fiat_quote' },
    quote: { source: 'chainlink:eth-usd', timestamp: nowSeconds, expiresAt: nowSeconds + 600, maxSlippageBps: 50 },
    expiresAt: nowSeconds + 3600,
    lineItems: [{ description: 'Consulting, 2 hours', quantity: '2', unitMinorUnits: '5000' }],
    tax: { rateBps: 500, minorUnits: '345' },
    feePolicy: 'seller_pays',
    signer, // public key of signingKey, from signerPublicKeyHex
  };
  // readme:end fields
  return newInvoice;
}

async function quickStart(newInvoice: NewInvoice): Promise<string> {
  // readme:start quickstart
  const client = createClient();
  const invoice = client.invoices.build(newInvoice);
  const signed = client.invoices.sign(invoice, signingKey);
  const link = await client.invoices.toLink(signed, { baseUrl: 'https://pay.example.test/', encrypt: true });
  // readme:end quickstart
  return link;
}

async function checkLink(link: string): Promise<string> {
  const client = createClient();
  // readme:start verify
  const result = await client.invoices.verify(link, {
    nowSeconds,
    pinnedSigners: [signer], // keys you trust from a channel other than the link itself
    expectedChainId: 84532,
  });
  if (!result.parsed) return `rejected: ${result.invoiceCode}`;
  if (!result.verdict.ok) return `blocked: ${result.verdict.blockers.join(', ')}`;
  const trusted = result.verdict.mayShowVerifiedSeller; // true only for a valid signature from a pinned key
  // readme:end verify
  return trusted ? 'ok, pinned signer' : 'ok, unpinned signer';
}

function badInput(): { readonly code: string; readonly path: string | undefined } {
  const client = createClient();
  const newInvoice = fields();
  // readme:start errors
  try {
    client.invoices.build({ ...newInvoice, chainId: 0 });
  } catch (error) {
    if (error instanceof SdkInvoiceError) return { code: error.invoiceCode, path: error.path };
    throw error;
  }
  // readme:end errors
  throw new Error('chainId 0 must be rejected');
}

function collectEvents(newInvoice: NewInvoice): readonly SdkEvent[] {
  const events: SdkEvent[] = [];
  // readme:start events
  const client = createClient({ onEvent: (event) => void events.push(event) });
  client.invoices.sign(client.invoices.build(newInvoice), signingKey);
  // readme:end events
  return events;
}

function hooks(React: ReactLike): ReturnType<typeof createReactHooks> {
  // readme:start react
  const { useInvoiceVerdict, useGhostPayEvents } = createReactHooks(React);
  // readme:end react
  return { useInvoiceVerdict, useGhostPayEvents };
}

describe('README examples run', () => {
  it('quick start builds, signs and links; verify accepts it with a pinned signer', async () => {
    const link = await quickStart({ ...fields(), expiresAt: nowSeconds + 3600 });
    expect(link.startsWith('https://pay.example.test/#gpi=v1.')).toBe(true);
    expect(await checkLink(link)).toBe('ok, pinned signer');
  });

  it('verify blocks a wrong chain and reports an unparsable link by code only', async () => {
    const link = await createClient().invoices.toLink(
      createClient().invoices.sign(createClient().invoices.build(fields(), testRng()), signingKey),
    );
    const client = createClient();
    const wrong = await client.invoices.verify(link, { nowSeconds, expectedChainId: 1 });
    expect(wrong.parsed && wrong.verdict.blockers).toEqual(['chain-mismatch']);
    expect(await checkLink('https://pay.example.test/#gpi=v1.@@@')).toMatch(/^rejected: [A-Z0-9_]+$/);
  });

  it('a bad field raises SdkInvoiceError with a stable code and a schema path', () => {
    const { code, path } = badInput();
    expect(code).toMatch(/^[A-Z0-9_]+$/);
    expect(path).toBe('chainId');
  });

  it('events carry codes and counts only', () => {
    const events = collectEvents(fields());
    expect(events.map((e) => e.type)).toEqual(['invoice.built', 'invoice.signed']);
    expect(JSON.stringify(events)).not.toContain('Consulting');
  });

  it('createReactHooks binds to any React-like object', () => {
    const React: ReactLike = { useState: (initial) => [typeof initial === 'function' ? (initial as () => never)() : initial, () => undefined], useEffect: () => undefined };
    const h = hooks(React);
    expect(typeof h.useInvoiceVerdict).toBe('function');
    expect(typeof h.useGhostPayEvents).toBe('function');
  });
});

describe('README matches the tested code and the package', () => {
  it.each(['fields', 'quickstart', 'verify', 'errors', 'events', 'react'])('snippet %s appears verbatim in a ts block', (name) => {
    expect(tsBlocks()).toContain(region(name));
  });

  it('every ts block imports only names the package exports', () => {
    const exported = new Set(Object.keys(sdk));
    const typeOnly = new Set(['SdkEvent', 'ReactLike', 'NewInvoice', 'Verdict', 'VerifyOptions']);
    const names = [...tsBlocks().matchAll(/import \{([^}]*)\} from '@ghostpay\/sdk';/g)].flatMap((m) =>
      (m[1] ?? '').split(',').map((s) => s.replace(/^\s*type\s+/, '').trim()).filter((s) => s !== ''),
    );
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(exported.has(name) || typeOnly.has(name), `unknown import ${name}`).toBe(true);
  });

  it('names every runtime export in the reference table', () => {
    for (const name of Object.keys(sdk)) expect(README, `README misses export ${name}`).toContain(`\`${name}\``);
  });

  it('keeps the status and wording rules: testnet, not audited, no anonymity or seller-identity claims', () => {
    expect(README).toMatch(/testnet/i);
    expect(README).toMatch(/not audited/i);
    expect(README).not.toMatch(/\b(?:anonymous|untraceable|untrackable|unlinkable)\b/i);
    expect(README).not.toMatch(/verified\s+(?:seller|merchant)/i);
    expect(README).not.toMatch(/mainnet[- ]ready|production[- ]ready/i);
    for (const m of README.matchAll(/audit/gi)) {
      const before = README.slice(Math.max(0, (m.index ?? 0) - 12), m.index);
      expect(before, 'every mention of an audit must be a denial').toMatch(/not $/i);
    }
  });

  it('says the link fragment is a secret and the merchant API is outside the static Pages beta', () => {
    expect(README).toMatch(/fragment[^.]*secret/i);
    expect(README).toMatch(/not used by the static Pages beta/i);
  });
});
