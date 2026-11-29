import { createPoolSeed, deriveNoteSecrets, exportSeedEncrypted, importSeedEncrypted, noteCommitment, openNotes, PoolSdkError, restoreNotes, sealNotes, toRecord, type Note, type WithSeed } from '@ghostpay/pool-sdk';

interface Archive {
  seed: string;
  notes: string;
  commitment: string;
}
const pool = '0x0000000000000000000000000000000000000042';
const passphrase = 'synthetic browser profile recovery only';
const chainId = 31337;
function tamper(blob: string): string {
  const envelope = JSON.parse(blob) as { ct: string };
  envelope.ct = (envelope.ct[0] === 'A' ? 'B' : 'A') + envelope.ct.slice(1);
  return JSON.stringify(envelope);
}

async function refused(action: () => Promise<unknown>): Promise<boolean> {
  try { await action(); return false; }
  catch (error) { return error instanceof PoolSdkError && error.code === 'STORE_CORRUPT'; }
}

async function exportArchive(): Promise<Archive> {
  const box = createPoolSeed();
  const access: WithSeed = (fn) => box.use(fn);
  try {
    const note: Note = { chainId, pool, index: 2, value: 55n, label: 9n, leafIndex: 4, ...deriveNoteSecrets(access, chainId, pool, 2) };
    const record = toRecord(note);
    const seed = await exportSeedEncrypted(access, passphrase);
    const notes = await sealNotes(access, [record]);
    localStorage.setItem('recovery-profile-canary', 'first-context');
    return { seed, notes, commitment: noteCommitment(note).toString() };
  } finally { box.dispose(); }
}

async function recoverArchive(archive: Archive) {
  const fresh = localStorage.getItem('recovery-profile-canary') === null;
  const wrongPassphrase = await refused(async () => {
    const unexpected = await importSeedEncrypted(archive.seed, 'wrong synthetic passphrase');
    unexpected.dispose();
  });
  const badSeedArchive = await refused(async () => {
    const unexpected = await importSeedEncrypted(tamper(archive.seed), passphrase);
    unexpected.dispose();
  });
  const box = await importSeedEncrypted(archive.seed, passphrase);
  const other = createPoolSeed();
  try {
    const access: WithSeed = (fn) => box.use(fn);
    const records = await openNotes(access, archive.notes);
    const notes = restoreNotes(access, records);
    const note = notes[0];
    return {
      fresh,
      bufferAbsent: typeof globalThis.Buffer === 'undefined',
      wrongPassphrase,
      badSeedArchive,
      wrongSeed: await refused(() => openNotes((fn) => other.use(fn), archive.notes)),
      badNoteArchive: await refused(() => openNotes(access, tamper(archive.notes))),
      recordMatches: records.length === 1 && note !== undefined && note.chainId === chainId && note.pool === pool && note.index === 2 && note.value === 55n && note.label === 9n && note.leafIndex === 4 && note.spent === false,
      commitmentMatches: note !== undefined && noteCommitment(note).toString() === archive.commitment,
    };
  } finally { box.dispose(); other.dispose(); }
}

declare global {
  interface Window {
    __poolNoteRecovery: { exportArchive: typeof exportArchive; recoverArchive: typeof recoverArchive };
  }
}
window.__poolNoteRecovery = { exportArchive, recoverArchive };
