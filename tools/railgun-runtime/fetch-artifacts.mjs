// Fills .cache/artifacts/<shape>/{wasm,zkey,vkey.json} with the pinned circuit files. A file is taken from the cache of
// tools/railgun-qualification when that one has the right hash, else it is downloaded from the address the SDK uses.
// Every file is checked by SHA-256 before it is stored. No licence was found for these files: never commit, host or
// upload them.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { ARTIFACTS } from './src/pins.mjs';
import { isMain } from '../../scripts/lib/is-main.mjs';

export const CACHE = join(import.meta.dirname, '.cache', 'artifacts');
export const HARNESS = resolve(process.env.RG_HARNESS ?? join(import.meta.dirname, '..', 'railgun-qualification'));
const GATEWAY = 'https://ipfs-lb.com/ipfs/QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU';
const FILES = Object.freeze({
  wasm: { name: 'wasm', url: (s) => `${GATEWAY}/prover/snarkjs/${s}.wasm.br`, brotli: true },
  zkey: { name: 'zkey', url: (s) => `${GATEWAY}/circuits/${s}/zkey.br`, brotli: true },
  vkey: { name: 'vkey.json', url: (s) => `${GATEWAY}/circuits/${s}/vkey.json`, brotli: false },
});
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const good = (file, digest) => existsSync(file) && sha256(readFileSync(file)) === digest;

/** The options other than `log` are for the tests. */
export async function fetchArtifacts({ log = () => {}, cache = CACHE, harness = HARNESS, pins: all = ARTIFACTS, fetch = globalThis.fetch } = {}) {
  for (const [shape, pins] of Object.entries(all)) {
    for (const [kind, { name, url, brotli }] of Object.entries(FILES)) {
      const target = join(cache, shape, name);
      if (good(target, pins[kind])) continue;
      mkdirSync(join(cache, shape), { recursive: true });
      const shared = join(harness, '.cache', 'artifacts', 'artifacts-v2.1', shape, name);
      let bytes;
      if (good(shared, pins[kind])) bytes = readFileSync(shared);
      else {
        const r = await fetch(url(shape));
        if (!r.ok) throw new Error(`download of ${shape} ${name} failed: ${r.status}`);
        const raw = Buffer.from(await r.arrayBuffer());
        bytes = brotli ? brotliDecompressSync(raw) : raw;
      }
      if (sha256(bytes) !== pins[kind]) throw new Error(`${shape} ${name} has the wrong SHA-256`);
      writeFileSync(`${target}.tmp`, bytes);
      renameSync(`${target}.tmp`, target);
      log(`${shape} ${name}: ${bytes.length} bytes, hash ok`);
    }
  }
}

if (isMain(import.meta.url)) await fetchArtifacts({ log: console.log });
