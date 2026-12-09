/** Keys of the spec section-2 "NOT protected" list. All must be shown before first use (CT-UX-1). */
export const NOT_PROTECTED_KEYS = [
  'CT_NP_EDGES_PUBLIC',
  'CT_NP_WRAP_UNWRAP_PUBLIC',
  'CT_NP_DECRYPTORS',
  'CT_NP_OPERATOR_TRUST',
  'CT_NP_DECRYPT_METADATA',
  'CT_NP_ACL_PUBLIC',
  'CT_NP_ZERO_TRANSFER',
  'CT_NP_GAS_FUNDING_LINK',
  'CT_NP_SUPPLY_LEAK',
  'CT_NP_FEE_RECIPIENT',
] as const;

/** Key of a NOT-protected copy entry. */
export type NotProtectedKey = (typeof NOT_PROTECTED_KEYS)[number];

/** UI copy keyed by `CTCopy` key. Wording follows CT-UX-3: no claim of anonymity or untraceability. */
export const CT_COPY: Readonly<Record<string, string>> = {
  CT_HIDES_AMOUNT_ONLY:
    'Amount hidden on-chain from the public. Visible to you and the seller; in a quiet week the fee recipient can work it out from the fee total; the encryption operator can reveal it if it misbehaves. Who pays whom, when, and which token stays public.',
  CT_WRAP_PUBLIC:
    'Wrapping into the confidential token shows the wrapped amount on-chain. Wrap a round sum ahead of time, not the exact invoice amount.',
  CT_WRAP_EQUALS_GROSS: 'You are wrapping exactly the invoice amount. That makes the amount public. Wrap a larger round sum earlier.',
  CT_WRAP_NOT_ROUND: 'This wrap amount is not a round sum. A round denomination is harder to match to one invoice.',
  CT_UNWRAP_PUBLIC: 'Unwrapping shows the unwrapped amount on-chain and pays it out as a normal token transfer.',
  CT_TRUST_ZAMA:
    'Confidentiality depends on the Zama key-management and coprocessor operators. If enough of them collude or are compromised, amounts can be revealed.',
  CT_TRUST_FHENIX: 'Confidentiality depends on the Fhenix coprocessor network.',
  CT_TRUST_INCO_TEE: 'Confidentiality depends on trusted-hardware attestation by Inco.',
  CT_TESTNET_ONLY: 'Test network only. Test tokens have no value. Do not use real funds.',
  CT_OTHER_CHAIN: 'Different chain, not available in this build.',
  CT_M_NO_PRIVACY: 'Local simulation. Nothing is hidden. For development and tests only.',
  CT_NP_EDGES_PUBLIC:
    'Payer address, stealth address, token, time and the use of the router stay public. This hides how much, not who or when.',
  CT_NP_WRAP_UNWRAP_PUBLIC: 'Wrap and unwrap amounts are public on-chain.',
  CT_NP_DECRYPTORS:
    'The payer, the seller and the party that holds the stealth key can decrypt the amounts they are allowed on, and the fee recipient can decrypt the fee total (see below).',
  CT_NP_OPERATOR_TRUST: 'The encryption operator (key management and coprocessors) can reveal amounts if it misbehaves.',
  CT_NP_DECRYPT_METADATA:
    'Revealing an amount goes through a hosted relayer, which sees the stealth address, the handle, your network address and the time.',
  CT_NP_ACL_PUBLIC: 'Who is allowed to decrypt which value is recorded on-chain and should be assumed public.',
  CT_NP_ZERO_TRANSFER:
    'A payment can silently transfer 0 if the payer balance was too low. Only decrypting the received amount confirms payment.',
  CT_NP_GAS_FUNDING_LINK: 'Funding the stealth address with gas can link it to the funder.',
  CT_NP_SUPPLY_LEAK: 'The wrapped total supply is public; with few users, changes can reveal wrap amounts.',
  CT_NP_FEE_RECIPIENT:
    "Fees are pooled in the router and sent to the fee recipient at most once a week. The fee recipient can decrypt that total. If a week has only one payment, the total is that payment's fee, which shows its amount to within 400 base units.",
};

/**
 * Words the UI must not use about these options (CT-UX-3 and the repo wording rule in SECURITY.md /
 * `docs/user/privacy-limits.md`): no anonymity claims, no "breaks the (on-chain) link" claims (a claim that two
 * on-chain events cannot be matched), and no audited / deployed / mainnet-ready / "verified seller" claims (nothing is
 * audited or deployed; testnet only). Unqualified "secure" and "encrypted amount"
 * are refused too: they imply protection the copy does not state (say what is hidden, from whom, and what stays public).
 */
const FORBIDDEN =
  /\b(anonym\w*|untraceab\w*|unlinkab\w*|private\w*|mix\w*|tumbl\w*|break(s|ing)?\s+the\s+(on[- ]?chain\s+)?link|audited|deployed|mainnet[- ]ready|verified\s+seller|secure(ly|d)?|encrypted[\s-]+amounts?)\b/i;

/** Format characters (zero-width space and joiners, soft hyphen, BOM, bidi controls) that can hide a banned word. */
const FORMAT_CHARS = /\p{Cf}/gu;
/**
 * Copy is English-only (DEVIATIONS item 10). Any other character outside printable ASCII could be a look-alike letter,
 * so it is reported, except the typographic punctuation the copy uses.
 */
const NON_ASCII = /[^\x20-\x7E\n\u2013\u2014\u2018\u2019\u201C\u201D\u2026]/u;

/**
 * Returns the first forbidden wording found in `text`, or `null`.
 * @param text UI copy to check.
 */
export function findForbiddenWording(text: string): string | null {
  const m = FORBIDDEN.exec(text.normalize('NFKC').replace(FORMAT_CHARS, ''));
  if (m) return m[0];
  return NON_ASCII.test(text) ? 'non-ASCII character' : null;
}
