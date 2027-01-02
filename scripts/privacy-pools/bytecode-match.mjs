// Byte-for-byte comparison of deployed code with a forge build of the pinned upstream commit.

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const HEX = /^(?:0x)?(?:[0-9a-fA-F]{2})*$/;
const bytesOf = (hex) => Buffer.from(hex.replace(/^0x/, ''), 'hex');
const validRange = ({ start, length }, size) =>
  Number.isInteger(start) && Number.isInteger(length) && start >= 0 && length >= 0 && start + length <= size;

/**
 * Immutables, library link slots and a library's own address are the only bytes a faithful deployment may differ
 * in, so only those are masked, and the addresses in them are checked.
 */
export function matchBytecode({ artifact, code, libraries, selfAddress }) {
  if (typeof artifact?.object !== 'string' || typeof code !== 'string')
    return { ok: false, detail: 'invalid bytecode' };
  const links = Object.values(artifact.linkReferences ?? {}).flatMap((byFile) =>
    Object.entries(byFile).flatMap(([name, refs]) => refs.map((ref) => ({ name, ...ref }))),
  );
  const immutables = Object.values(artifact.immutableReferences ?? {}).flat();
  let object = artifact.object.replace(/^0x/, '');
  for (const link of links) {
    if (!Number.isInteger(link.start) || link.start < 0 || link.length !== 20 || (link.start + link.length) * 2 > object.length)
      return { ok: false, detail: `invalid link range for ${link.name}` };
    // Unlinked slots hold `__$...$__` placeholders, which are not hex.
    object = object.slice(0, link.start * 2) + '0'.repeat(link.length * 2) + object.slice((link.start + link.length) * 2);
  }
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(object) || !HEX.test(code)) return { ok: false, detail: 'invalid hex bytecode' };
  const want = bytesOf(object);
  const got = bytesOf(code);
  if (got.length !== want.length) return { ok: false, detail: `length ${got.length} != ${want.length}` };
  const mask = ({ start, length }) => {
    got.fill(0, start, start + length);
    want.fill(0, start, start + length);
  };
  for (const link of links) {
    const linked = `0x${got.subarray(link.start, link.start + link.length).toString('hex')}`;
    if (!same(linked, libraries[link.name])) return { ok: false, detail: `${link.name} linked to ${linked}` };
  }
  for (const imm of immutables) {
    if (!validRange(imm, got.length)) return { ok: false, detail: 'invalid immutable range' };
    mask(imm);
  }
  for (const link of links) mask(link);
  // A deployed library starts with PUSH20 <its own address>.
  if (selfAddress && want[0] === 0x73 && got[0] === 0x73) {
    const embedded = `0x${got.subarray(1, 21).toString('hex')}`;
    if (!same(embedded, selfAddress)) return { ok: false, detail: `library self address ${embedded}` };
    mask({ start: 1, length: 20 });
  }
  return got.equals(want) ? { ok: true } : { ok: false, detail: 'bytes differ' };
}

/** The pinned contracts and the forge artifact each one must equal. */
export function contractsToMatch(pins) {
  return [
    { label: 'ERC1967Proxy', artifact: 'ERC1967Proxy', address: pins.entrypoint.address },
    { label: 'Entrypoint', artifact: 'Entrypoint', address: pins.implementation.address },
    ...Object.entries(pins.pools).map(([symbol, pool]) => ({
      label: `${symbol} pool`,
      artifact: symbol === 'ETH' ? 'PrivacyPoolSimple' : 'PrivacyPoolComplex',
      address: pool.address,
    })),
    { label: 'WithdrawalVerifier', artifact: 'WithdrawalVerifier', address: pins.verifiers.withdraw.address },
    {
      label: 'CommitmentVerifier',
      artifact: 'CommitmentVerifier',
      address: pins.verifiers.commitment.address,
    },
    ...Object.entries(pins.libraries).map(([name, library]) => ({
      label: name,
      artifact: name,
      address: library.address,
      isLibrary: true,
    })),
  ];
}
