// Deterministic byte stream (sha256 of seed:label:counter), the same construction scripts/recovery/*.fuzz.test.mjs uses,
// so a failing case replays from the seed printed in the failure message.
import { createHash } from 'node:crypto';

export function makeRng(seed, label) {
  let counter = 0;
  let pool = Buffer.alloc(0);
  const bytes = (count) => {
    while (pool.length < count) pool = Buffer.concat([pool, createHash('sha256').update(`${seed}:${label}:${counter++}`).digest()]);
    const out = Buffer.from(pool.subarray(0, count));
    pool = pool.subarray(count);
    return out;
  };
  const int = (max) => (max <= 1 ? 0 : bytes(4).readUInt32BE(0) % max);
  return { bytes, int, pick: (items) => items[int(items.length)] };
}
