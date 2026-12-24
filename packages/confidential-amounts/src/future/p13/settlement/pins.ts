/**
 * GP-P13-CV reviewed pin set (spec section 3.3). The CT-1 manifest is read-only, pins no GhostPay router or token yet
 * (`ghostpay.router: null`, `tokens: []`) and has no announcer, fee recipient or signer sets, so pins are a separate
 * reviewed input: decoded strictly here and bound into every
 * statement by digest. Where the manifest holds a value (gateway chain id and input-verification contract, coprocessor
 * as executor, ACL, and, once the manifest pins them, the GhostPay router and token list) the pin must equal it,
 * case-insensitively; a token must be one of the manifest tokens. With the shipped manifest the router and token
 * comparisons are no-ops (`router: null`, `tokens: []`).
 * Dormant library code; nothing here reads a chain.
 */
import { BACKEND_CHAINS, CT1_MANIFEST, type CtChainManifest } from '../../../manifest.js';
import { digestOf, type Digest } from '../asset.js';
import { check } from '../errors.js';
import { dataArray, intIn, matchString } from '../strict.js';
import { ownRecord } from './own-record.js';
import { LIMITS, type InputVerificationPins, type LowerAddress, type SettlementPinsV1 } from './model.js';

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
/** Chain id of the local fhEVM mock (anvil/hardhat), the only chain that can carry mock-fixture pins. */
const MOCK_CHAIN_ID = 31337;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const BAD = 'P13_MANIFEST_MISMATCH' as const;
const SOURCE_KINDS = ['fhevm-mock-fixture', 'reviewed-chain-read'] as const;
const PROVENANCES = ['fhevm-mock-fixture', 'reviewed'] as const;

function nonzeroAddress(value: unknown): LowerAddress {
  const a = matchString(value, ADDRESS_RE, BAD);
  check(a !== ZERO_ADDRESS, BAD, 'zero address in pins');
  return a;
}

