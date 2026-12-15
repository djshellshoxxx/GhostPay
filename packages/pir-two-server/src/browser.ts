/**
 * Browser-safe `@ghostpay/pir-two-server/browser` entry point.
 * Excludes the Node HTTP front-end (`http.ts`) while exporting DPF/XOR PIR client, manifest, and server primitives.
 */
export { PirError } from './errors.js';
export type { PirErrorCode } from './errors.js';
export { assertTestnetChainId, TESTNET_CHAIN_IDS } from './guard.js';
export { csprng, randomBelow, shuffle } from './rand.js';
export type { RandomBytes } from './rand.js';
export { pirQuery, pirAnswer, pirReconstruct, queryBytes, MAX_PAGES } from './xor.js';
export {
  DPF_VERSION,
  DPF_MAX_DEPTH,
  DPF_MAX_PAGES,
  dpfDepth,
  dpfKeyBytes,
  dpfGen,
  dpfEvalFull,
  dpfAnswer,
  dpfCombine,
} from './dpf.js';
export { packPages, unpackPage, MIN_PAGE_BYTES, MAX_PAGE_BYTES, DEFAULT_PAGE_BYTES } from './pages.js';
export type { PackableAnnouncement, UnpackedAnnouncement, Shard } from './pages.js';
export { verifyPage, merkleRoot, leafHash, manifestLeaves, parseManifest, manifestsEqual } from './manifest.js';
export type { Manifest } from './manifest.js';
export { PirServer } from './server.js';
export { PirClient, createHttpLink, validateServerPair, pagesForRange, MIN_PAGES_PER_EPOCH } from './client.js';
export type { PirProtocol, PirClientOptions, PirServerLink, PirHttpTransport } from './client.js';
export { PIR2_CLAIMS, SAME_OPERATOR_NOTICE } from './honesty.js';
