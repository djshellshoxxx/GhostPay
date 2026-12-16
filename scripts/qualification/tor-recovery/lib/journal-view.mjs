// Normalises what the reader shows and what the independent oracle decrypts into one comparable shape, so a scenario can
// assert "the page displays exactly the authenticated plaintext, nothing more and nothing less".
export const MESSAGES = Object.freeze({
  opened: 'Journal opened. These records describe local wallet activity. Chain outcomes require separate verification.',
  refused: 'Unable to open this journal. Check the file and passphrase.',
  precheck: 'Select a valid encrypted journal and enter its passphrase.',
});

/**
 * The one sentence the reader shows above the records of an opened journal (G1). It limits the claim instead of making one,
 * is identical for every file (so it carries no freshness information) and must pass FORBIDDEN_CLAIMS below.
 */
export const SCOPE_NOTE = 'This file shows what this export contained when it was saved; it cannot show payments made after it, or whether any record is absent from it.';

const FIELD_LABELS = {
  id: 'Attempt ID', key: 'Intent key', chainId: 'Chain ID', account: 'Account', createdAt: 'Created (Unix milliseconds)',
  hash: 'Transaction hash', txDigest: 'Authorized call digest', nonce: 'Observed nonce', replacements: 'Linked replacement hashes',
};

function viewOf(record, list) {
  const out = { list, kind: record.kind, status: record.status };
  for (const [name, label] of Object.entries(FIELD_LABELS)) {
    const value = record[name];
    if (value !== undefined) out[label] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** The records the oracle decrypted, in the order the reader renders them: active list then dismissed list. */
export function viewFromPlaintext(plain) {
  const [active, dismissed] = JSON.parse(plain);
  return [...active.map((r) => viewOf(r, 'active')), ...dismissed.map((r) => viewOf(r, 'dismissed'))];
}

/** The records one reader result displays, using its two section headings to recover the list of each card. */
export function viewFromDom(state) {
  const counts = state.headings.map((h) => Number(/\((\d+)\)$/.exec(h)?.[1]));
  const lists = counts.flatMap((n, i) => Array.from({ length: n }, () => (i === 0 ? 'active' : 'dismissed')));
  return state.articles.map((a, i) => {
    const [kind, status] = a.title.split(' · ');
    return { list: lists[i], kind, status, ...a.fields };
  });
}

/** Claims the reader must never make about a backup it opened (no completeness, freshness, safety or anonymity claims). */
export const FORBIDDEN_CLAIMS = /\b(complete(?:ly|ness)?|up[- ]to[- ]date|latest|verified|authenticated|authentic|secure[d]?|anonymous|untraceable|guarantee[d]?|safe to (?:pay|send)|nothing (?:is )?missing|no (?:other|further) payments|all (?:payments|attempts|records))\b/i;
