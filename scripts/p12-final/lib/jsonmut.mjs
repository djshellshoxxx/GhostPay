// Structure-aware JSON mutators. Operate on plain JSON trees (JSON.parse output) and emit text.
// Raw number tokens that JSON.stringify cannot emit (1.0, 01, 1e5, 2^53+1, -0) are injected through sentinels.
import { nastyString } from './prng.mjs';

export const RAW_TOKENS = ['1.0', '01', '-1', '-0', '1e5', '1E400', '9007199254740993', '0.5', '+1', '.5', '1.', 'NaN', 'Infinity', 'null', 'true', '[]', '{}', '[[[[[[[[[[1]]]]]]]]]]'];
const RAW_PREFIX = '@@RAW:';
const RAW_SUFFIX = '@@';

export const raw = (token) => `${RAW_PREFIX}${token}${RAW_SUFFIX}`;

/** JSON.stringify then expand raw sentinels to bare tokens. */
export function stringifyWithRaw(value, space) {
  const text = JSON.stringify(value, undefined, space);
  return text.replace(/"@@RAW:([^"@]*)@@"/g, '$1');
}

export function clone(value) { return JSON.parse(JSON.stringify(value)); }

/** All (parent, key) slots of a tree. */
export function slots(root) {
  const out = [];
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach((c, i) => { out.push({ parent: node, key: i, value: c }); walk(c); });
    else if (node !== null && typeof node === 'object') for (const [k, c] of Object.entries(node)) { out.push({ parent: node, key: k, value: c }); walk(c); }
  };
  walk(root);
  return out;
}

export function randomLeaf(rng) {
  return rng.weighted([
    [3, () => nastyString(rng)],
    [2, () => rng.range(-5, 70000)],
    [1, () => raw(rng.pick(RAW_TOKENS))],
    [1, () => null],
    [1, () => rng.chance(0.5)],
    [1, () => []],
    [1, () => ({})],
    [1, () => [rng.int(10), nastyString(rng)]],
    [1, () => ({ [nastyString(rng)]: nastyString(rng) })],
  ])();
}

const HEX = /^0x[0-9a-fA-F]+$/;
// Unprefixed-hex mode (opts.unprefixedHex): used for formats whose hex fields carry no 0x prefix (reconciliation envelope salt/iv/ciphertext).
const HEX_ANY = /^(?:0x)?[0-9a-fA-F]+$/;

/**
 * Applies one random structural mutation. Returns { text, kind, changed }. `changed` is false when the emitted text is
 * identical to the unmutated tree's text (a no-op mutation, for example a hex mutator that found no matching field).
 * With opts.unprefixedHex the hex mutators also match bare hex strings (no 0x prefix) and preserve the prefix they find.
 * The original tree is not modified.
 * Dup-key mutations are emitted at text level since trees cannot hold duplicate keys.
 */
