import { readFileSync } from 'node:fs';
import type { RuntimeOp } from './protocol.js';

/** Reads `protocol.vectors.json`. The file itself explains its tags (`about`). */
export interface Vector {
  readonly name: string;
  readonly op: RuntimeOp;
  readonly message: unknown;
  readonly invalid: readonly { readonly name: string; readonly code?: string; readonly message: unknown }[];
}

type Json = null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json };
interface RawCase { readonly name: string; readonly code?: string; readonly message?: Json; readonly set?: { readonly [path: string]: Json }; readonly drop?: string }
interface RawVector { readonly name: string; readonly op: string; readonly message: Json; readonly invalid: readonly RawCase[] }
interface RawFile { readonly epoch: string; readonly ops: readonly string[]; readonly codes: readonly string[]; readonly requests: readonly RawVector[]; readonly replies: readonly RawVector[] }

const RAW = JSON.parse(readFileSync(new URL('./protocol.vectors.json', import.meta.url), 'utf8')) as RawFile;

const bytes = (hex: string): Uint8Array<ArrayBuffer> => Uint8Array.from(hex.match(/../g) ?? [], (x) => parseInt(x, 16));

/** JSON value with its tags replaced by the real thing. */
function build(v: Json): unknown {
  if (Array.isArray(v)) return (v as readonly Json[]).map(build);
  if (typeof v !== 'object' || v === null) return v;
  const o = v as { readonly [k: string]: Json };
  const [tag, x] = Object.entries(o)[0] ?? [];
  switch (tag) {
    case '$bytes': return bytes(x as string).buffer;
    case '$view': return bytes(x as string);
    case '$zeros': return new ArrayBuffer(x as number);
    case '$bigint': return BigInt(x as string);
    case '$number': return Number(x);
    case '$undefined': return undefined;
    case '$text': return (x as readonly (string | readonly [string, number])[]).map((p) => (typeof p === 'string' ? p : p[0].repeat(p[1]))).join('');
    default: return Object.fromEntries(Object.entries(o).map(([k, y]) => [k, build(y)]));
  }
}

function edited(base: Json, c: RawCase): unknown {
  if (c.message !== undefined) return build(c.message);
  const out = build(base) as Record<string, unknown>;
  const at = (path: string): readonly [Record<string, unknown>, string] => {
    const parts = path.split('.');
    const last = parts.pop() as string;
    return [parts.reduce((o, k) => o[k] as Record<string, unknown>, out), last];
  };
  for (const [path, v] of Object.entries(c.set ?? {})) {
    const [o, k] = at(path);
    o[k] = build(v);
  }
  if (c.drop !== undefined) {
    const [o, k] = at(c.drop);
    delete o[k];
  }
  return out;
}

/** Fresh objects on every call, so a test may change or transfer them. */
const vectors = (list: readonly RawVector[]): Vector[] => list.map((v) => ({
  name: v.name, op: v.op as RuntimeOp, message: build(v.message),
  invalid: v.invalid.map((c) => ({ name: c.name, ...(c.code === undefined ? {} : { code: c.code }), message: edited(v.message, c) })),
}));

export const requestVectors = (): Vector[] => vectors(RAW.requests);
export const replyVectors = (): Vector[] => vectors(RAW.replies);
export const VECTOR_EPOCH = RAW.epoch;
export const VECTOR_OPS = RAW.ops;
export const VECTOR_CODES = RAW.codes;
/** Every reply vector answers the only open call, which has this id. */
export const OPEN_ID = 7;
