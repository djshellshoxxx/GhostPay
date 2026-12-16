import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITY_IDS, runCapabilityProbes } from './index';
import { healthyGlobals } from './capabilities.testutil';

const DIR = fileURLToPath(new URL('.', import.meta.url));
const sources = readdirSync(DIR)
  .filter((name) => /\.ts$/.test(name) && !/\.test\.ts$|\.testutil\.ts$/.test(name))
  .map((name) => ({ name, sf: ts.createSourceFile(name, readFileSync(join(DIR, name), 'utf8'), ts.ScriptTarget.Latest, true) }));

/** Names that would mean a network channel, or a read of an identifying or fingerprintable browser property. */
const FORBIDDEN = new Set([
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'postMessage', 'importScripts', 'RTCPeerConnection', 'Image',
  'userAgent', 'userAgentData', 'platform', 'vendor', 'languages', 'language', 'hardwareConcurrency', 'deviceMemory', 'plugins', 'mimeTypes',
  'getBattery', 'connection', 'screen', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'getTimezoneOffset', 'getVoices', 'enumerateDevices',
  'toDataURL', 'toBlob', 'getContextAttributes', 'getParameter', 'AudioContext', 'OfflineAudioContext', 'location', 'history', 'referrer', 'cookie', 'console',
]);

describe('capability probes are local-only', () => {
  it('finds the sources to check (guards against a path mistake making these checks vacuous)', () => {
    expect(sources.map((s) => s.name).sort()).toEqual(['index.ts', 'probes.ts', 'types.ts']);
  });

  it('imports only sibling modules: no React, no UI, no app code, no package', () => {
    const specifiers: string[] = [];
    for (const { sf } of sources) sf.forEachChild((node) => { if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) { const s = node.moduleSpecifier; if (s !== undefined && ts.isStringLiteral(s)) specifiers.push(s.text); } });
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => !/^\.\/[a-z]+$/.test(s))).toEqual([]);
  });

  it('references no network primitive and no identifying or fingerprintable browser property', () => {
    const hits: string[] = [];
    for (const { name, sf } of sources) {
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && FORBIDDEN.has(node.text)) hits.push(`${name}: ${node.text}`);
        if (ts.isStringLiteralLike(node) && FORBIDDEN.has(node.text)) hits.push(`${name}: "${node.text}"`);
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(hits).toEqual([]);
  });

  it('carries no URL, host or token in any source text', () => {
    for (const { name, sf } of sources) expect({ name, urls: sf.getFullText().match(/https?:\/\/|wss?:\/\//g) }).toEqual({ name, urls: null });
  });
});

describe('capability probes at runtime', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('makes no network call or beacon, including from the interactive probe', async () => {
    const channels = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'RTCPeerConnection', 'Image'] as const;
    const spies = channels.map((name) => { const spy = vi.fn(); vi.stubGlobal(name, spy); return spy; });
    const sendBeacon = vi.fn();
    const g = healthyGlobals();
    (g['navigator'] as Record<string, unknown>)['sendBeacon'] = sendBeacon;
    await runCapabilityProbes(g, { include: [...CAPABILITY_IDS] });
    await runCapabilityProbes(globalThis, { include: [...CAPABILITY_IDS] });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it('reads only the navigator members it needs: clipboard, mediaDevices, storage, permissions', async () => {
    const reads = new Set<string | symbol>();
    const g = healthyGlobals();
    const navigator = g['navigator'] as Record<string, unknown>;
    g['navigator'] = new Proxy(navigator, { get: (target, key): unknown => { reads.add(key); return Reflect.get(target, key); } });
    await runCapabilityProbes(g, { include: [...CAPABILITY_IDS] });
    expect([...reads].sort()).toEqual(['clipboard', 'mediaDevices', 'permissions', 'storage']);
  });

  it('reads only the global members it needs', async () => {
    const reads = new Set<string | symbol>();
    const g = new Proxy(healthyGlobals(), { get: (target, key): unknown => { reads.add(key); return Reflect.get(target, key); } });
    await runCapabilityProbes(g, { include: [...CAPABILITY_IDS] });
    expect([...reads].sort()).toEqual(['Blob', 'URL', 'WebAssembly', 'Worker', 'crypto', 'document', 'indexedDB', 'isSecureContext', 'localStorage', 'navigator', 'sessionStorage']);
  });
});
