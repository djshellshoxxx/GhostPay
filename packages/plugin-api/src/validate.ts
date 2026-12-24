/** Error thrown by the shape helpers; callers translate it to their own error type. */
export class ShapeError extends Error {
  public constructor(public readonly path: string) {
    super('shape');
    this.name = 'ShapeError';
  }
}

const SAFE_KEY_RE = /^[A-Za-z0-9_$-]{1,64}$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]{0,9})$/;

function join(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

function safeKey(key: string): string {
  return SAFE_KEY_RE.test(key) ? key : '<invalid>';
}

/**
 * Reads an own data property without walking the prototype chain or invoking getters.
 * Throws {@link ShapeError} if the property is an accessor or Proxy traps fail.
 */
export function readOwnData(
  value: object,
  key: string,
  path: string,
): { present: boolean; value: unknown } {
  let d: PropertyDescriptor | undefined;
  try {
    d = Object.getOwnPropertyDescriptor(value, key);
  } catch {
    throw new ShapeError(path);
  }
  if (d === undefined) return { present: false, value: undefined };
  if (!Object.hasOwn(d, 'value')) throw new ShapeError(path);
  return { present: true, value: d.value };
}

/**
 * Reads own data properties of a plain object. `required` keys must exist,
 * `optional` keys may; any other key, any accessor property, symbol keys and
 * non-plain prototypes are rejected. Values are read exactly once.
 */
export function readShape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  path: string,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new ShapeError(path);
  const allowed = new Set([...required, ...optional]);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  try {
    if (Array.isArray(value)) throw new ShapeError(path);
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new ShapeError(path);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new ShapeError(path);
    for (const key of Object.getOwnPropertyNames(value)) {
      const k = safeKey(key);
      if (!allowed.has(key)) throw new ShapeError(join(path, k));
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (d === undefined || !Object.hasOwn(d, 'value')) throw new ShapeError(join(path, k));
      out[key] = d.value;
    }
  } catch (e) {
    if (e instanceof ShapeError) throw e;
    throw new ShapeError(path);
  }
  for (const key of required) if (!Object.hasOwn(out, key)) throw new ShapeError(join(path, key));
  return out;
}

/** Reads a plain array (no holes, no extra props) of at most `max` items. */
export function readArray(value: unknown, max: number, path: string): unknown[] {
  const out: unknown[] = [];
  try {
    if (!Array.isArray(value)) throw new ShapeError(path);
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new ShapeError(path);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new ShapeError(path);
    const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      lenDesc === undefined ||
      !Object.hasOwn(lenDesc, 'value') ||
      typeof lenDesc.value !== 'number' ||
      !Number.isSafeInteger(lenDesc.value) ||
      lenDesc.value < 0 ||
      lenDesc.value > max
    ) {
      throw new ShapeError(path);
    }
    const len = lenDesc.value;
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === 'length') continue;
      if (!ARRAY_INDEX_RE.test(key) || Number(key) >= len) throw new ShapeError(path);
    }
    for (let i = 0; i < len; i++) {
      const d = Object.getOwnPropertyDescriptor(value, i);
      if (d === undefined || !Object.hasOwn(d, 'value')) throw new ShapeError(`${path}[${i}]`);
      out.push(d.value);
    }
  } catch (e) {
    if (e instanceof ShapeError) throw e;
    throw new ShapeError(path);
  }
  return out;
}

export function readString(value: unknown, re: RegExp, path: string): string {
  if (typeof value !== 'string' || !re.test(value)) throw new ShapeError(path);
  return value;
}

export function readInt(value: unknown, min: number, max: number, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ShapeError(path);
  }
  return value === 0 ? 0 : value;
}

export function readBool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new ShapeError(path);
  return value;
}

/** Printable text without control, bidi-override, line-sep, lone-surrogate or zero-width characters; 1..max chars. */
export function textRe(max: number): RegExp {
  return new RegExp(
    `^(?![\\s])[^\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff\\ud800-\\udfff]{1,${max}}$`,
    'u',
  );
}
