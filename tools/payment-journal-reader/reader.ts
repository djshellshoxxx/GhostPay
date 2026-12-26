import { mountJournalInput, type JournalSource } from './journalInput';
import { JOURNAL_ERROR } from './messages';
import { inspectJournalBackup, openJournalBackup } from '../../apps/web/src/lib/attemptJournalPortable';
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
const credential = document.querySelector<HTMLElement>('#journal-credential')!;
const passphrase = document.querySelector<HTMLInputElement>('#passphrase')!;
const openButton = document.querySelector<HTMLButtonElement>('#open-journal')!;
const status = document.querySelector<HTMLElement>('#status')!;
const guidance = document.querySelector<HTMLElement>('#retry-guidance')!;
const evidence = document.querySelector<HTMLElement>('#evidence')!;
let revision = 0;
let opening = false;
let selectedJournal: string | undefined;

function invalidate(): void {
  revision++;
  evidence.replaceChildren();
  status.textContent = '';
  guidance.hidden = true;
}

function refuse(): void {
  evidence.replaceChildren();
  status.textContent = JOURNAL_ERROR;
  guidance.hidden = false;
}

function clear(): void {
  invalidate();
  form.reset();
  selectedJournal = undefined;
  credential.hidden = true;
  openButton.disabled = true;
}

async function selectJournal(file?: JournalSource): Promise<void> {
  clear();
  const current = revision;
  if (!file) return;
  if (file.size === 0 || file.size > MAX_ATTEMPT_JOURNAL_FILE_BYTES) {
    refuse();
    return;
  }
  let text: string;
  try {
    text = await file.text();
  } catch {
    if (current === revision) {
      status.textContent = 'This browser could not read the file. Keep the original and try selecting it again, '
        + 'or paste the complete encrypted text below the file picker.';
    }
    return;
  }
  if (current !== revision) return;
  try {
    // Only the exact ASCII v1 envelope can request a passphrase. Authentication still happens on explicit open.
    if (text.length !== file.size) throw new Error(JOURNAL_ERROR);
    inspectJournalBackup(text, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
    selectedJournal = text;
    credential.hidden = false;
    openButton.disabled = opening;
    status.textContent = 'Encrypted journal selected. Enter its passphrase to check the saved records.';
  } catch {
    if (current === revision) refuse();
  }
}

passphrase.addEventListener('input', invalidate);
document.querySelector('#clear-journal')!.addEventListener('click', clear);
window.addEventListener('pagehide', clear);

async function openSelectedJournal(): Promise<void> {
  if (opening) return;
  invalidate();
  const current = revision;
  const contents = selectedJournal;
  const secret = passphrase.value;
  passphrase.value = '';
  if (contents === undefined || !secret) {
    status.textContent = 'Select a valid encrypted journal and enter its passphrase.';
    return;
  }
  opening = true;
  openButton.disabled = true;
  status.textContent = 'Opening journal…';
  try {
    const plain = await openJournalBackup(contents, secret, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
    if (current !== revision) return;
    const [active, dismissed] = parseAttemptJournalBackup(plain);
    // A stale mirror may reintroduce a dismissed ID before export finishes normalizing storage.
    // Keep both authenticated copies visible even if they carry different evidence.
    const activeIds = new Set(active.map(attempt => attempt.id));
    const sharedIds = dismissed.map(attempt => attempt.id).filter(id => activeIds.has(id));
    const scope = document.createElement('p');
    scope.id = 'export-scope';
    scope.textContent = 'This file shows what this export contained when it was saved. '
      + 'It cannot show payments made after it, or whether any record is absent from it.';
    evidence.replaceChildren(scope, showList('Active attempts', active), showList('Dismissed payments', dismissed));
    if (sharedIds.length > 0) {
      const warning = document.createElement('p');
      warning.id = 'overlap-warning';
      warning.textContent = 'Each of the following attempt IDs has two saved copies, one in each list. '
        + 'Compare both copies and check any conflicting fields against the original wallet and chain records. '
        + 'A repeated ID alone cannot establish how many transactions occurred. ' + sharedIds.join(', ');
      scope.after(warning);
    }
    status.textContent = 'Journal opened. These records describe local wallet activity. Chain outcomes require separate verification.';
  } catch {
    if (current === revision) refuse();
  } finally {
    opening = false;
    openButton.disabled = selectedJournal === undefined;
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  void openSelectedJournal();
});
mountJournalInput(form, fileInput, status, selectJournal);
