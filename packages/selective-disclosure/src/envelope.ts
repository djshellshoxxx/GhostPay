/**
 * Envelope parsing and serialization (DESIGN.md section 2, step 1). Pure; no I/O.
 */
import { canonicalize, parseStrictJson } from '@ghostpay/invoice-schema';
import { hasExactKeys } from './encoding.js';
import { ENVELOPE_SCHEMA } from './types.js';
import type { ParsedEnvelope, ReasonCode, StatementId, StatementModule } from './types.js';

export const MAX_ENVELOPE_CHARS = 65_536;

export type EnvelopeParseResult =
  | { readonly ok: true; readonly env: ParsedEnvelope; readonly module: StatementModule }
  | { readonly ok: false; readonly status: 'invalid' | 'unsupported'; readonly reason: ReasonCode };

const invalid = (reason: ReasonCode): EnvelopeParseResult => ({ ok: false, status: 'invalid', reason });
const unsupported = (reason: ReasonCode): EnvelopeParseResult => ({ ok: false, status: 'unsupported', reason });

export function parseEnvelope(
  text: unknown,
  modules: ReadonlyMap<StatementId, StatementModule>,
): EnvelopeParseResult {
  if (typeof text !== 'string') return invalid('MALFORMED');
  if (text.length > MAX_ENVELOPE_CHARS) return invalid('TOO_LARGE');
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch {
    return invalid('MALFORMED');
  }
  try {
    if (canonicalize(parsed) !== text) return invalid('NON_CANONICAL');
  } catch {
    return invalid('NON_CANONICAL');
  }
  if (!hasExactKeys(parsed, ['schema', 'statement', 'version', 'method', 'body'])) return invalid('ENVELOPE_SCHEMA');
  if (parsed['schema'] !== ENVELOPE_SCHEMA) return invalid('ENVELOPE_SCHEMA');
  const statement = parsed['statement'];
  if (typeof statement !== 'string') return invalid('ENVELOPE_SCHEMA');
  const module = modules.get(statement as StatementId);
  if (module === undefined || module.id !== statement) return unsupported('UNKNOWN_STATEMENT');
  if (parsed['version'] !== module.version) return unsupported('UNSUPPORTED_VERSION');
  if (parsed['method'] !== module.method) return unsupported('METHOD_MISMATCH');
  if (text.length > module.maxEnvelopeChars) return invalid('TOO_LARGE');
  return {
    ok: true,
    env: { statement: module.id, version: module.version, method: module.method, body: parsed['body'] },
    module,
  };
}

/** Canonical envelope text. */
export function serializeEnvelope(statement: StatementId, version: number, method: string, body: unknown): string {
  return canonicalize({ schema: ENVELOPE_SCHEMA, statement, version, method, body });
}
