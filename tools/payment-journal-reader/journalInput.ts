function canDecrypt(): boolean {
  try {
    const subtle = globalThis.crypto?.subtle;
    return typeof subtle?.importKey === 'function' && typeof subtle.decrypt === 'function';
  } catch {
    return false;
  }
}

export type JournalSource = Pick<File, 'size' | 'text'>;

/** Keep the existing credential, validation and cancellation path for both input methods. */
export function mountJournalInput(
  form: HTMLFormElement,
  fileInput: HTMLInputElement,
  status: HTMLElement,
  select: (source?: JournalSource) => Promise<void>,
): void {
  if (!canDecrypt()) {
    status.textContent = 'WebCrypto decryption is unavailable. Keep all copies and leave browser protections enabled. '
      + 'Open this saved reader offline in another trusted browser that supports WebCrypto.';
    return;
  }
  form.hidden = false;
  fileInput.addEventListener('change', () => { void select(fileInput.files?.[0]); });
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Cannot select a file? Paste an encrypted journal';
  const note = document.createElement('p');
  note.textContent = 'Paste the entire encrypted export in one step, without edits. Never paste a passphrase or private key here. '
    + 'Clipboard history or sync may keep a copy. Clear the clipboard yourself after pasting.';
  const label = document.createElement('label');
  label.textContent = 'Paste encrypted journal text';
  const input = document.createElement('textarea');
  input.rows = 2;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.autocapitalize = 'off';
  // Inspect only the user's paste. Never request clipboard access or let the browser
  // insert, truncate or split a multi-line paste into separate candidate journals.
  input.addEventListener('paste', (event) => {
    event.preventDefault();
    let text: string | undefined;
    try {
      text = event.clipboardData?.getData('text/plain');
    } catch {
      // The browser can deny access even on an explicit paste.
    }
    if (text) {
      // The reader accepts ASCII only. Its size limit and exact parser run before credentials.
      const contents = text;
      void select({ size: contents.length, text: () => Promise.resolve(contents) });
      return;
    }
    void select();
    status.textContent = 'Cannot read the paste. Keep the original and try selecting the file in another trusted offline browser.';
  });
  input.addEventListener('input', () => {
    void select();
    status.textContent = 'Paste the complete encrypted journal in one step.';
  });
  label.append(document.createElement('br'), input);
  details.append(summary, note, label);
  fileInput.after(details);
}
