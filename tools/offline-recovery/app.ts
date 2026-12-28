// Browser UI controller for the standalone GhostPay Offline Recovery Utility.
// Pure offline browser client: no external packages beyond noble/crypto-core, no network calls,
// no persistent browser storage, strict SHA-256 CSP compatible (no unsafe HTML sinks or inline style mutations).
// Untrusted strings are rendered via textContent inside <bdi dir="auto">.
// Private keys remain masked behind explicit per-key Reveal buttons and are wiped on Clear/unload.
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  decryptBackupInventory,
  decryptKeypairFile,
  decryptMasterFile,
  decryptSellerKeystore,
  decryptTagArchive,
  deriveStealthPaymentKey,
  detectRecoveryFormat,
  hashBackupBytes,
  inspectBackupInventory,
  inspectKeypairFile,
  inspectMasterFile,
  inspectSellerKeystore,
  inspectTagArchive,
  LIMITS,
  parseAnnouncementJson,
  parsePublicRecord,
  parseRawPrivateKeyText,
  RecoveryError,
  verifyBackupInventoryDigests,
  wipe,
  type BackupFileDigestInput,
  type BackupInventoryVerificationResult,
  type DecryptedKeypairFile,
  type DecryptedMasterFile,
  type DecryptedSellerKeystore,
  type DecryptedTagArchive,
  type DerivedOwnedPaymentKey,
  type DetectedRecoveryFormat,
  type OpenedBackupInventory,
  type ParsedRawPrivateKey,
  type StealthPublicRecord,
} from './crypto-core.ts';

const MASKED_KEY = '••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••';
const TAG_PAGE_SIZE = 200;
const PAYER_REFUND_WARNING =
  'Never send a payment private key to the original payer for a refund — send funds from a wallet instead. '
  + 'Giving a payment private key to the original payer (who knows the ephemeral secret) or to anyone who holds '
  + 'your private viewing key lets them control funds at that address and can allow them to reconstruct your '
  + 'master spending key and spend your other stealth payments.';

interface UnlockedMasterSession {
  readonly sourceLabel: string;
  readonly metaAddress: string;
  readonly spendingKey: Uint8Array;
  readonly viewingKey: Uint8Array;
  readonly wipe: () => void;
}

type TabId = 'recover' | 'derive' | 'inventory';

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`Missing required element #${id}`);
  return node as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined && className !== '') node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function bdiText(text: string): HTMLElement {
  const node = document.createElement('bdi');
  node.dir = 'auto';
  node.textContent = text;
  return node;
}

function makeKvRow(label: string, value: string, options: { readonly mono?: boolean; readonly untrusted?: boolean } = {}): HTMLElement {
  const row = el('div', 'kv-row');
  row.appendChild(el('span', 'kv-label', label));
  const val = el('span', options.mono === true ? 'kv-value' : 'kv-text');
  if (options.untrusted === true) {
    val.appendChild(bdiText(value));
  } else {
    val.textContent = value;
  }
  row.appendChild(val);
  return row;
}

function makeBanner(tone: 'ok' | 'warn' | 'err', title: string, body: string): HTMLElement {
  const box = el('div', `banner banner-${tone}`);
  box.appendChild(el('p', 'banner-title', title));
  box.appendChild(el('p', '', body));
  return box;
}

function makeSecretBox(
  label: string,
  secretBytes: Uint8Array,
  testAttr: string,
): HTMLElement {
  const box = el('div', 'secret-box');
  const header = el('div', 'secret-header');
  header.appendChild(el('span', 'kv-label', label));

  const btn = el('button', 'btn-small', 'Reveal private key');
  btn.type = 'button';
  btn.setAttribute('data-reveal-key', testAttr);
  btn.setAttribute('aria-label', 'Reveal private key for ' + label);
  btn.setAttribute('aria-pressed', 'false');

  const code = el('code', 'secret-value', MASKED_KEY);
  code.setAttribute('data-secret-display', testAttr);

  btn.addEventListener('click', () => {
    if (btn.getAttribute('aria-pressed') !== 'true') {
      code.textContent = `0x${bytesToHex(secretBytes)}`;
      btn.textContent = 'Hide private key';
      btn.setAttribute('aria-label', 'Hide private key for ' + label);
      btn.setAttribute('aria-pressed', 'true');
    } else {
      code.textContent = MASKED_KEY;
      btn.textContent = 'Reveal private key';
      btn.setAttribute('aria-label', 'Reveal private key for ' + label);
      btn.setAttribute('aria-pressed', 'false');
    }
  });

  header.appendChild(btn);
  box.appendChild(header);
  box.appendChild(code);
  return box;
}

function makePayerRefundWarningBanner(): HTMLElement {
  const box = makeBanner(
    'warn',
    'Security warning — never send a payment private key to the original payer',
    PAYER_REFUND_WARNING,
  );
  box.setAttribute('data-payer-refund-warning', 'true');
  return box;
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof RecoveryError) return `${error.code}: ${error.message}`;
  return 'Could not process the selected file. Check the file and passphrase and try again.';
}

/** Rejects oversized files BEFORE reading into memory (M1). */
async function readFileBytes(file: File, maxBytes: number): Promise<Uint8Array> {
  if (file.size > maxBytes) throw new RecoveryError('tooLarge');
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.byteLength > maxBytes) {
    wipe(bytes);
    throw new RecoveryError('tooLarge');
  }
  return bytes;
}