function optionalAddress(value: unknown): LowerAddress | null {
  return value === null ? null : nonzeroAddress(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  const hit = allowed.find((a) => a === value);
  check(hit !== undefined, BAD, 'unknown pin enumeration value');
  return hit;
}

function decodeInputVerification(value: unknown, chainId: number): InputVerificationPins | null {
  if (value === null) return null;
  const r = ownRecord(value, ['domain', 'signers', 'threshold', 'source'], [], BAD);
  const d = ownRecord(r['domain'], ['name', 'version', 'chainId', 'verifyingContract'], [], BAD);
  check(d['name'] === 'InputVerification' && d['version'] === '1', BAD, 'unexpected input verification domain');
  const domain = Object.freeze({
    name: 'InputVerification' as const,
    version: '1' as const,
    chainId: intIn(d['chainId'], 1, Number.MAX_SAFE_INTEGER, BAD),
    verifyingContract: nonzeroAddress(d['verifyingContract']),
  });
  const signers = dataArray(r['signers'], LIMITS.signers, BAD).map(nonzeroAddress);
  check(signers.length >= 1 && new Set(signers).size === signers.length, BAD, 'signers must be distinct addresses within the supported count');
  const threshold = intIn(r['threshold'], 1, signers.length, BAD);
  const s = ownRecord(r['source'], ['kind', 'blockNumber'], [], BAD);
  const kind = oneOf(s['kind'], SOURCE_KINDS);
  // Like provenance, a mock-fixture source describes the local fhEVM mock and never a reviewed read of a public chain.
  check(kind !== 'fhevm-mock-fixture' || chainId === MOCK_CHAIN_ID, BAD, 'mock fixture pins are only valid on the local test chain');
  const source = Object.freeze({
    kind,
    blockNumber: intIn(s['blockNumber'], 0, Number.MAX_SAFE_INTEGER, BAD),
  });
  return Object.freeze({ domain, signers: Object.freeze(signers), threshold, source });
}

/**
 * Strict decoder for the reviewed pin set. Returns a frozen deep copy.
 * @throws {P13Error} `P13_NETWORK_REFUSED` for a chain the CT-1 backend does not allow; `P13_MANIFEST_MISMATCH` for
 * anything malformed (unknown or missing keys, bad or zero addresses, any two pinned addresses equal, bad threshold,
 * mock-fixture provenance or input-verification source outside chain 31337) and for an input-verification domain
 * (chain id, verifying contract), executor or acl that differs from the CT-1 manifest entry of the same chain, for a
 * chain the manifest lacks, and, when the manifest pins a router or tokens, for a router or token it does not name.
 */
export function decodeSettlementPins(value: unknown): SettlementPinsV1 {
  const r = ownRecord(
    value,
    ['schema', 'chainId', 'router', 'token', 'announcer', 'feeRecipient', 'executor', 'acl', 'inputVerification', 'provenance'],
    [],
    BAD,
  );
  check(r['schema'] === 'ghostpay.p13.settlement-pins/v1', BAD, 'unknown pins schema');
  const chainId = intIn(r['chainId'], 1, Number.MAX_SAFE_INTEGER, BAD);
  check(BACKEND_CHAINS['ct1-zama'].includes(chainId), 'P13_NETWORK_REFUSED', 'chain not allowed for this protocol');
  const router = nonzeroAddress(r['router']);
  const token = nonzeroAddress(r['token']);
  const announcer = nonzeroAddress(r['announcer']);
  const feeRecipient = nonzeroAddress(r['feeRecipient']);
  const executor = optionalAddress(r['executor']);
  const acl = optionalAddress(r['acl']);
  const inputVerification = decodeInputVerification(r['inputVerification'], chainId);
  // Every pinned identity is a different contract or key: a coincidence would let one address play two pinned roles.
  const pinned = [router, token, announcer, feeRecipient];
  for (const optional of [executor, acl]) if (optional !== null) pinned.push(optional);
  if (inputVerification !== null) pinned.push(inputVerification.domain.verifyingContract, ...inputVerification.signers);
  check(new Set(pinned).size === pinned.length, BAD, 'pinned addresses must be distinct');
  // The manifest is the enforced source for the values it holds: pins must agree with the entry of the same chain.
  // Read the entry directly so a chain allowed by BACKEND_CHAINS but missing from the manifest is a P13Error too.
  const manifest: CtChainManifest | undefined = Object.hasOwn(CT1_MANIFEST.chains, String(chainId))
    ? CT1_MANIFEST.chains[String(chainId)]
    : undefined;
  check(manifest !== undefined, BAD, 'chain missing from the manifest');
  const same = (a: string, b: string): boolean => a === b.toLowerCase();
  check(
    inputVerification === null ||
      (inputVerification.domain.chainId === manifest.gatewayChainId &&
        same(inputVerification.domain.verifyingContract, manifest.gateway.inputVerification)),
    BAD,
    'input verification domain differs from the manifest',
  );
  check(executor === null || same(executor, manifest.protocol.coprocessor), BAD, 'executor differs from the manifest');
  check(acl === null || same(acl, manifest.protocol.acl), BAD, 'acl differs from the manifest');
  // Mirrors main's assertManifestRouter / assertManifestToken: enforced only once the manifest pins a router or tokens.
  check(manifest.ghostpay.router === null || same(router, manifest.ghostpay.router), BAD, 'router differs from the manifest');
  check(
    manifest.ghostpay.tokens.length === 0 || manifest.ghostpay.tokens.some((t) => same(token, t)),
    BAD,
    'token is not a manifest token',
  );
  const provenance = oneOf(r['provenance'], PROVENANCES);
  // Mock-fixture pins describe a local fhEVM mock; they must never pass for a reviewed read of a public chain.
  check(provenance !== 'fhevm-mock-fixture' || chainId === MOCK_CHAIN_ID, BAD, 'mock fixture pins are only valid on the local test chain');
  return Object.freeze({
    schema: 'ghostpay.p13.settlement-pins/v1' as const,
    chainId,
    router,
    token,
    announcer,
    feeRecipient,
    executor,
    acl,
    inputVerification,
    provenance,
  });
}

/** `sha256:` digest of the canonical JSON of the pin set; bound into statements and expectations. */
export function settlementPinsDigest(pins: SettlementPinsV1): Digest {
  return digestOf(pins);
}
