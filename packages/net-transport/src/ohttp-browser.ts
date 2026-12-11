/**
 * Browser-safe Oblivious HTTP (RFC 9458), Binary HTTP (RFC 9292) and real RFC 9180 HPKE entry point.
 * Zero Node built-in imports; runs unmodified in modern browsers via WebCrypto.
 */
export { NetTransportError, type NetTransportErrorCode } from './errors.js';
export {
  encodeVarint,
  encodeBhttpRequest,
  decodeBhttpRequest,
  encodeBhttpResponse,
  decodeBhttpResponse,
  type BhttpDecodeOptions,
  type BhttpRequest,
  type BhttpResponse,
} from './bhttp.js';
export {
  KEM_PUBLIC_KEY_SIZE,
  aeadParams,
  parseKeyConfig,
  encodeKeyConfig,
  parseKeyConfigs,
  encodeKeyConfigs,
  selectSuite,
  requestHeader,
  requestInfo,
  encapsulateRequest,
  decapsulateResponse,
  gatewayDecapsulate,
  compareRelayGateway,
  type HpkeSuiteIds,
  type OhttpKeyConfig,
  type OhttpHpke,
  type OpenedRequest,
  type RequestContext,
  type GatewayKey,
} from './ohttp.js';
export {
  KEM_X25519_HKDF_SHA256,
  KDF_HKDF_SHA256,
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  x25519PublicFromPrivate,
  deriveX25519KeyPair,
  generateX25519KeyPair,
  sealBaseWithEphemeral,
  createWebCryptoOhttpHpke,
  type X25519KeyPair,
  type OhttpRecipientKey,
} from './hpke.js';