function init(): void {
  const statusEl = byId<HTMLDivElement>('status');
  const wipeBtn = byId<HTMLButtonElement>('wipe-btn');

  const tabButtons: Record<TabId, HTMLButtonElement> = {
    recover: byId<HTMLButtonElement>('tab-recover'),
    derive: byId<HTMLButtonElement>('tab-derive'),
    inventory: byId<HTMLButtonElement>('tab-inventory'),
  };
  const tabPanels: Record<TabId, HTMLElement> = {
    recover: byId<HTMLElement>('panel-recover'),
    derive: byId<HTMLElement>('panel-derive'),
    inventory: byId<HTMLElement>('panel-inventory'),
  };

  // Step 1 controls
  const recoveryFileInput = byId<HTMLInputElement>('recovery-file');
  const detectedBox = byId<HTMLDivElement>('detected-box');
  const detectedDetails = byId<HTMLDivElement>('detected-details');
  const recoveryPassGroup = byId<HTMLDivElement>('recovery-passphrase-group');
  const recoveryPassInput = byId<HTMLInputElement>('recovery-passphrase');
  const recoveryShowPass = byId<HTMLInputElement>('recovery-show-pass');
  const recoveryOptions = byId<HTMLDetailsElement>('recovery-options');
  const expectedChainField = byId<HTMLDivElement>('expected-chain-field');
  const expectedMetaField = byId<HTMLDivElement>('expected-meta-field');
  const expectedChainInput = byId<HTMLInputElement>('expected-chain');
  const expectedMetaInput = byId<HTMLInputElement>('expected-meta');
  const recoverySubmitBtn = byId<HTMLButtonElement>('recovery-submit');
  const recoveryOutput = byId<HTMLDivElement>('recovery-output');

  // Step 2 controls
  const deriveMasterStatus = byId<HTMLDivElement>('derive-master-status');
  const deriveFileInput = byId<HTMLInputElement>('derive-file');
  const deriveJsonInput = byId<HTMLTextAreaElement>('derive-json');
  const deriveSubmitBtn = byId<HTMLButtonElement>('derive-submit');
  const deriveOutput = byId<HTMLDivElement>('derive-output');

  // Step 3 controls
  const inventoryFileInput = byId<HTMLInputElement>('inventory-file');
  const inventoryPassGroup = byId<HTMLDivElement>('inventory-pass-group');
  const inventoryPassInput = byId<HTMLInputElement>('inventory-passphrase');
  const inventoryShowPass = byId<HTMLInputElement>('inventory-show-pass');
  const inventoryUnlockBtn = byId<HTMLButtonElement>('inventory-unlock');
  const inventorySummary = byId<HTMLDivElement>('inventory-summary');
  const inventoryVerifySection = byId<HTMLDivElement>('inventory-verify-section');
  const inventoryBackupFilesInput = byId<HTMLInputElement>('inventory-backup-files');
  const inventoryAddFilesInput = byId<HTMLInputElement>('inventory-add-files');
  const inventoryFileCount = byId<HTMLParagraphElement>('inventory-file-count');
  const inventoryClearFiles = byId<HTMLButtonElement>('inventory-clear-files');
  const inventoryStrictExtra = byId<HTMLInputElement>('inventory-strict-extra');
  const inventoryVerifyBtn = byId<HTMLButtonElement>('inventory-verify-btn');
  const inventoryOutput = byId<HTMLDivElement>('inventory-output');

  // Monotonic cancellation counters preventing stale async results or post-wipe secret resurrection (H1).
  let wipeEpoch = 0;
  let step1OpId = 0;
  let deriveOpId = 0;
  let inventoryOpId = 0;
  let backupFilesOpId = 0;

  // In-memory state (zero persistent storage; wiped on Clear & wipe / pagehide).
  let selectedRecoveryBytes: Uint8Array | null = null;
  let selectedDetected: DetectedRecoveryFormat | null = null;
  let unlockedMaster: UnlockedMasterSession | null = null;
  const step1Wipers: Array<() => void> = [];
  const deriveWipers: Array<() => void> = [];

  let selectedInventoryBytes: Uint8Array | null = null;
  let openedInventory: OpenedBackupInventory | null = null;
  let selectedBackupDigests: BackupFileDigestInput[] = [];

  // A single scrypt operation can use 256 MiB. Editing a field or clearing
  // the screen can invalidate its output but cannot stop the library mid-KDF.
  let unlocking = false;
  function updateUnlockButtons(): void {
    recoverySubmitBtn.disabled = unlocking || selectedRecoveryBytes === null;
    inventoryUnlockBtn.disabled = unlocking || selectedInventoryBytes === null;
  }

  function setStatus(tone: 'neutral' | 'ok' | 'warn' | 'err', message: string): void {
    statusEl.className = tone === 'neutral' ? 'status-bar' : `status-bar status-${tone}`;
    statusEl.textContent = message;
  }

  function maskSecrets(): void {
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-reveal-key][aria-pressed="true"]')) {
      button.click();
    }
    recoveryPassInput.type = 'password';
    recoveryShowPass.checked = false;
    inventoryPassInput.type = 'password';
    inventoryShowPass.checked = false;
  }

  function switchTab(target: TabId): void {
    maskSecrets();
    (Object.keys(tabButtons) as TabId[]).forEach((id) => {
      const active = id === target;
      tabButtons[id].setAttribute('aria-selected', active ? 'true' : 'false');
      tabButtons[id].tabIndex = active ? 0 : -1;
      tabPanels[id].hidden = !active;
    });
  }

  function wipeList(wipers: Array<() => void>): void {
    for (const fn of wipers) fn();
    wipers.length = 0;
  }

  function clearRecoveryPassphrase(): void {
    recoveryPassInput.value = '';
    recoveryPassInput.type = 'password';
    recoveryShowPass.checked = false;
  }

  function clearInventoryPassphrase(): void {
    inventoryPassGroup.hidden = selectedInventoryBytes === null;
    inventoryPassInput.value = '';
    inventoryPassInput.type = 'password';
    inventoryShowPass.checked = false;
  }

  function configureOptionalChecks(format: DetectedRecoveryFormat['format'] | null): void {
    const showChain = format === 'keypair' || format === 'public' || format === 'rawPrivateKey';
    const showMeta = format === 'sellerKeystore' || format === 'master';
    expectedChainField.hidden = !showChain;
    expectedMetaField.hidden = !showMeta;
    if (!showChain) expectedChainInput.value = '';
    if (!showMeta) expectedMetaInput.value = '';
    recoveryOptions.hidden = !showChain && !showMeta;
    if (recoveryOptions.hidden) recoveryOptions.open = false;
  }

  function updateDeriveState(): void {
    deriveMasterStatus.replaceChildren();
    if (unlockedMaster === null) {
      deriveMasterStatus.className = 'banner banner-warn';
      deriveMasterStatus.appendChild(el('p', 'banner-title', 'No master keys unlocked yet'));
      deriveMasterStatus.appendChild(
        el('p', '', 'Unlock a Seller Keystore or Master Stealth Backup in Step 1 first to derive one-time payment keys.'),
      );
      deriveSubmitBtn.disabled = true;
    } else {
      deriveMasterStatus.className = 'banner banner-ok';
      deriveMasterStatus.appendChild(el('p', 'banner-title', `Master keys ready (${unlockedMaster.sourceLabel})`));
      const metaP = el('p', 'kv-value', `Meta-address: ${unlockedMaster.metaAddress}`);
      deriveMasterStatus.appendChild(metaP);
      deriveSubmitBtn.disabled = deriveJsonInput.value.trim() === '';
    }
  }

  function clearDerivedKey(): void {
    wipeList(deriveWipers);
    deriveOutput.replaceChildren();
  }

  function setUnlockedMaster(next: UnlockedMasterSession | null): void {
    if (unlockedMaster !== null) unlockedMaster.wipe();
    unlockedMaster = next;
    clearDerivedKey();
    updateDeriveState();
  }

  function renderInventorySummary(inv: OpenedBackupInventory): void {
    inventorySummary.replaceChildren();
    const card = el('div', 'card');
    card.appendChild(el('h3', '', 'Unlocked Backup Inventory'));
    const profileLabel =
      inv.header.sessionProfile === 'tor-ephemeral'
        ? 'tor-ephemeral (key backup required before closing browser)'
        : 'standard';
    const kv = el('div', 'kv-list');
    kv.appendChild(makeKvRow('Session Profile', profileLabel));
    kv.appendChild(makeKvRow('Created At', inv.header.createdAt, { mono: true }));
    kv.appendChild(makeKvRow('Expected Files', String(inv.header.count)));
    if (inv.notes !== undefined) {
      kv.appendChild(makeKvRow('Notes', inv.notes, { untrusted: true }));
    }
    card.appendChild(kv);

    const list = el('ul', 'checklist');
    for (const entry of inv.entries) {
      const li = el('li', 'checklist-item');
      const head = el('div', 'checklist-head');
      const nameSpan = el('strong', 'kv-value');
      nameSpan.appendChild(bdiText(entry.filename));
      head.appendChild(nameSpan);
      head.appendChild(
        el(
          'span',
          entry.required ? 'badge badge-warn' : 'badge',
          `${entry.kind} • ${entry.required ? 'Required' : 'Optional'}`,
        ),
      );
      li.appendChild(head);
      li.appendChild(el('div', 'kv-value', `Expected SHA-256: ${entry.sha256} (${String(entry.byteLength)} bytes)`));
      list.appendChild(li);
    }
    card.appendChild(list);
    inventorySummary.appendChild(card);
    inventoryVerifySection.hidden = false;
    inventoryVerifyBtn.disabled = selectedBackupDigests.length === 0;
  }

  function renderInventoryVerification(res: BackupInventoryVerificationResult): void {
    inventoryOutput.replaceChildren();
    if (res.ok) {
      inventoryOutput.appendChild(
        makeBanner(
          'ok',
          'Required checksums matched',
          'Only file sizes and SHA-256 hashes were checked against this inventory. '
            + 'Before closing a temporary session, restore the key backup from disk and check the expected seller identity. '
            + 'Keep records of any unresolved payments or sweeps.',
        ),
      );
    } else {
      inventoryOutput.appendChild(
        makeBanner(
          'err',
          'FAIL — Backup set incomplete or modified',
          res.reasons.join(' ') || 'One or more backup verification checks failed.',
        ),
      );
    }

    const card = el('div', 'card');
    card.appendChild(el('h3', '', 'Per-File Verification Checklist'));
    const summaryKv = el('div', 'kv-list');
    summaryKv.appendChild(
      makeKvRow(
        'Tor / Ephemeral Key Backup Check',
        res.keyBackupRequired
          ? (res.hasVerifiedKeyBackup ? 'Key file checksum matched' : 'Key file missing or mismatched')
          : (res.hasVerifiedKeyBackup ? 'Key file checksum matched' : 'Not required for standard profile'),
      ),
    );
    card.appendChild(summaryKv);

    const list = el('ul', 'checklist');
    for (const item of res.results) {
      const li = el('li', 'checklist-item');
      li.setAttribute('data-inventory-entry', item.id);
      li.setAttribute('data-inventory-status', item.status);
      const head = el('div', 'checklist-head');
      const nameSpan = el('strong', 'kv-value');
      nameSpan.appendChild(bdiText(item.filename));
      head.appendChild(nameSpan);

      let badgeClass = 'badge badge-err';
      let statusLabel = item.status.toUpperCase();
      if (item.status === 'verified') {
        badgeClass = 'badge badge-ok';
        statusLabel = 'CHECKSUM MATCH';
      } else if (item.status === 'missing' && !item.required) {
        badgeClass = 'badge badge-warn';
        statusLabel = 'OPTIONAL MISSING';
      }
      head.appendChild(el('span', badgeClass, statusLabel));
      li.appendChild(head);

      const kv = el('div', 'kv-list');
      kv.appendChild(makeKvRow('Kind', item.kind));
      kv.appendChild(
        makeKvRow(
          'Size (bytes)',
          item.actualByteLength === undefined
            ? `Expected ${String(item.expectedByteLength)} (file not provided)`
            : `Expected ${String(item.expectedByteLength)} • Actual ${String(item.actualByteLength)}`,
        ),
      );
      kv.appendChild(makeKvRow('Expected SHA-256', item.expectedSha256, { mono: true }));
      if (item.actualSha256 !== undefined) {
        kv.appendChild(makeKvRow('Actual SHA-256', item.actualSha256, { mono: true }));
      }
      li.appendChild(kv);
      list.appendChild(li);
    }
    card.appendChild(list);

    if (res.duplicateInputs.length > 0) {
      const dupErr = el('div', 'banner banner-err');
      dupErr.setAttribute('data-duplicate-inputs-banner', 'true');
      dupErr.appendChild(el('p', 'banner-title', 'Duplicate input filenames detected (verification refused)'));
      const ul = el('ul');
      for (const name of res.duplicateInputs) {
        const li = el('li');
        li.appendChild(bdiText(name));
        ul.appendChild(li);
      }
      dupErr.appendChild(ul);
      card.appendChild(dupErr);
    }

    if (res.extraFiles.length > 0) {
      const extraWarn = el('div', 'banner banner-warn');
      extraWarn.appendChild(el('p', 'banner-title', 'Unlisted extra files selected'));
      const ul = el('ul');
      for (const name of res.extraFiles) {
        const li = el('li');
        li.appendChild(bdiText(name));
        ul.appendChild(li);
      }
      extraWarn.appendChild(ul);
      card.appendChild(extraWarn);
    }
    inventoryOutput.appendChild(card);
  }

  function renderSellerKeystoreResult(res: DecryptedSellerKeystore): void {
    recoveryOutput.replaceChildren();
    recoveryOutput.appendChild(
      makeBanner(
        'ok',
        'Verified Seller Keystore (v1)',
        'All three seller keys decrypted, are valid and distinct, and match the meta-address and invoice signer. '
          + 'The invoice-signing key was verified and immediately wiped from memory (never shown here).',
      ),
    );
    const card = el('div', 'card');
    card.appendChild(el('h3', '', 'Seller Identity & Keys'));
    const kv = el('div', 'kv-list');
    kv.appendChild(makeKvRow('Meta-Address', res.header.metaAddress, { mono: true }));
    kv.appendChild(makeKvRow('Spending Public Key', res.header.spendingPublicKey, { mono: true }));
    kv.appendChild(makeKvRow('Viewing Public Key', res.header.viewingPublicKey, { mono: true }));
    kv.appendChild(makeKvRow('Invoice Signer Public Key', res.header.signer, { mono: true }));
    kv.appendChild(
      makeKvRow(
        'Invoice-Signing Private Key',
        'Verified and wiped immediately (never exposed). Import this keystore into GhostPay to sign invoices.',
      ),
    );
    card.appendChild(kv);
    card.appendChild(makeSecretBox('Master Spending Private Key', res.spendingKey, 'spending-key'));
    card.appendChild(makeSecretBox('Master Viewing Private Key', res.viewingKey, 'viewing-key'));

    const actions = el('div', 'btn-row');
    const goDerive = el('button', 'btn-primary', 'Derive a one-time payment key with these keys');
    goDerive.type = 'button';
    goDerive.addEventListener('click', () => switchTab('derive'));
    actions.appendChild(goDerive);
    card.appendChild(actions);
    recoveryOutput.appendChild(card);
  }

  function renderMasterBackupResult(res: DecryptedMasterFile): void {
    recoveryOutput.replaceChildren();
    recoveryOutput.appendChild(
      makeBanner(
        'ok',
        'Verified Master Stealth Backup (v1)',
        'Both master keys decrypted, are in range, and match the authenticated header public keys. '
          + 'Use Step 2 to derive one-time payment private keys offline from announcements.',
      ),
    );
    const card = el('div', 'card');
    card.appendChild(el('h3', '', 'Master Stealth Keys'));
    const kv = el('div', 'kv-list');
    kv.appendChild(makeKvRow('Meta-Address', res.header.metaAddress, { mono: true }));
    kv.appendChild(makeKvRow('Spending Public Key', res.header.spendingPublicKey, { mono: true }));
    kv.appendChild(makeKvRow('Viewing Public Key', res.header.viewingPublicKey, { mono: true }));
    kv.appendChild(makeKvRow('Derivation', res.header.derivation, { mono: true }));
    kv.appendChild(makeKvRow('Exported At', res.header.exportedAt, { mono: true }));
    card.appendChild(kv);
    card.appendChild(makeSecretBox('Master Spending Private Key', res.spendingKey, 'spending-key'));
    card.appendChild(makeSecretBox('Master Viewing Private Key', res.viewingKey, 'viewing-key'));

    const actions = el('div', 'btn-row');
    const goDerive = el('button', 'btn-primary', 'Derive a one-time payment key with these keys');
    goDerive.type = 'button';
    goDerive.addEventListener('click', () => switchTab('derive'));
    actions.appendChild(goDerive);
    card.appendChild(actions);
    recoveryOutput.appendChild(card);
  }

  function renderKeypairResult(res: DecryptedKeypairFile): void {
    recoveryOutput.replaceChildren();
    recoveryOutput.appendChild(
      makeBanner(
        'ok',
        `Verified ${String(res.header.count)} One-Time Payment Key(s)`,
        'Every payment key decrypted, is valid, and controls its recorded stealth address. '
          + 'A key/address match proves ownership only, not payment confirmation or finality.',
      ),
    );
    recoveryOutput.appendChild(makePayerRefundWarningBanner());

    const summaryCard = el('div', 'card');
    summaryCard.appendChild(el('h3', '', 'Archive Summary'));
    const summaryKv = el('div', 'kv-list');
    summaryKv.appendChild(makeKvRow('Scope', res.header.scope));
    summaryKv.appendChild(makeKvRow('Chain ID', String(res.header.chainId), { mono: true }));
    summaryKv.appendChild(makeKvRow('Payment Count', String(res.header.count)));
    summaryCard.appendChild(summaryKv);
    recoveryOutput.appendChild(summaryCard);

    const frag = document.createDocumentFragment();
    res.payments.forEach((payment, idx) => {
      const card = el('div', 'card');
      card.appendChild(el('h3', '', `Payment #${String(idx + 1)}`));
      const kv = el('div', 'kv-list');
      kv.appendChild(makeKvRow('Stealth Address', payment.record.stealthAddress, { mono: true }));
      kv.appendChild(makeKvRow('One-Time Public Key', payment.record.publicKey.value, { mono: true }));
      kv.appendChild(makeKvRow('Ephemeral Public Key', payment.record.ephemeralPublicKey, { mono: true }));
      kv.appendChild(makeKvRow('View Tag', payment.record.viewTag, { mono: true }));
      kv.appendChild(
        makeKvRow(
          'Announcement Locator',
          `Block ${payment.record.announcement.blockNumber} • Log ${String(payment.record.announcement.logIndex)} • ${payment.record.announcement.blockHash}`,
          { mono: true },
        ),
      );
      if (payment.record.announcement.transactionHash !== undefined) {
        kv.appendChild(makeKvRow('Transaction Hash', payment.record.announcement.transactionHash, { mono: true }));
      }
      card.appendChild(kv);
      card.appendChild(
        makeSecretBox(`One-Time Private Key #${String(idx + 1)}`, payment.privateKey, `payment-key-${String(idx)}`),
      );
      frag.appendChild(card);
    });
    recoveryOutput.appendChild(frag);
  }

  function renderPublicRecordResult(record: StealthPublicRecord): void {
    recoveryOutput.replaceChildren();
    recoveryOutput.appendChild(
      makeBanner(
        'warn',
        'Public Stealth Payment Record (No Secrets)',
        'Public key matches the stealth address. Public records carry no MAC or secret key; trust depends on source.',
      ),
    );
    const card = el('div', 'card');
    card.appendChild(el('h3', '', 'Payment Record Details'));
    const kv = el('div', 'kv-list');
    kv.appendChild(makeKvRow('Chain ID', String(record.chainId), { mono: true }));
    kv.appendChild(makeKvRow('Stealth Address', record.stealthAddress, { mono: true }));
    kv.appendChild(makeKvRow('One-Time Public Key', record.publicKey.value, { mono: true }));
    kv.appendChild(makeKvRow('Ephemeral Public Key', record.ephemeralPublicKey, { mono: true }));
    kv.appendChild(makeKvRow('View Tag', record.viewTag, { mono: true }));
    kv.appendChild(makeKvRow('Block Number', record.announcement.blockNumber, { mono: true }));
    kv.appendChild(makeKvRow('Log Index', String(record.announcement.logIndex), { mono: true }));
    kv.appendChild(makeKvRow('Block Hash', record.announcement.blockHash, { mono: true }));
    if (record.announcement.transactionHash !== undefined) {
      kv.appendChild(makeKvRow('Transaction Hash', record.announcement.transactionHash, { mono: true }));
    }
    kv.appendChild(makeKvRow('Exported At', record.exportedAt, { mono: true }));
    card.appendChild(kv);

    if (unlockedMaster !== null) {
      const actions = el('div', 'btn-row');
      const useBtn = el('button', 'btn-primary', 'Use in Step 2 to derive private key');
      useBtn.type = 'button';
      useBtn.addEventListener('click', () => {
        deriveJsonInput.value = JSON.stringify(record, null, 2);
        updateDeriveState();
        switchTab('derive');
      });
      actions.appendChild(useBtn);
      card.appendChild(actions);
    }
    recoveryOutput.appendChild(card);
  }

  function renderRawPrivateKeyResult(res: ParsedRawPrivateKey): void {
    recoveryOutput.replaceChildren();
    recoveryOutput.appendChild(
      makeBanner(
        'warn',
        'Plaintext One-Time Private Key File',
        'Verified that the key controls the recorded address. Delete this unencrypted text file after importing it into a wallet.',
      ),
    );
    recoveryOutput.appendChild(makePayerRefundWarningBanner());
    const card = el('div', 'card');
    card.appendChild(el('h3', '', 'One-Time Payment Key'));
    const kv = el('div', 'kv-list');
    kv.appendChild(makeKvRow('Chain ID', String(res.chainId), { mono: true }));
    kv.appendChild(makeKvRow('Stealth Address', res.stealthAddress, { mono: true }));
    card.appendChild(kv);
    card.appendChild(makeSecretBox('One-Time Private Key', res.privateKey, 'raw-payment-key'));
    recoveryOutput.appendChild(card);
  }

  function renderTagArchiveResult(res: DecryptedTagArchive): void {
    recoveryOutput.replaceChildren();
    recoveryOutput.appendChild(
      makeBanner(
        'ok',
        `Verified Tag Archive (.gpa) — ${String(res.records.length)} Tag(s)`,
        'Archive decrypted and authenticated with AES-256-GCM. All labels and notes below are rendered as plain text.',
      ),
    );
    const summaryCard = el('div', 'card');
    summaryCard.appendChild(el('h3', '', 'Archive Metadata'));
    const kv = el('div', 'kv-list');
    kv.appendChild(makeKvRow('Created At (ms)', String(res.createdAt), { mono: true }));
    kv.appendChild(makeKvRow('Key Version', String(res.keyVersion)));
    kv.appendChild(makeKvRow('Tag Records', String(res.records.length)));
    kv.appendChild(
      makeKvRow(
        'Encrypted History Chain IDs',
        res.historyChainIds.length === 0 ? 'None' : res.historyChainIds.join(', '),
        { mono: true },
      ),
    );
    summaryCard.appendChild(kv);
    recoveryOutput.appendChild(summaryCard);

    if (res.records.length === 0) {
      recoveryOutput.appendChild(makeBanner('warn', 'Empty tag list', 'This archive contains 0 client tag records.'));
      return;
    }

    // M1: Paginate large archives (up to 100k records) using DocumentFragment to prevent DOM freeze/DoS.
    const recordsContainer = el('div');
    const pagerRow = el('div', 'btn-row');
    const countLabel = el('p', 'field-help');
    let renderedCount = 0;

    const appendNextPage = (): void => {
      const end = Math.min(renderedCount + TAG_PAGE_SIZE, res.records.length);
      const frag = document.createDocumentFragment();
      for (let idx = renderedCount; idx < end; idx++) {
        const entry = res.records[idx]!;
        const card = el('div', 'card');
        card.setAttribute('data-tag-record', String(idx));
        const heading = el('h3');
        heading.appendChild(document.createTextNode(`Tag #${String(idx + 1)}: `));
        heading.appendChild(bdiText(entry.payload.clientLabel));
        card.appendChild(heading);

        const entryKv = el('div', 'kv-list');
        entryKv.appendChild(makeKvRow('Client Label', entry.payload.clientLabel, { untrusted: true }));
        entryKv.appendChild(makeKvRow('Chain ID', String(entry.chainId), { mono: true }));
        entryKv.appendChild(makeKvRow('Stealth Address', entry.payload.stealthAddress, { mono: true }));
        entryKv.appendChild(makeKvRow('Announcement ID', entry.payload.announcementId, { mono: true }));
        if (entry.payload.invoiceLabel !== undefined) {
          entryKv.appendChild(makeKvRow('Invoice Label', entry.payload.invoiceLabel, { untrusted: true }));
        }
        if (entry.payload.notes !== undefined) {
          entryKv.appendChild(makeKvRow('Notes', entry.payload.notes, { untrusted: true }));
        }
        card.appendChild(entryKv);
        frag.appendChild(card);
      }
      recordsContainer.appendChild(frag);
      renderedCount = end;

      countLabel.textContent = `Showing ${String(renderedCount)} of ${String(res.records.length)} tag record(s).`;
      pagerRow.replaceChildren();
      if (renderedCount < res.records.length) {
        const remaining = res.records.length - renderedCount;
        const nextBatch = Math.min(TAG_PAGE_SIZE, remaining);
        const moreBtn = el('button', 'btn-primary', `Show more tags (next ${String(nextBatch)})`);
        moreBtn.type = 'button';
        moreBtn.setAttribute('data-tag-load-more', 'true');
        moreBtn.addEventListener('click', appendNextPage);
        pagerRow.appendChild(moreBtn);
      }
    };

    recoveryOutput.appendChild(recordsContainer);
    recoveryOutput.appendChild(countLabel);
    recoveryOutput.appendChild(pagerRow);
    appendNextPage();
  }

  function renderDerivedPaymentResult(res: DerivedOwnedPaymentKey): void {
    deriveOutput.replaceChildren();
    deriveOutput.appendChild(
      makeBanner(
        'ok',
        'Payment Key Derived & Verified Offline',
        'Derived one-time private key controls the announced stealth address. '
          + 'A key/address match proves ownership only; it does not prove on-chain balance or finality.',
      ),
    );
    deriveOutput.appendChild(makePayerRefundWarningBanner());

    const card = el('div', 'card');
    card.appendChild(el('h3', '', 'Derived One-Time Payment Key'));
    const kv = el('div', 'kv-list');
    kv.appendChild(makeKvRow('Stealth Address', res.stealthAddress, { mono: true }));
    kv.appendChild(makeKvRow('One-Time Public Key', res.publicKey, { mono: true }));
    kv.appendChild(makeKvRow('Ephemeral Public Key', res.ephemeralPublicKey, { mono: true }));
    kv.appendChild(makeKvRow('Derived View Tag', res.derivedViewTag, { mono: true }));
    if (res.announcedViewTag !== undefined) {
      kv.appendChild(
        makeKvRow(
          'Announced View Tag',
          res.viewTagMatches === true
            ? `${res.announcedViewTag} (matches derived tag)`
            : `${res.announcedViewTag} (deep-scan mismatch — ownership still proven by stealth address match)`,
        ),
      );
    }
    card.appendChild(kv);
    card.appendChild(makeSecretBox('Derived One-Time Private Key', res.privateKey, 'derived-payment-key'));
    deriveOutput.appendChild(card);
  }

  function parseOptionalChainId(raw: string): number | undefined {
    const trimmed = raw.trim();
    if (trimmed === '') return undefined;
    if (!/^[1-9][0-9]{0,15}$/.test(trimmed)) throw new RecoveryError('invalidFile');
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n)) throw new RecoveryError('invalidFile');
    return n;
  }

  function clearSelectedBackups(): void {
    backupFilesOpId++;
    selectedBackupDigests = [];
    inventoryBackupFilesInput.value = '';
    inventoryAddFilesInput.value = '';
    inventoryAddFilesInput.disabled = true;
    inventoryFileCount.textContent = '';
    inventoryVerifyBtn.disabled = true;
    inventoryOutput.replaceChildren();
  }

  function clearAndWipeAll(showStatusMessage = true): void {
    // H1: Advance epoch and every op counter BEFORE wiping so any in-flight async operation discards its result.
    wipeEpoch++;
    step1OpId++;
    deriveOpId++;
    inventoryOpId++;
    clearSelectedBackups();

    wipeList(step1Wipers);
    wipeList(deriveWipers);
    if (unlockedMaster !== null) {
      unlockedMaster.wipe();
      unlockedMaster = null;
    }
    if (selectedRecoveryBytes !== null) {
      wipe(selectedRecoveryBytes);
      selectedRecoveryBytes = null;
    }
    selectedDetected = null;

    if (selectedInventoryBytes !== null) {
      wipe(selectedInventoryBytes);
      selectedInventoryBytes = null;
    }
    openedInventory = null;

    recoveryFileInput.value = '';
    clearRecoveryPassphrase();
    configureOptionalChecks(null);
    detectedBox.hidden = true;
    detectedDetails.replaceChildren();
    recoveryPassGroup.hidden = true;
    recoverySubmitBtn.disabled = true;
    recoveryOutput.replaceChildren();

    deriveFileInput.value = '';
    deriveJsonInput.value = '';
    deriveOutput.replaceChildren();
    updateDeriveState();

    inventoryFileInput.value = '';
    clearInventoryPassphrase();
    inventoryUnlockBtn.disabled = true;
    inventorySummary.replaceChildren();
    inventoryVerifySection.hidden = true;
    inventoryStrictExtra.checked = false;

    if (showStatusMessage) {
      setStatus('ok', 'Cleared and wiped all held key buffers and screen contents.');
    }
  }

  // --- Event wiring -------------------------------------------------------------------------------------------------

  const tabs = Object.keys(tabButtons) as TabId[];
  tabs.forEach((id, index) => {
    tabButtons[id].addEventListener('click', () => switchTab(id));
    tabButtons[id].addEventListener('keydown', (event) => {
      let next: TabId | undefined;
      if (event.key === 'ArrowRight') next = tabs[(index + 1) % tabs.length];
      if (event.key === 'ArrowLeft') next = tabs[(index + tabs.length - 1) % tabs.length];
      if (event.key === 'Home') next = tabs[0];
      if (event.key === 'End') next = tabs[tabs.length - 1];
      if (next !== undefined) {
        event.preventDefault();
        switchTab(next);
        tabButtons[next].focus();
      }
    });
  });
  switchTab('recover');

  wipeBtn.addEventListener('click', () => clearAndWipeAll(true));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) maskSecrets();
  });
  globalThis.addEventListener('pagehide', () => clearAndWipeAll(false));
  globalThis.addEventListener('beforeunload', () => clearAndWipeAll(false));

  recoveryShowPass.addEventListener('change', () => {
    recoveryPassInput.type = recoveryShowPass.checked ? 'text' : 'password';
  });

  inventoryShowPass.addEventListener('change', () => {
    inventoryPassInput.type = inventoryShowPass.checked ? 'text' : 'password';
  });

  recoveryFileInput.addEventListener('change', () => {
    void (async () => {
      const epoch = wipeEpoch;
      const op = ++step1OpId;

      if (selectedRecoveryBytes !== null) {
        wipe(selectedRecoveryBytes);
        selectedRecoveryBytes = null;
      }
      wipeList(step1Wipers);
      setUnlockedMaster(null);
      clearRecoveryPassphrase();
      configureOptionalChecks(null);
      recoveryOutput.replaceChildren();
      detectedDetails.replaceChildren();
      detectedBox.hidden = true;
      recoveryPassGroup.hidden = true;
      recoverySubmitBtn.disabled = true;
      selectedDetected = null;

      const file = recoveryFileInput.files?.[0];
      if (file === undefined) {
        setStatus('neutral', 'Ready. Choose a GhostPay backup file below to begin.');
        return;
      }

      const fileName = file.name;
      let bytes: Uint8Array;
      try {
        bytes = await readFileBytes(file, LIMITS.tagArchiveBytes);
      } catch (err) {
        if (epoch !== wipeEpoch || op !== step1OpId) return;
        setStatus('err', safeErrorMessage(err));
        return;
      }
      if (epoch !== wipeEpoch || op !== step1OpId) {
        wipe(bytes);
        return;
      }

      const detected = detectRecoveryFormat(bytes);

      detectedBox.hidden = false;
      detectedDetails.appendChild(makeKvRow('Filename', fileName, { untrusted: true }));
      detectedDetails.appendChild(makeKvRow('Detected Format', detected.label));
      detectedDetails.appendChild(makeKvRow('File Size', `${String(bytes.byteLength)} bytes`));

      if (!detected.supported) {
        // L3: Immediately wipe and drop rejected file buffers.
        wipe(bytes);
        setStatus(
          'err',
          detected.format === 'unsupported'
            ? 'unsupportedVersion: this format version is not supported by this reader'
            : detected.format === 'paymentJournal'
              ? 'wrongTool: this is an encrypted payment attempts journal, not a recovery backup. '
                + 'Open it with the offline payment journal reader. A missing record cannot show that a payment failed.'
              : detected.format === 'tooLarge'
                ? 'tooLarge: file exceeds the 1 MiB limit for non-archive backup files'
                : 'invalidFile: unrecognized or invalid GhostPay backup file',
        );
        return;
      }

      // Header-only pre-check (zero KDF work!)
      try {
        if (detected.format === 'sellerKeystore') {
          const { header } = inspectSellerKeystore(bytes);
          detectedDetails.appendChild(makeKvRow('Meta-Address (unauthenticated until unlocked)', header.metaAddress, { mono: true }));
          detectedDetails.appendChild(makeKvRow('scrypt Cost', `N=${String(header.kdf.N)}, r=${String(header.kdf.r)}, p=${String(header.kdf.p)}`));
        } else if (detected.format === 'master') {
          const { header } = inspectMasterFile(bytes);
          detectedDetails.appendChild(makeKvRow('Meta-Address (unauthenticated until unlocked)', header.metaAddress, { mono: true }));
          detectedDetails.appendChild(makeKvRow('scrypt Cost', `N=${String(header.kdf.N)}, r=${String(header.kdf.r)}, p=${String(header.kdf.p)}`));
        } else if (detected.format === 'keypair') {
          const { header } = inspectKeypairFile(bytes);
          detectedDetails.appendChild(makeKvRow('Chain ID', String(header.chainId), { mono: true }));
          detectedDetails.appendChild(makeKvRow('Payments Listed', `${String(header.count)} (${header.scope})`));
          detectedDetails.appendChild(makeKvRow('scrypt Cost', `N=${String(header.kdf.N)}, r=${String(header.kdf.r)}, p=${String(header.kdf.p)}`));
        } else if (detected.format === 'tagArchive') {
          const header = inspectTagArchive(bytes);
          detectedDetails.appendChild(makeKvRow('scrypt Cost', `N=${String(header.kdf.N)}, r=${String(header.kdf.r)}, p=${String(header.kdf.p)}`));
        } else if (detected.format === 'backupInventory') {
          // Use a single selection and unlock path so two async decryptions cannot
          // publish a result for a different inventory than the visible file.
          wipe(bytes);
          const selection = new DataTransfer();
          selection.items.add(file);
          inventoryFileInput.files = selection.files;
          recoveryFileInput.value = '';
          detectedDetails.replaceChildren();
          detectedBox.hidden = true;
          switchTab('inventory');
          inventoryFileInput.dispatchEvent(new Event('change'));
          inventoryFileInput.focus();
          return;
        }
      } catch (err) {
        // L3: Immediately wipe and drop buffers whose header inspection failed.
        wipe(bytes);
        setStatus('err', safeErrorMessage(err));
        return;
      }

      selectedRecoveryBytes = bytes;
      selectedDetected = detected;
      recoveryPassGroup.hidden = !detected.encrypted;
      configureOptionalChecks(detected.format);
      recoverySubmitBtn.textContent = detected.encrypted ? 'Unlock & Verify' : 'Inspect & Verify';
      updateUnlockButtons();
      setStatus(
        'neutral',
        detected.encrypted
          ? `Detected ${detected.label}. Enter your passphrase and click Unlock & Verify.`
          : `Detected ${detected.label}. Click Inspect & Verify.`,
      );
    })();
  });

  // A verification result describes exactly one set of inputs. An edited pin
  // or passphrase invalidates a displayed or still-pending result.
  for (const field of [expectedChainInput, expectedMetaInput, recoveryPassInput]) {
    field.addEventListener('input', () => {
      if (selectedRecoveryBytes === null) return;
      step1OpId++;
      wipeList(step1Wipers);
      setUnlockedMaster(null);
      recoveryOutput.replaceChildren();
      updateUnlockButtons();
      setStatus('neutral', 'Verify this backup with the current settings.');
    });
  }

  recoverySubmitBtn.addEventListener('click', () => {
    void (async () => {
      if (unlocking || selectedRecoveryBytes === null || selectedDetected === null || !selectedDetected.supported) return;
      const epoch = wipeEpoch;
      const op = ++step1OpId;
      const detected = selectedDetected;
      const bytesSnapshot = new Uint8Array(selectedRecoveryBytes);

      wipeList(step1Wipers);
      setUnlockedMaster(null);
      recoveryOutput.replaceChildren();
      unlocking = true;
      updateUnlockButtons();
      setStatus('neutral', detected.encrypted ? 'Deriving key and verifying file offline…' : 'Verifying file…');

      const pass = recoveryPassInput.value;
      clearRecoveryPassphrase();
      try {
        const expectedChainId = parseOptionalChainId(expectedChainInput.value);
        const expectedMetaRaw = expectedMetaInput.value.trim();
        const expectedMetaAddress = expectedMetaRaw === '' ? undefined : expectedMetaRaw;

        // L1 defense-in-depth: refuse chain check on chain-neutral backups and meta check on payment files.
        const isChainNeutral = detected.format === 'sellerKeystore' || detected.format === 'master';
        if (expectedChainId !== undefined && (isChainNeutral || detected.format === 'tagArchive' || detected.format === 'backupInventory')) {
          throw new RecoveryError('wrongChain');
        }
        if (expectedMetaAddress !== undefined && !isChainNeutral) {
          throw new RecoveryError('wrongMetaAddress');
        }

        if (detected.format === 'sellerKeystore') {
          const res = await decryptSellerKeystore(
            bytesSnapshot,
            pass,
            expectedMetaAddress === undefined ? {} : { expectedMetaAddress },
          );
          if (epoch !== wipeEpoch || op !== step1OpId) {
            res.wipe();
            return;
          }
          setUnlockedMaster({
            sourceLabel: 'Seller Keystore v1',
            metaAddress: res.header.metaAddress,
            spendingKey: res.spendingKey,
            viewingKey: res.viewingKey,
            wipe: res.wipe,
          });
          renderSellerKeystoreResult(res);
          setStatus('ok', 'Seller keystore unlocked and verified. Keys remain masked until revealed.');
        } else if (detected.format === 'master') {
          const res = await decryptMasterFile(
            bytesSnapshot,
            pass,
            expectedMetaAddress === undefined ? {} : { expectedMetaAddress },
          );
          if (epoch !== wipeEpoch || op !== step1OpId) {
            res.wipe();
            return;
          }
          setUnlockedMaster({
            sourceLabel: 'Master Stealth Backup v1',
            metaAddress: res.header.metaAddress,
            spendingKey: res.spendingKey,
            viewingKey: res.viewingKey,
            wipe: res.wipe,
          });
          renderMasterBackupResult(res);
          setStatus('ok', 'Master stealth backup unlocked and verified. Keys remain masked until revealed.');
        } else if (detected.format === 'keypair') {
          const res = await decryptKeypairFile(
            bytesSnapshot,
            pass,
            expectedChainId === undefined ? {} : { expectedChainId },
          );
          if (epoch !== wipeEpoch || op !== step1OpId) {
            res.wipe();
            return;
          }
          step1Wipers.push(res.wipe);
          renderKeypairResult(res);
          setStatus('ok', `Unlocked and verified ${String(res.header.count)} payment key(s). Keys remain masked until revealed.`);
        } else if (detected.format === 'public') {
          const record = parsePublicRecord(bytesSnapshot);
          if (expectedChainId !== undefined && expectedChainId !== record.chainId) {
            throw new RecoveryError('wrongChain');
          }
          if (epoch !== wipeEpoch || op !== step1OpId) return;
          renderPublicRecordResult(record);
          setStatus('ok', 'Public stealth payment record validated.');
        } else if (detected.format === 'rawPrivateKey') {
          const res = parseRawPrivateKeyText(
            bytesSnapshot,
            expectedChainId === undefined ? {} : { expectedChainId },
          );
          if (epoch !== wipeEpoch || op !== step1OpId) {
            res.wipe();
            return;
          }
          step1Wipers.push(res.wipe);
          renderRawPrivateKeyResult(res);
          setStatus('ok', 'Raw private key file validated. Key remains masked until revealed.');
        } else if (detected.format === 'tagArchive') {
          const res = await decryptTagArchive(bytesSnapshot, pass);
          if (epoch !== wipeEpoch || op !== step1OpId) return;
          renderTagArchiveResult(res);
          setStatus('ok', `Tag archive decrypted and verified (${String(res.records.length)} tag record(s)).`);
        }
      } catch (err) {
        if (epoch !== wipeEpoch || op !== step1OpId) return;
        recoveryOutput.replaceChildren();
        setStatus('err', safeErrorMessage(err));
      } finally {
        wipe(bytesSnapshot);
        unlocking = false;
        updateUnlockButtons();
      }
    })();
  });

  // Step 2 wiring
  deriveFileInput.addEventListener('change', () => {
    void (async () => {
      const epoch = wipeEpoch;
      const op = ++deriveOpId;
      clearDerivedKey();
      deriveJsonInput.value = '';
      updateDeriveState();

      const file = deriveFileInput.files?.[0];
      if (file === undefined) return;
      let bytes: Uint8Array;
      try {
        bytes = await readFileBytes(file, LIMITS.maxAnnouncementBytes);
      } catch (err) {
        if (epoch !== wipeEpoch || op !== deriveOpId) return;
        setStatus('err', safeErrorMessage(err));
        return;
      }
      try {
        if (epoch !== wipeEpoch || op !== deriveOpId) return;
        deriveJsonInput.value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        setStatus('neutral', 'Loaded announcement JSON. Click Derive & Verify Payment Key.');
      } catch {
        if (epoch !== wipeEpoch || op !== deriveOpId) return;
        setStatus('err', 'invalidAnnouncement: could not decode selected file as UTF-8 text');
      } finally {
        wipe(bytes);
      }
      if (epoch === wipeEpoch && op === deriveOpId) updateDeriveState();
    })();
  });

  deriveJsonInput.addEventListener('input', () => {
    deriveOpId++;
    deriveFileInput.value = '';
    clearDerivedKey();
    updateDeriveState();
    setStatus('neutral', 'Review the announcement before deriving a key.');
  });

  deriveSubmitBtn.addEventListener('click', () => {
    if (unlockedMaster === null) {
      setStatus('err', 'Unlock a Seller Keystore or Master Stealth Backup in Step 1 first.');
      return;
    }
    clearDerivedKey();
    try {
      const parsed = parseAnnouncementJson(deriveJsonInput.value);
      const derived = deriveStealthPaymentKey(
        { spendingKey: unlockedMaster.spendingKey, viewingKey: unlockedMaster.viewingKey },
        parsed,
      );
      deriveWipers.push(derived.wipe);
      renderDerivedPaymentResult(derived);
      setStatus('ok', 'Derived and verified one-time payment key offline. Key remains masked until revealed.');
    } catch (err) {
      setStatus('err', safeErrorMessage(err));
    }
  });

  // Step 3 wiring
  inventoryFileInput.addEventListener('change', () => {
    void (async () => {
      const epoch = wipeEpoch;
      const op = ++inventoryOpId;

      if (selectedInventoryBytes !== null) {
        wipe(selectedInventoryBytes);
        selectedInventoryBytes = null;
      }
      clearInventoryPassphrase();
      clearSelectedBackups();
      openedInventory = null;
      inventorySummary.replaceChildren();
      inventoryVerifySection.hidden = true;
      inventoryUnlockBtn.disabled = true;

      const file = inventoryFileInput.files?.[0];
      if (file === undefined) return;
      let bytes: Uint8Array;
      try {
        bytes = await readFileBytes(file, LIMITS.backupInventoryBytes);
      } catch (err) {
        if (epoch !== wipeEpoch || op !== inventoryOpId) return;
        setStatus('err', safeErrorMessage(err));
        return;
      }
      if (epoch !== wipeEpoch || op !== inventoryOpId) {
        wipe(bytes);
        return;
      }

      try {
        const { header } = inspectBackupInventory(bytes);
        selectedInventoryBytes = bytes;
        inventoryPassGroup.hidden = false;
        updateUnlockButtons();
        setStatus(
          'neutral',
          `Detected backup inventory (${header.sessionProfile}, ${String(header.count)} file(s)). Enter passphrase to unlock.`,
        );
      } catch (err) {
        // L3: Immediately wipe and discard invalid inventory bytes.
        wipe(bytes);
        setStatus('err', safeErrorMessage(err));
      }
    })();
  });

  inventoryPassInput.addEventListener('input', () => {
    if (selectedInventoryBytes === null) return;
    inventoryOpId++;
    clearSelectedBackups();
    openedInventory = null;
    inventorySummary.replaceChildren();
    inventoryVerifySection.hidden = true;
    updateUnlockButtons();
    setStatus('neutral', 'Unlock the inventory before checking the files.');
  });

  inventoryUnlockBtn.addEventListener('click', () => {
    void (async () => {
      if (unlocking || selectedInventoryBytes === null) return;
      const epoch = wipeEpoch;
      const op = ++inventoryOpId;
      const bytesSnapshot = new Uint8Array(selectedInventoryBytes);

      unlocking = true;
      updateUnlockButtons();
      clearSelectedBackups();
      setStatus('neutral', 'Decrypting backup inventory offline…');
      const pass = inventoryPassInput.value;
      clearInventoryPassphrase();
      openedInventory = null;
      inventorySummary.replaceChildren();
      inventoryVerifySection.hidden = true;
      try {
        const opened = await decryptBackupInventory(bytesSnapshot, pass);
        if (epoch !== wipeEpoch || op !== inventoryOpId) return;
        openedInventory = opened;
        renderInventorySummary(opened);
        setStatus('ok', `Backup inventory unlocked (${String(opened.entries.length)} expected file(s)). Select your saved backup files to verify.`);
      } catch (err) {
        if (epoch !== wipeEpoch || op !== inventoryOpId) return;
        openedInventory = null;
        inventorySummary.replaceChildren();
        inventoryVerifySection.hidden = true;
        setStatus('err', safeErrorMessage(err));
      } finally {
        wipe(bytesSnapshot);
        unlocking = false;
        updateUnlockButtons();
      }
    })();
  });

  async function selectBackupFiles(input: HTMLInputElement, append: boolean): Promise<void> {
    const fileList = input.files;
    if (openedInventory === null || fileList === null || fileList.length === 0) return;
    const previous = append ? selectedBackupDigests : [];
    if (previous.length + fileList.length > LIMITS.maxBackupFiles) {
      if (!append) clearSelectedBackups();
      else {
        inventoryBackupFilesInput.value = '';
        inventoryAddFilesInput.value = '';
        inventoryOutput.replaceChildren();
      }
      setStatus('err', 'tooLarge: too many files selected (maximum 1024 files per backup set)');
      return;
    }
    // Release the picker immediately. Retain only local hashes and original names between selections.
    const files = Array.from(fileList);
    if (!append) clearSelectedBackups();
    else {
      backupFilesOpId++;
      inventoryBackupFilesInput.value = '';
      inventoryAddFilesInput.value = '';
      inventoryAddFilesInput.disabled = true;
      inventoryVerifyBtn.disabled = true;
      inventoryOutput.replaceChildren();
    }
    const epoch = wipeEpoch;
    const op = backupFilesOpId;
    setStatus('neutral', `Hashing ${String(files.length)} selected backup file(s) locally…`);
    const digests = [...previous];
    try {
      for (const file of files) {
        const bytes = await readFileBytes(file, LIMITS.tagArchiveBytes);
        try {
          if (epoch !== wipeEpoch || op !== backupFilesOpId) return;
          digests.push({ filename: file.name, ...hashBackupBytes(bytes) });
        } finally {
          wipe(bytes);
        }
      }
    } catch (err) {
      if (epoch !== wipeEpoch || op !== backupFilesOpId) return;
      if (append && previous.length > 0) {
        selectedBackupDigests = previous;
        inventoryFileCount.textContent = `Selected files ${String(previous.length)}`;
        inventoryAddFilesInput.disabled = false;
        inventoryVerifyBtn.disabled = false;
      }
      setStatus('err', safeErrorMessage(err));
      return;
    }
    if (epoch !== wipeEpoch || op !== backupFilesOpId) return;
    selectedBackupDigests = digests;
    inventoryFileCount.textContent = `Selected files ${String(digests.length)}`;
    inventoryAddFilesInput.disabled = false;
    inventoryVerifyBtn.disabled = false;
    setStatus('neutral', `Hashed ${String(digests.length)} backup file(s). Click Verify Selected Backup Files.`);
  }

  inventoryBackupFilesInput.addEventListener('change', () => { void selectBackupFiles(inventoryBackupFilesInput, false); });
  inventoryAddFilesInput.addEventListener('change', () => { void selectBackupFiles(inventoryAddFilesInput, true); });
  inventoryClearFiles.addEventListener('click', () => {
    clearSelectedBackups();
    setStatus('neutral', 'Selection cleared. Choose the files to check.');
  });

  inventoryStrictExtra.addEventListener('change', () => {
    inventoryOutput.replaceChildren();
    setStatus('neutral', 'Verification options changed. Verify the selected files again.');
  });

  inventoryVerifyBtn.addEventListener('click', () => {
    if (openedInventory === null) {
      setStatus('err', 'Unlock an encrypted backup inventory first.');
      return;
    }
    try {
      const res = verifyBackupInventoryDigests(openedInventory, selectedBackupDigests, {
        allowExtraFiles: !inventoryStrictExtra.checked,
      });
      renderInventoryVerification(res);
      setStatus(
        res.ok ? 'ok' : 'err',
        res.ok
          ? 'Required checksums matched. Restore the key backup separately before closing a temporary session.'
          : 'Backup set verification failed: missing, modified, duplicate, or incomplete backup files.',
      );
    } catch (err) {
      setStatus('err', safeErrorMessage(err));
    }
  });

  updateDeriveState();
  byId<HTMLDivElement>('recovery-controls').hidden = false;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
