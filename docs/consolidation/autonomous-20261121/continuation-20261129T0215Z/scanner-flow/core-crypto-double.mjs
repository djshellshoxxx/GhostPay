// Deliberate test double for scanner control flow. No cryptographic operations.
// This module must never be copied into an application package or release build.
export const probe = { calls: [], scalars: [], zeroized: [] };
export const fixtureAddress = `0x${'11'.repeat(20)}`;
export const fixtureEphemeral = `0x02${'22'.repeat(32)}`;

export function parseCompressedPoint(bytes) {
  if (bytes.length !== 33 || ![2, 3].includes(bytes[0])) throw new Error('DOUBLE_BAD_POINT');
  return Uint8Array.from(bytes);
}

export function secretScalarFromBytes(bytes) {
  if (bytes.length !== 32 || bytes.every((byte) => byte === 0)) throw new Error('DOUBLE_BAD_SCALAR');
  const scalar = Uint8Array.from(bytes);
  probe.scalars.push(scalar);
  return scalar;
}

export function zeroize(bytes) {
  bytes.fill(0);
  probe.zeroized.push(bytes);
}

export function checkAnnouncement(log, secret, spend, options) {
  probe.calls.push({ id: log.id, secret, spend, options });
  if (log.schemeId !== undefined && log.schemeId !== 1n) return { matches: false };
  // Recognize only synthetic fixture shape and tags; do not validate curve points.
  if (log.stealthAddress !== fixtureAddress || !/^0x(?:02|03)[0-9a-f]{64}$/.test(log.ephemeralPublicKey)) return { matches: false };
  if (!/^0x(?:[0-9a-f]{2})+$/.test(log.metadata)) return { matches: false };
  const tagMatches = log.metadata.slice(2, 4) === 'ab';
  if (!tagMatches && options.ignoreViewTag !== true) return { matches: false };
  return { matches: true, stealthAddress: log.stealthAddress, tagMatches };
}
