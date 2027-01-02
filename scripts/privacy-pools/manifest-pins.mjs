// Reads the values the app trusts from packages/external-pools/src/manifest-data.ts, so these scripts never keep
// a second copy of the artifact digests. The file is read as text: that needs no TypeScript build.
import { readFileSync } from 'node:fs';

const MANIFEST = new URL('../../packages/external-pools/src/manifest-data.ts', import.meta.url);

export const ARTIFACT_NAMES = Object.freeze([
  'commitment.wasm',
  'commitment.vkey',
  'commitment.zkey',
  'withdraw.wasm',
  'withdraw.vkey',
  'withdraw.zkey',
]);

const stripComments = (source) =>
  source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) =>
    m.startsWith('/') ? ' ' : m,
  );

/** `{ name: sha256 }` for the six circuit files. Throws if any is missing or listed with two digests. */
export function readArtifactPins(source = readFileSync(MANIFEST, 'utf8')) {
  const code = stripComments(source);
  const pins = {};
  for (const [, name, digest] of code.matchAll(
    /['"]((?:commitment|withdraw)\.(?:wasm|vkey|zkey))['"]\s*:\s*['"]([0-9a-f]{64})['"]/g,
  )) {
    if (pins[name] !== undefined && pins[name] !== digest)
      throw new Error(`manifest lists two digests for ${name}`);
    pins[name] = digest;
  }
  const missing = ARTIFACT_NAMES.filter((name) => pins[name] === undefined);
  if (missing.length > 0) throw new Error(`manifest has no SHA-256 pin for ${missing.join(', ')}`);
  return pins;
}

/** Every 0x address or hash outside the other routes' entries, so shared constants are covered too. */
export function privacyPoolsHexValues(source) {
  return stripComments(source)
    .split(/(?=['"]?\broute\b['"]?\s*:\s*)/)
    .filter((part) => !/^['"]?route['"]?\s*:/.test(part) || /^['"]?route['"]?\s*:\s*['"]privacy-pools['"]/.test(part))
    .flatMap((part) => part.match(/0x[0-9a-fA-F]{40,64}/g) ?? []);
}
