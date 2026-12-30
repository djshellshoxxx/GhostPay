// Reads the shared protocol vectors of packages/settlement-railgun (test data only, no code is shared).
const isPlain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));

/** Turns the $tags of the vectors file into real values. */
export function expand(v) {
  if (Array.isArray(v)) return v.map(expand);
  if (!isPlain(v)) return v;
  const [tag] = Object.keys(v);
  if (tag?.startsWith('$')) {
    const x = v[tag];
    switch (tag) {
      case '$bytes': return bytes(x).buffer;
      case '$zeros': return new Uint8Array(x).buffer;
      case '$view': return bytes(x);
      case '$bigint': return BigInt(x);
      case '$number': return Number(x);
      case '$undefined': return undefined;
      case '$text': return x.map((p) => (Array.isArray(p) ? p[0].repeat(p[1]) : p)).join('');
      default: throw new Error(`unknown tag ${tag}`);
    }
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
}

const parentOf = (root, path) => path.reduce((o, k) => o[k], root);

/** Every invalid message of one vector, expanded. */
export function invalidMessages(vector) {
  return vector.invalid.map((c) => {
    if ('message' in c) return { name: c.name, code: c.code, message: expand(c.message) };
    const message = expand(vector.message);
    for (const [path, value] of Object.entries(c.set ?? {})) {
      const keys = path.split('.');
      parentOf(message, keys.slice(0, -1))[keys.at(-1)] = expand(value);
    }
    if (c.drop !== undefined) {
      const keys = c.drop.split('.');
      delete parentOf(message, keys.slice(0, -1))[keys.at(-1)];
    }
    return { name: c.name, code: c.code, message };
  });
}
