import { afterEach, describe, expect, it, vi } from 'vitest';
import ja from '../../locales/ja.json';
import { loadLayers, SOURCE_CATALOG, type MessageKey } from '../i18n/catalog';
import * as languages from '../i18n/languages';
import { NEUTRAL_KEYS, SECURITY_KEYS } from '../i18n/securityKeys';
import { createTranslator } from '../i18n/translator';
import { fakeManifestJson } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { displayMessage, type DisplayMessage } from './errors';
import { loadBundledManifest, verifyManifestForFlow, verifyManifestState, type ManifestState } from './manifest';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** The English sentences the app showed before the reasons became catalog messages. Wording stays the same. */
const LEGACY = {
  noReleaseKey: 'No release verification key is configured; deployment manifests are disabled.',
  badSignature: 'The bundled deployment manifest does not carry a valid configured release signature.',
  failedValidation: 'The bundled deployment manifest failed validation.',
  chainMismatch: 'The contracts on-chain do not match the deployment manifest.',
  needsRpc: 'An RPC for this chain is needed to verify the contracts against the deployment manifest. Configure one in Settings.',
} as const;

// A valid test-only public key lets this unsigned fixture reach the signature check.
const KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const base = mockRpc(84532, () => { throw new Error('unexpected'); });
const loadedState: ManifestState = { status: 'loaded', manifest: backedManifest(84532) };

function reasonOf(state: ManifestState): DisplayMessage {
  if (state.status !== 'invalid') throw new Error(`expected invalid, got ${state.status}`);
  return state.reason;
}

/** Every refusal the manifest module can produce, keyed by the legacy sentence it replaces. */
async function refusals(): Promise<Readonly<Record<keyof typeof LEGACY, ManifestState>>> {
  return {
    noReleaseKey: loadBundledManifest(84532, { '84532': fakeManifestJson(84532) }, []),
    badSignature: loadBundledManifest(84532, { '84532': fakeManifestJson(84532) }, [KEY]),
    failedValidation: loadBundledManifest(84532, { '84532': 'not a manifest' }, [KEY]),
    chainMismatch: await verifyManifestState(loadedState, withManifestChain(base, { feeRecipient: '0x00000000000000000000000000000000deadbeef' })),
    needsRpc: await verifyManifestForFlow(loadedState, undefined),
  };
}

describe('manifest refusal reasons are catalog messages, not English strings', () => {
  it('refuses an invalid release key before checking the signature', () => {
    const state = loadBundledManifest(84532, { '84532': fakeManifestJson(84532) }, [`02${'11'.repeat(32)}`]);
    expect(displayMessage(reasonOf(state))).toBe(LEGACY.failedValidation);
  });

  it('reports a client/manifest chain mismatch as readback instead of rpc-unreadable', async () => {
    const wrongChain = mockRpc(11155111, () => { throw new Error('should not query'); });
    const state = await verifyManifestState(loadedState, wrongChain);
    expect(reasonOf(state)).toEqual({ key: 'rpcSetup.manifest.chainMismatch' });
  });

  it('carries a message descriptor for every refusal path', async () => {
    for (const [name, state] of Object.entries(await refusals())) {
      const reason = reasonOf(state);
      expect(typeof reason, name).toBe('object');
      expect(Object.keys(SOURCE_CATALOG.messages), name).toContain((reason as { key: string }).key);
    }
  });

  it('keeps the English wording of every refusal unchanged', async () => {
    for (const [name, state] of Object.entries(await refusals())) {
      expect(displayMessage(reasonOf(state)), name).toBe(LEGACY[name as keyof typeof LEGACY]);
    }
  });

  it('reports a Pages origin mismatch through the existing app.pagesOriginMismatch message', () => {
    vi.stubEnv('VITE_GHOSTPAY_PAGES_ORIGIN', 'https://approved.example');
    const state = loadBundledManifest(84532, { '84532': fakeManifestJson(84532) }, [KEY]);
    expect(reasonOf(state)).toEqual({ key: 'app.pagesOriginMismatch' });
  });

  it('shows the translated sentence once a locale has been natively reviewed', async () => {
    vi.spyOn(languages, 'isReviewed').mockImplementation((locale) => locale === 'ja');
    const layers = await loadLayers(['ja', 'en'], (locale) => Promise.resolve(locale === 'ja' ? ja : SOURCE_CATALOG));
    const tr = createTranslator('ja', layers);
    for (const [name, state] of Object.entries(await refusals())) {
      const reason = reasonOf(state) as { key: MessageKey };
      const shown = displayMessage(reason, tr.t);
      expect(shown, name).toBe((ja.messages as Record<string, string>)[reason.key]);
      expect(shown, name).not.toBe(LEGACY[name as keyof typeof LEGACY]);
    }
  });

  it('keeps the reviewed English sentence for an unreviewed draft locale (IN-3: these are trust refusals)', async () => {
    const layers = await loadLayers(['ja', 'en'], (locale) => Promise.resolve(locale === 'ja' ? ja : SOURCE_CATALOG));
    const tr = createTranslator('ja', layers);
    for (const [name, state] of Object.entries(await refusals())) {
      expect(displayMessage(reasonOf(state), tr.t), name).toBe(LEGACY[name as keyof typeof LEGACY]);
    }
  });

  it('classifies the refusal sentences as security keys and the Open Settings label as neutral', async () => {
    for (const state of Object.values(await refusals())) {
      const key = (reasonOf(state) as { key: MessageKey }).key;
      expect(SECURITY_KEYS.has(key), key).toBe(true);
    }
    expect(NEUTRAL_KEYS.has('rpcSetup.openSettings')).toBe(true);
  });
});
