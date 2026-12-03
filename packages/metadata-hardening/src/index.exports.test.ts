/**
 * WS-6: the entry point exports exactly the public API.
 *
 * `export * from './guard.js'` used to publish guard's `@internal` helpers: `resolveRng`, and
 * `requireInput`, which throws a MetadataHardeningError whose message is whatever text the caller
 * passed (`requireInput(false, secret)` echoed `secret`). Internally every call passes a fixed literal.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { requireInput } from './guard.js';
import * as mh from './index.js';

const here = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(here)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.testutil.ts'))
  .map((f) => ({ name: f, sf: ts.createSourceFile(f, readFileSync(join(here, f), 'utf8'), ts.ScriptTarget.ES2022, true) }));

/** The sorted runtime export names of `index.ts`. Update this list on purpose when the public API changes. */
const PUBLIC_API = [
  'BTC_TESTNETS', 'CANONICAL_ANNOUNCER', 'DEFAULT_BODY_BUCKETS', 'DEFAULT_DUST_SATS', 'DEFAULT_GAS_BUCKET', 'DEFAULT_PLAINTEXT_BUCKETS',
  'GHOSTPAY_FINGERPRINT_SCHEME_ID', 'HARDENED_PRESET', 'MAX_MARKUP_LENGTH', 'MAX_SETTINGS_JSON_LENGTH', 'MH_CATALOGUE', 'MH_IDS',
  'MetadataHardeningError', 'ROUTER_METADATA_LENGTH', 'RelayerPinning', 'SEQUENCE_FINAL_NO_RBF', 'SEQUENCE_RBF', 'TESTNET_CHAIN_IDS',
  'addAmountNoise', 'alignedScanRange', 'assertBtcTestnet', 'assertHardening', 'assertLocktimeEffective', 'assertNoUserAddressFilter',
  'assertOnlyAllowedTxFields', 'assertSingleAmountMode', 'assertTestnetChain', 'assertUniformSequences', 'bucketGasLimit',
  'buildConnectSources', 'buildCsp', 'buildDirectPayment', 'buildMinimalMetadata', 'chooseLocktime', 'chooseSequence', 'classifyMetadata',
  'coarsenExpiry', 'coarsenQuoteExpiry', 'coarsenQuoteTimestamp', 'dedupeLogs', 'defaultHardening', 'deriveChainKeys', 'deriveInvoiceKeyRange', 'deriveInvoiceKeys',
  'describeTagMode', 'encodeViewTagByte', 'findUnsafeAnchors', 'hardenedSettings', 'isAcceptedScheme', 'isPaid', 'normalizeFeeRate',
  'normalizeHardening', 'orderInputs', 'orderOutputs', 'padBody', 'padLengthFor', 'padPrivatePart', 'parseEndpoint', 'parseHardeningJson',
  'parseTagMode', 'pickAllowedTxFields', 'pickLogFilter', 'planChange', 'planRelease', 'pruneSeen', 'publicKeyHex', 'randomBelow',
  'randomInt', 'resolveSchemePolicy', 'roleForRequest', 'roundGross', 'shuffle', 'sriDigest', 'stripPad', 'stripPrivatePad',
  'stripPsbtFingerprints', 'validateAnnouncerConfig', 'validateHardening', 'validateRelayerUrls', 'validateRpcRoles', 'verifySri',
  'viewTagAccepts',
];

/** Names a module declares `export` with an `@internal` JSDoc tag. */
function internalExports(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  for (const st of sf.statements) {
    const exported = ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported || !ts.getJSDocTags(st).some((t) => t.tagName.text === 'internal')) continue;
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name !== undefined) out.push(st.name.text);
    else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) out.push(d.name.text);
  }
  return out;
}

/** `requireInput(...)` calls whose message is not one fixed string literal ("file:line"). */
function nonLiteralRequireInput(sf: ts.SourceFile, name: string): string[] {
  const bad: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'requireInput') {
      const msg = n.arguments[1];
      if (n.arguments.length !== 2 || msg === undefined || !(ts.isStringLiteral(msg) || ts.isNoSubstitutionTemplateLiteral(msg))) {
        bad.push(`${name}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return bad;
}

describe('WS-6 export surface of index.ts', () => {
  it('exports exactly the public API, nothing more', () => {
    expect(Object.keys(mh).sort()).toEqual(PUBLIC_API);
  });

  it('no @internal declaration of any module is reachable from the entry point', () => {
    const internal = sources.flatMap((s) => internalExports(s.sf));
    expect(internal).toEqual(expect.arrayContaining(['requireInput', 'resolveRng'])); // the scan is not vacuous
    expect(internal.filter((n) => Object.hasOwn(mh, n))).toEqual([]);
  });

  it('requireInput is only ever called with a fixed string literal, so it never echoes caller data', () => {
    const count = sources.reduce((n, s) => n + (s.sf.text.match(/\brequireInput\(/g) ?? []).length, 0);
    expect(count).toBeGreaterThan(30);
    expect(sources.flatMap((s) => nonLiteralRequireInput(s.sf, s.name))).toEqual([]);
    // Self-test: the check flags a variable or a template with a substitution.
    const probe = ts.createSourceFile('x.ts', 'requireInput(a, msg); requireInput(a, `x ${y}`); requireInput(a); requireInput(a, "ok");', ts.ScriptTarget.ES2022, true);
    expect(nonLiteralRequireInput(probe, 'x.ts')).toHaveLength(3);
  });

  it('requireInput (internal) throws its fixed message, or fixed text for a non-string one', () => {
    expect(() => requireInput(false, 'bound out of range')).toThrowError(new mh.MetadataHardeningError('INVALID_INPUT', 'bound out of range'));
    expect(() => requireInput(false, { toString: () => 'leak' } as never)).toThrowError(/^invalid input$/);
    expect(() => requireInput(true, 'x')).not.toThrow();
  });
});
