import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dir = fileURLToPath(new URL('.', import.meta.url));
const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.testutil.ts'));

describe('portability and supply chain', () => {
  it('runtime sources import only sibling modules (no node:*, no packages): zero runtime dependencies, browser-safe', () => {
    expect(sources.length).toBeGreaterThan(10);
    for (const f of sources) {
      const text = readFileSync(dir + f, 'utf8');
      const specifiers = [...text.matchAll(/\bfrom\s+'([^']+)'|\bimport\(\s*'([^']+)'\s*\)|\brequire\(\s*'([^']+)'\s*\)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
      for (const s of specifiers) expect(s, `${f} imports ${String(s)}`).toMatch(/^\.\/[a-z-]+\.js$/);
      expect(text, f).not.toMatch(/\bprocess\.|\bBuffer\b|Math\.random|\beval\(|new Function/);
    }
  });

  it('has no runtime import cycles between modules (type-only imports excluded)', () => {
    const graph = new Map(sources.map((f) => {
      const text = readFileSync(dir + f, 'utf8');
      const deps = [...text.matchAll(/^(?:import|export) (?!type\b)[^;]*?from '\.\/([a-z-]+)\.js';/gms)].map((m) => `${String(m[1])}.ts`);
      return [f, deps];
    }));
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (f: string, path: string[]): void => {
      expect(visiting.has(f), `cycle: ${[...path, f].join(' -> ')}`).toBe(false);
      if (done.has(f)) return;
      visiting.add(f);
      for (const d of graph.get(f) ?? []) visit(d, [...path, f]);
      visiting.delete(f);
      done.add(f);
    };
    for (const f of graph.keys()) visit(f, []);
    expect(graph.get('lifecycle.ts')).toEqual(['errors.ts', 'network.ts']);
  });

  it('package.json declares no runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    expect(pkg['dependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    expect(pkg['license']).toBe('UNLICENSED');
    expect(pkg['private']).toBe(true);
  });

  it('index exports the documented surface', async () => {
    const api = await import('./index.js');
    for (const name of ['SettlementError', 'createNetworkPolicy', 'assertDisclosureComplete', 'authorizes', 'intentDigest', 'SettlementGuard',
      'InMemoryIntentJournal', 'assertRecoverySafeguards', 'detectRuntime', 'evaluateActivation', 'runProviderConformance', 'createMockProvider', 'requireCapability',
      // R1 additions
      'detectRuntimeAsync', 'evaluateBoundActivation', 'assertBoundActivation', 'encodeApprovalRecord', 'validateAbandonEvidence', 'lifecycleInvariantViolation',
      'reconciliationPath', 'transitionTo', 'classifyRecord', 'intentContentKey', 'digestFields', 'sha256Digest', 'canonicalRecipientAddress',
      'assertQuoteUnchanged', 'feeDisclosureDigest', 'MIN_PUBLIC_TESTNET_CONFIRMATIONS', 'PRE_SUBMISSION_STATES', 'ON_CHAIN_PENDING_STATES',
      // R1 integration additions
      'LOCAL_OBSERVERS', 'OBSERVERS']) {
      expect(api, name).toHaveProperty(name);
    }
  });
});
