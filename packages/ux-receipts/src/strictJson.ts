import { ReceiptError } from './errors.js';
import { isWellFormedString } from './validate.js';

const MAX_DEPTH = 16;
const NUMBER_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

class StrictJsonParser {
  private i = 0;

  public constructor(private readonly s: string) {}

  public parse(): unknown {
    this.ws();
    const value = this.value(0);
    this.ws();
    if (this.i !== this.s.length) {
      throw new ReceiptError('MALFORMED', '', 'unexpected trailing JSON input');
    }
    return value;
  }

  private ws(): void {
    while (this.i < this.s.length) {
      const c = this.s.charCodeAt(this.i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.i++;
      else return;
    }
  }

  private value(depth: number): unknown {
    if (depth > MAX_DEPTH) {
      throw new ReceiptError('MALFORMED', '', 'JSON nesting too deep');
    }
    const ch = this.s[this.i];
    if (ch === '{') return this.object(depth);
    if (ch === '[') return this.array(depth);
    if (ch === '"') return this.string();
    if (ch === 't') return this.literal('true', true);
    if (ch === 'f') return this.literal('false', false);
    if (ch === 'n') return this.literal('null', null);
    return this.number();
  }

  private literal(word: string, result: boolean | null): boolean | null {
    if (!this.s.startsWith(word, this.i)) {
      throw new ReceiptError('MALFORMED', '', 'invalid JSON literal');
    }
    this.i += word.length;
    return result;
  }

  private number(): number {
    const start = this.i;
    while (this.i < this.s.length && /[-+.0-9eE]/.test(this.s[this.i]!)) this.i++;
    const token = this.s.slice(start, this.i);
    if (!NUMBER_RE.test(token)) {
      throw new ReceiptError('MALFORMED', '', 'invalid JSON number');
    }
    const n = Number(token);
    if (!Number.isFinite(n)) {
      throw new ReceiptError('MALFORMED', '', 'non-finite JSON number');
    }
    return n;
  }

  private string(): string {
    this.i++;
    let out = '';
    while (this.i < this.s.length) {
      const code = this.s.charCodeAt(this.i);
      if (code === 0x22) {
        this.i++;
        return out;
      }
      if (code < 0x20) {
        throw new ReceiptError('MALFORMED', '', 'unescaped control character in JSON string');
      }
      if (code !== 0x5c) {
        out += this.s[this.i]!;
        this.i++;
        continue;
      }
      const esc = this.s[this.i + 1];
      this.i += 2;
      switch (esc) {
        case '"':
        case '\\':
        case '/':
          out += esc;
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'u': {
          const hex = this.s.slice(this.i, this.i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new ReceiptError('MALFORMED', '', 'invalid JSON unicode escape');
          }
          const unit = Number.parseInt(hex, 16);
          this.i += 4;
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (!this.s.startsWith('\\u', this.i)) {
              throw new ReceiptError('MALFORMED', '', 'unpaired high surrogate');
            }
            const lowHex = this.s.slice(this.i + 2, this.i + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(lowHex)) {
              throw new ReceiptError('MALFORMED', '', 'invalid low surrogate escape');
            }
            const low = Number.parseInt(lowHex, 16);
            if (low < 0xdc00 || low > 0xdfff) {
              throw new ReceiptError('MALFORMED', '', 'invalid low surrogate');
            }
            this.i += 6;
            out += String.fromCharCode(unit, low);
          } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            throw new ReceiptError('MALFORMED', '', 'unpaired low surrogate');
          } else {
            out += String.fromCharCode(unit);
          }
          break;
        }
        default:
          throw new ReceiptError('MALFORMED', '', 'invalid JSON escape');
      }
    }
    throw new ReceiptError('MALFORMED', '', 'unterminated JSON string');
  }

  private array(depth: number): unknown[] {
    this.i++;
    const out: unknown[] = [];
    this.ws();
    if (this.s[this.i] === ']') {
      this.i++;
      return out;
    }
    for (;;) {
      this.ws();
      out.push(this.value(depth + 1));
      this.ws();
      const sep = this.s[this.i++];
      if (sep === ']') return out;
      if (sep !== ',') throw new ReceiptError('MALFORMED', '', 'expected comma or ]');
    }
  }

  private object(depth: number): Record<string, unknown> {
    this.i++;
    const out = Object.create(null) as Record<string, unknown>;
    this.ws();
    if (this.s[this.i] === '}') {
      this.i++;
      return out;
    }
    for (;;) {
      this.ws();
      if (this.s[this.i] !== '"') throw new ReceiptError('MALFORMED', '', 'expected string key');
      const key = this.string();
      if (Object.hasOwn(out, key)) throw new ReceiptError('MALFORMED', '', 'duplicate JSON key');
      this.ws();
      if (this.s[this.i++] !== ':') throw new ReceiptError('MALFORMED', '', 'expected colon');
      this.ws();
      const val = this.value(depth + 1);
      // Store __proto__ safely as an own enumerable data property without mutating prototypes.
      Object.defineProperty(out, key, { value: val, enumerable: true, writable: true, configurable: true });
      this.ws();
      const sep = this.s[this.i++];
      if (sep === '}') return out;
      if (sep !== ',') throw new ReceiptError('MALFORMED', '', 'expected comma or }');
    }
  }
}

/** Strict RFC 8259 parser rejecting duplicate keys, lone surrogates, deep nesting, and trailing tokens. */
export function parseStrictReceiptJson(text: string): unknown {
  if (!isWellFormedString(text)) {
    throw new ReceiptError('MALFORMED', '', 'ill-formed Unicode text');
  }
  return new StrictJsonParser(text).parse();
}
