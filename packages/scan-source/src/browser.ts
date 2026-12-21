/** Browser entry. The package root also re-exports factories that depend on Node-only server modules. */
export { ScanSourceError } from './errors.js';
export { TESTNET_CHAIN_IDS } from './guard.js';
export { createIndexerSource } from './indexer.js';
export type { HeadSource, HttpTransport, ScanAnnouncement } from './types.js';
export { padWindow } from './window.js';
