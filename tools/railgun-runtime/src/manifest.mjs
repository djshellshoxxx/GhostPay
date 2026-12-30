// The runtime manifest: one canonical JSON text that names every file of the runtime by SHA-256.
export const FORMAT = 'ghostpay.railgun-runtime-manifest/v1';
const HEX = /^[0-9a-f]{64}$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const SHAPE = /^(?:0[1-9]|1[0-3])x(?:0[1-9]|1[0-3])$/;

const sorted = (v) => (typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/** Sorted keys, no spaces, one newline at the end. */
export const serializeManifest = (m) => `${JSON.stringify(sorted(m))}\n`;

const keys = (v, ...want) => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).sort().join() === want.sort().join();
const hashes = (v, ...want) => keys(v, ...want) && want.every((k) => typeof v[k] === 'string' && HEX.test(v[k]));

/** Parses and checks the text. Throws when anything differs from the canonical form. */
export function parseManifest(text) {
  const m = JSON.parse(text);
  const ok = keys(m, 'format', 'protocol', 'runtime', 'sdk', 'index', 'host', 'worker', 'artifacts') && m.format === FORMAT && m.protocol === 1 && VERSION.test(m.runtime)
    && keys(m.sdk, 'wallet', 'engine', 'sharedModels', 'snarkjs') && Object.values(m.sdk).every((v) => typeof v === 'string' && VERSION.test(v))
    && hashes(m.index, 'sha256') && hashes(m.host, 'sha256')
    && keys(m.worker, 'file', 'sha256') && HEX.test(m.worker.sha256) && m.worker.file === `worker.${m.worker.sha256}.js`
    && typeof m.artifacts === 'object' && m.artifacts !== null && Object.keys(m.artifacts).length > 0
    && Object.entries(m.artifacts).every(([shape, a]) => SHAPE.test(shape) && hashes(a, 'wasm', 'zkey', 'vkey'))
    && serializeManifest(m) === text;
  if (!ok) throw new Error('manifest is malformed');
  return m;
}
