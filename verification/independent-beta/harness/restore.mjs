// M12 has one synthetic payment. Require a readable, unfiltered observation count,
// its original transaction (not just the invoice card) and the invoice under test.
// The seller oracle still judges incorrect credit and missing reorg notices.
export function restoreObservation(view, hash, invoice) {
  if (view?.closed || view?.ledgerLocked !== false || !hash || !invoice) return null;
  const card = view.cards?.find((c) => c.digest === invoice);
  if (!card) return null;
  const text = view.ledgerText ?? '';
  const count = /\b(\d+) stored records? in the current seller and chain scope\./.exec(text)?.[1];
  const rows = [...text.matchAll(/\bTransaction:\s*(0x[0-9a-f]{64})\b/gi)];
  if (count === '0' && !rows.length && text.includes('No records saved.') && card.text.includes('No linked observation.')) return 0;
  if (count === '1' && rows.length === 1 && rows[0][1].toLowerCase() === hash.toLowerCase()) return 1;
  return null;
}