export function mutateTree(rng, original, opts = {}) {
  const root = clone(original);
  const all = slots(root);
  const objects = all.filter((s) => s.value !== null && typeof s.value === 'object' && !Array.isArray(s.value));
  const strings = all.filter((s) => typeof s.value === 'string');
  const hexRe = opts.unprefixedHex ? HEX_ANY : HEX;
  const hexes = strings.filter((s) => hexRe.test(s.value));
  const pfx = (v) => (v.startsWith('0x') ? '0x' : '');
  const kind = opts.kind ?? rng.pick(['replace', 'replace', 'delete', 'add', 'dup', 'swap', 'hexcase', 'hextrunc', 'hexext', 'hexnoprefix', 'type', 'rename', 'bump', 'bigstr', 'wrapper']);
  const top = (parent, key, v) => { if (parent !== undefined) parent[key] = v; };
  let text;
  switch (kind) {
    case 'replace': { const s = all.length ? rng.pick(all) : undefined; if (s) s.parent[s.key] = randomLeaf(rng); break; }
    case 'type': { const s = all.length ? rng.pick(all) : undefined; if (s) { const v = s.value; s.parent[s.key] = typeof v === 'string' ? (hexRe.test(v) ? rng.int(1e9) : [v]) : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? String(v) : [v]; } break; }
    case 'delete': { const s = all.filter((x) => !Array.isArray(x.parent)); if (s.length) { const x = rng.pick(s); delete x.parent[x.key]; } else if (all.length) { const x = rng.pick(all); x.parent.splice(x.key, 1); } break; }
    case 'add': { const o = objects.length ? rng.pick(objects).value : root; if (o && typeof o === 'object' && !Array.isArray(o)) o[rng.chance(0.3) ? nastyString(rng) : `x${rng.int(100)}`] = randomLeaf(rng); break; }
    case 'rename': { const s = all.filter((x) => !Array.isArray(x.parent)); if (s.length) { const x = rng.pick(s); const v = x.parent[x.key]; delete x.parent[x.key]; x.parent[`${x.key}${rng.pick(['_', 'X', ' ', '\u00e9'])}`] = v; } break; }
    case 'swap': { const arrs = all.filter((x) => Array.isArray(x.value) && x.value.length >= 2); if (arrs.length) { const a = rng.pick(arrs).value; const i = rng.int(a.length); const j = rng.int(a.length); [a[i], a[j]] = [a[j], a[i]]; } else if (objects.length) { const o = rng.pick(objects).value; const ks = Object.keys(o); if (ks.length >= 2) { const [k1, k2] = [rng.pick(ks), rng.pick(ks)]; [o[k1], o[k2]] = [o[k2], o[k1]]; } } break; }
    case 'hexcase': if (hexes.length) { const s = rng.pick(hexes); const p = pfx(s.value); s.parent[s.key] = `${p}${s.value.slice(p.length).toUpperCase()}`; } break;
    case 'hextrunc': if (hexes.length) { const s = rng.pick(hexes); const p = pfx(s.value); s.parent[s.key] = s.value.slice(0, Math.max(p.length, s.value.length - rng.range(1, 4))); } break;
    case 'hexext': if (hexes.length) { const s = rng.pick(hexes); s.parent[s.key] = s.value + rng.hex(rng.range(1, 2)); } break;
    case 'hexnoprefix': if (hexes.length) { const s = rng.pick(hexes); s.parent[s.key] = s.value.slice(pfx(s.value).length); } break;
    case 'bump': { const nums = all.filter((x) => typeof x.value === 'number'); if (nums.length) { const s = rng.pick(nums); s.parent[s.key] = s.value + rng.pick([1, -1, 2 ** 31, 2 ** 53 - s.value]); } break; }
    case 'bigstr': { if (strings.length) { const s = rng.pick(strings); s.parent[s.key] = s.value + 'A'.repeat(rng.pick([1, 100, 5000, 70000])); } break; }
    case 'wrapper': { const w = stringifyWithRaw(rng.pick([[root], { v: root }, [], null, 'x', 1])); return { text: w, kind, changed: w !== stringifyWithRaw(original) }; }
    case 'dup': {
      const o = objects.length ? rng.pick(objects) : undefined;
      const keys = o ? Object.keys(o.value) : Object.keys(root);
      if (keys.length === 0) break;
      const k = rng.pick(keys);
      const base = stringifyWithRaw(root);
      const entry = `${JSON.stringify(k)}:${stringifyWithRaw((o ? o.value : root)[k])}`;
      const at = base.indexOf(entry);
      if (at < 0) break;
      const second = rng.chance(0.5) ? entry : `${JSON.stringify(k)}:${stringifyWithRaw(randomLeaf(rng))}`;
      text = `${base.slice(0, at)}${entry},${second}${base.slice(at + entry.length)}`;
      break;
    }
    default: break;
  }
  void top;
  const out = text ?? stringifyWithRaw(root);
  return { text: out, kind, changed: out !== stringifyWithRaw(original) };
}

/** Text-level byte/char mutation. Returns { text, kind }. */
export function mutateText(rng, text) {
  const kind = rng.pick(['flip', 'insert', 'delete', 'truncate', 'dupslice', 'swapadj', 'unicode', 'ws', 'bom', 'chunkdel', 'tail']);
  const at = text.length === 0 ? 0 : rng.int(text.length);
  const ch = () => String.fromCharCode(rng.range(0x20, 0x7e));
  switch (kind) {
    case 'flip': return { kind, text: text.slice(0, at) + ch() + text.slice(at + 1) };
    case 'insert': return { kind, text: text.slice(0, at) + rng.pick([ch(), '\n', '\t', '\r', '\u0000', '\u00e9', '\u2028', '"', '\\', '\ufeff', '\ud800']) + text.slice(at) };
    case 'delete': return { kind, text: text.slice(0, at) + text.slice(at + 1) };
    case 'truncate': return { kind, text: text.slice(0, at) };
    case 'dupslice': { const n = rng.range(1, 24); return { kind, text: text.slice(0, at) + text.slice(at, at + n) + text.slice(at) }; }
    case 'swapadj': return at + 1 < text.length ? { kind, text: text.slice(0, at) + text[at + 1] + text[at] + text.slice(at + 2) } : { kind, text };
    case 'unicode': return { kind, text: text.slice(0, at) + rng.pick(['\u00e9', 'e\u0301', '\u202e', '\u200b', '\uff10', '\u{1f600}', '\u0660']) + text.slice(at + 1) };
    case 'ws': return { kind, text: text.slice(0, at) + rng.pick([' ', '\n', '\t', '\r\n']) + text.slice(at) };
    case 'bom': return { kind, text: '\ufeff' + text };
    case 'chunkdel': { const n = rng.range(2, 40); return { kind, text: text.slice(0, at) + text.slice(at + n) }; }
    default: return { kind, text: text + rng.pick([' ', '\n', 'x', '}', ',', '\u0000', '{}']) };
  }
}
