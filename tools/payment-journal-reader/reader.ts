import { parseStrictJson } from '@ghostpay/invoice-schema';
import { openJournalBackup } from '../../apps/web/src/lib/attemptJournalPortable';
import { readAttempts, type WalletAttempt } from '../../apps/web/src/lib/duplicateAttemptJournal';
import { normalizeJournalText } from './normalize';

// v1 bounds two 100,000-byte lists by wrapping them in "[", "," and "]".
// Hex armor covers the plaintext, salt, IV and authentication tag.
const MAX_PLAINTEXT_BYTES = 2 * 100_000 + 3;
// A re-saved copy may carry a byte-order mark and line endings; openJournalBackup still bounds the trimmed text exactly.
const FILE_SLACK_BYTES = 1024;
const MAX_FILE_BYTES = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.'.length
  + 2 * (16 + 12 + MAX_PLAINTEXT_BYTES + 16) + FILE_SLACK_BYTES;
// Shown above the records of an opened journal. It limits what the page claims; it states no fact about this file.
const EXPORT_SCOPE_NOTE = 'This file shows what this export contained when it was saved; '
  + 'it cannot show payments made after it, or whether any record is absent from it.';

function readPartition(value: unknown): readonly WalletAttempt[] {
  if (!Array.isArray(value)) throw new Error('Invalid journal');
  const json = JSON.stringify(value);
  return readAttempts({
    getItem: () => json,
    setItem: () => { throw new Error('Read-only journal'); },
  });
}

function readEvidence(plain: string): readonly [readonly WalletAttempt[], readonly WalletAttempt[]] {
  const payload = parseStrictJson(plain);
  if (!Array.isArray(payload) || payload.length !== 2) throw new Error('Invalid journal');
  const active = readPartition(payload[0]);
  const dismissed = readPartition(payload[1]);
  if (dismissed.some(attempt => attempt.kind !== 'payment')) {
    throw new Error('Invalid dismissed payment');
  }
  return [active, dismissed];
}

function showList(title: string, attempts: readonly WalletAttempt[]): DocumentFragment {
  const section = document.createDocumentFragment();
  const heading = document.createElement('h2');
  heading.textContent = title + ' (' + attempts.length + ')';
  section.append(heading);
  for (const attempt of attempts) {
    const record = document.createElement('article');
    const heading = document.createElement('h3');
    heading.textContent = attempt.kind + ' · ' + attempt.status;
    record.append(heading);
    const details = document.createElement('dl');
    const fields = [
      ['Attempt ID', attempt.id], ['Intent key', attempt.key], ['Chain ID', attempt.chainId],
      ['Account', attempt.account], ['Created (Unix milliseconds)', attempt.createdAt],
      ['Transaction hash', attempt.hash], ['Authorized call digest', attempt.txDigest],
      ['Observed nonce', attempt.nonce], ['Linked replacement hashes', attempt.replacements?.join(', ')],
    ] as const;
    for (const [label, value] of fields) {
      if (value === undefined) continue;
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = label;
      description.textContent = String(value);
      details.append(term, description);
    }
    record.append(details);
    section.append(record);
  }
  return section;
}

const form = document.querySelector<HTMLFormElement>('#journal-form')!;
const fileInput = document.querySelector<HTMLInputElement>('#journal-file')!;
const passphrase = document.querySelector<HTMLInputElement>('#passphrase')!;
const openButton = document.querySelector<HTMLButtonElement>('#open-journal')!;
const status = document.querySelector<HTMLElement>('#status')!;
const evidence = document.querySelector<HTMLElement>('#evidence')!;
let revision = 0;
let opening = false;

function invalidate(): void {
  revision++;
  evidence.replaceChildren();
  status.textContent = '';
}

function clear(): void {
  invalidate();
  form.reset();
}

fileInput.addEventListener('change', () => {
  invalidate();
  passphrase.value = '';
});
passphrase.addEventListener('input', invalidate);
document.querySelector('#clear-journal')!.addEventListener('click', clear);
window.addEventListener('pagehide', clear);

async function openSelectedJournal(): Promise<void> {
  if (opening) return;
  invalidate();
  const current = revision;
  const file = fileInput.files?.[0];
  const secret = passphrase.value;
  passphrase.value = '';
  if (!file || file.size === 0 || file.size > MAX_FILE_BYTES || !secret) {
    status.textContent = 'Select a valid encrypted journal and enter its passphrase.';
    return;
  }
  opening = true;
  openButton.disabled = true;
  status.textContent = 'Opening journal…';
  try {
    const contents = await file.text();
    if (current !== revision) return;
    const plain = await openJournalBackup(normalizeJournalText(contents), secret, MAX_PLAINTEXT_BYTES);
    if (current !== revision) return;
    const [active, dismissed] = readEvidence(plain);
    // A stale mirror may reintroduce a dismissed ID before export finishes normalizing storage.
    // Keep both authenticated copies visible even if they carry different evidence.
    const activeIds = new Set(active.map(attempt => attempt.id));
    const sharedIds = dismissed.map(attempt => attempt.id).filter(id => activeIds.has(id));
    const scope = document.createElement('p');
    scope.id = 'export-scope';
    scope.textContent = EXPORT_SCOPE_NOTE;
    evidence.replaceChildren(scope, showList('Active attempts', active), showList('Dismissed payments', dismissed));
    if (sharedIds.length > 0) {
      const warning = document.createElement('p');
      warning.id = 'overlap-warning';
      warning.textContent = 'Each of the following attempt IDs has two saved copies, one in each list. '
        + 'Compare both copies and check any conflicting fields against the original wallet and chain records. '
        + 'A repeated ID alone cannot establish how many transactions occurred. ' + sharedIds.join(', ');
      evidence.prepend(warning);
    }
    status.textContent = 'Journal opened. These records describe local wallet activity. Chain outcomes require separate verification.';
  } catch {
    if (current === revision) {
      evidence.replaceChildren();
      status.textContent = 'Unable to open this journal. Check the file and passphrase.';
    }
  } finally {
    opening = false;
    openButton.disabled = false;
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  void openSelectedJournal();
});
