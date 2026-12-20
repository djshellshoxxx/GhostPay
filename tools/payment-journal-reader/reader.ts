import { JOURNAL_ERROR } from './messages';
import { openJournalBackup } from '../../apps/web/src/lib/attemptJournalPortable';
import {
  MAX_ATTEMPT_JOURNAL_FILE_BYTES,
  MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES,
  parseAttemptJournalBackup,
  type WalletAttempt,
} from '../../apps/web/src/lib/duplicateAttemptJournal';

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
  if (!file || file.size === 0 || file.size > MAX_ATTEMPT_JOURNAL_FILE_BYTES || !secret) {
    status.textContent = 'Select a valid encrypted journal and enter its passphrase.';
    return;
  }
  opening = true;
  openButton.disabled = true;
  status.textContent = 'Opening journal…';
  try {
    const contents = await file.text();
    if (current !== revision) return;
    const plain = await openJournalBackup(contents, secret, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
    if (current !== revision) return;
    const [active, dismissed] = parseAttemptJournalBackup(plain);
    // A stale mirror may reintroduce a dismissed ID before export finishes normalizing storage.
    // Keep both authenticated copies visible even if they carry different evidence.
    const activeIds = new Set(active.map(attempt => attempt.id));
    const sharedIds = dismissed.map(attempt => attempt.id).filter(id => activeIds.has(id));
    evidence.replaceChildren(showList('Active attempts', active), showList('Dismissed payments', dismissed));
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
      status.textContent = JOURNAL_ERROR;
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
