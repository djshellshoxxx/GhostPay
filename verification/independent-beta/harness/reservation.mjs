import { cardClasses } from './seller-oracle.mjs';

// Let replay reach the log read. On Resume, leave the provider healthy except for
// the original receipt, or the scan will restore that link before the second payment.
export async function withReservationFault(rpc, stage, hash, scan) {
  if (!hash || !['interrupt', 'competing'].includes(stage)) throw new Error('harness: missing reservation fault setup');
  const original = hash.toLowerCase();
  const held = rpc.withheldReceipts.has(original);
  const { mode, failOnLogs, onWithheldReceipt } = rpc;
  let armed = false;
  let withheld = false;
  try {
    const result = await scan(() => {
      armed = true;
      if (stage === 'interrupt') rpc.failOnLogs = true;
      else {
        rpc.withheldReceipts.add(original);
        rpc.onWithheldReceipt = (h) => { if (h === original) withheld = true; };
      }
    });
    const fired = stage === 'interrupt' ? rpc.failOnLogs === false && rpc.mode === 'down' : withheld;
    return { ...result, faultFired: armed && fired };
  } finally {
    rpc.mode = mode;
    rpc.failOnLogs = failOnLogs;
    rpc.onWithheldReceipt = onWithheldReceipt;
    if (!held) rpc.withheldReceipts.delete(original);
  }
}

// Match identifiers by their labels on a single observation. A still-linked
// invoice, another transaction's warning or a duplicated row cannot qualify.
function rowState(rows, hash, invoice) {
  const found = rows.filter((s) => /Transaction:\s*(0x[0-9a-f]{64})\b/i.exec(s)?.[1].toLowerCase() === hash);
  if (!found.length) return 'absent';
  const link = /Manual invoice link \(or a local match you confirmed\):\s*(0x[0-9a-f]{64})\b/i.exec(found[0]);
  if (found.length !== 1 || link?.[1].toLowerCase() !== invoice) return null;
  if (found[0].includes('Unverified observation.')) return 'reserved';
  return found[0].includes('Router-verified when scanned') ? 'verified' : null;
}

export function verifyReservation(step, world, before, obs, result) {
  const invoice = world.actions.X.find((a) => a.op === 'confirm')?.proposalFor;
  const hashes = world.payments.X.map((p) => p.hash?.toLowerCase());
  const [first, second] = hashes;
  const count = step.reservation === 'interrupt' ? 1 : 2;
  if (!invoice || hashes.length !== count || new Set(hashes).size !== count ||
      hashes.some((h) => !h || world.chain.truth(h).success !== true)) return false;

  const ledgerMatches = (view, reserved, manual = false) => {
    if (view?.closed || view?.ledgerLocked !== false || !view.storedRows) return false;
    const cards = view.cards.filter((c) => c.digest === invoice);
    if (cards.length !== 1) return false;
    if (rowState(view.storedRows, first, invoice) !== (reserved ? 'reserved' : 'verified')) return false;
    if (second && rowState(view.storedRows, second, invoice) !== (manual ? 'verified' : 'absent')) return false;
    const text = cards[0].text;
    const tags = cardClasses(text);
    const n = (reserved ? 0 : 1) + (manual ? 1 : 0);
    if (tags.includes('linked') !== (n > 0) || tags.includes('unverified') !== reserved ||
        tags.includes('multiple') !== (n === 2) || tags.includes('above') !== (n === 2)) return false;
    return n === 0 || (text.includes(`Distinct linked observations: ${n}.`) &&
      (n === 2 || text.includes('Linked total equals the expected net amount.')));
  };

  // Exactly one current verified match and one manual action. An earlier result
  // or the unverified original announcement cannot stand in for the second payment.
  const competing = (view) => {
    if (!ledgerMatches(view, true) || view.buttons.includes('Confirm proposed invoice match') ||
        view.ledgerText?.toLowerCase().includes(`exact local match proposed: invoice ${invoice}`)) return false;
    const current = view.matches.filter((s) => !/Earlier result from this session|Claimed, not confirmed|could not be verified|waiting for enough confirmations/i.test(s));
    return current.length === 1 && /Transaction:?\s+(0x[0-9a-f]{64})\b/i.exec(current[0])?.[1].toLowerCase() === second &&
      view.buttons.filter((s) => s === 'Add verified payment to ledger').length === 1;
  };

  const manual = world.actions.X.some((a) => a.op === 'manualLink');
  switch (step.reservation) {
    case 'interrupt':
      return result.outcome === 'error' && ledgerMatches(before.S1, false) && ledgerMatches(obs.S1, true);
    case 'pay':
      return ledgerMatches(before.S1, true) && ledgerMatches(obs.S1, true);
    case 'competing':
      return ledgerMatches(before.S1, true) && competing(obs.S1);
    case 'decision':
      if (!competing(before.S1) || !ledgerMatches(obs.S1, true, manual)) return false;
      if (step.op === 'confirm') return result.clicked === 'no-button' && result.effective === false;
      // SA8 records an accepted annotation. A visible refusal is also a real decision.
      return result.clicked === 'clicked' && result.linked === manual && result.refused === !manual;
    case 'restored':
      return ledgerMatches(obs.S1, false, manual) && (step.op !== 'compareTabs' || ledgerMatches(obs.S2, false, manual));
    default:
      return false;
  }
}
