import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

/** Hard bounds: nothing here ever holds more than these in memory, whatever a (possibly corrupt) results directory holds. */
export const MAX_CASES_BYTES = 64 * 1024 * 1024;
export const MAX_RECORD_BYTES = 16 * 1024;
const MAX_LOG_LINE_BYTES = 16 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const STATUSES = new Set(['passed', 'failed', 'skipped']);
const FAILURE_KINDS = new Set(['page-crash', 'browser-disconnect']);
const CASE_KEYS = new Set(['type', 'title', 'file', 'line', 'project', 'attempt', 'status', 'durationMs', 'lastCompletedStep', 'failureKind']);
const COUNTERS = ['total', 'completed', 'passed', 'failed', 'skipped', 'unrun', 'committedRecords', 'committedBytes'];

class Refusal extends Error {
  constructor(verdict, reason) {
    super(reason);
    this.verdict = verdict;
  }
}

const EXIT_CODES = {
  passed: 0,
  failed: 1, skipped: 1, incomplete: 1, 'storage-failed': 1,
  corrupt: 2, truncated: 2, 'count-mismatch': 2, unsafe: 2,
};

function openRegular(path, label) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch (error) {
    throw new Refusal('unsafe', `${label} is missing or is a link (${error?.code ?? 'error'})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Refusal('unsafe', `${label} is not a regular file`);
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readExactly(fd, length) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, offset);
    if (read === 0) throw new Refusal('truncated', 'results file ended before its recorded length');
    offset += read;
  }
  return buffer;
}

/** Last reporter progress/summary record in the captured stderr, read in bounded chunks. */
function lastStressRecord(fd, size) {
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let pending = [];
  let pendingBytes = 0;
  let overflow = false;
  let last;
  const take = () => {
    if (!overflow && pendingBytes > 0) {
      const line = Buffer.concat(pending, pendingBytes).toString('utf8');
      // The marker may follow unterminated worker output on the same line, so take the last one rather than a line start.
      const at = line.lastIndexOf('STRESS {"type":"stress-');
      if (at >= 0) {
        try {
          const record = JSON.parse(line.slice(at + 'STRESS '.length));
          if (record !== null && typeof record === 'object' && (record.type === 'stress-summary' || record.type === 'stress-progress')) last = record;
        } catch { /* A partial or foreign line is not evidence. */ }
      }
    }
    pending = [];
    pendingBytes = 0;
    overflow = false;
  };
  const add = (piece) => {
    if (overflow || piece.length === 0) return;
    if (pendingBytes + piece.length > MAX_LOG_LINE_BYTES) { overflow = true; pending = []; pendingBytes = 0; return; }
    pending.push(Buffer.from(piece));
    pendingBytes += piece.length;
  };
  for (let position = 0; position < size;) {
    const read = readSync(fd, chunk, 0, Math.min(READ_CHUNK_BYTES, size - position), position);
    if (read === 0) break;
    position += read;
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(10, start);
      if (newline < 0 || newline >= read) { add(chunk.subarray(start, read)); break; }
      add(chunk.subarray(start, newline));
      take();
      start = newline + 1;
    }
  }
  take();
  return last;
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isText = (value, limit) => typeof value === 'string' && value.length <= limit;

function validCase(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
  if (Object.keys(record).some((key) => !CASE_KEYS.has(key))) return false;
  return record.type === 'case' && isText(record.title, 1_000) && isText(record.file, 1_000) && isText(record.project, 200) &&
    isCount(record.attempt) && STATUSES.has(record.status) &&
    (record.line === undefined || isCount(record.line)) &&
    (record.durationMs === undefined || (typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) && record.durationMs >= 0)) &&
    (record.lastCompletedStep === undefined || record.lastCompletedStep === null || isText(record.lastCompletedStep, 1_000)) &&
    (record.failureKind === undefined || FAILURE_KINDS.has(record.failureKind));
}

/** Parse the committed prefix: newline-terminated, valid UTF-8, one bounded schema-valid JSON object per line. */
function parseCommittedPrefix(buffer) {
  if (buffer.length > 0 && buffer[buffer.length - 1] !== 10) throw new Refusal('corrupt', 'committed prefix does not end at a record boundary');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const records = [];
  for (let start = 0; start < buffer.length;) {
    const end = buffer.indexOf(10, start);
    if (end - start > MAX_RECORD_BYTES) throw new Refusal('corrupt', 'a case record exceeds the size limit');
    const bytes = buffer.subarray(start, end);
    if (bytes.length === 0 || bytes.includes(0)) throw new Refusal('corrupt', 'a case record is empty or contains NUL');
    let record;
    try {
      record = JSON.parse(decoder.decode(bytes));
    } catch {
      throw new Refusal('corrupt', `case record ${records.length + 1} is not valid UTF-8 JSON`);
    }
    if (!validCase(record)) throw new Refusal('corrupt', `case record ${records.length + 1} does not match the case schema`);
    records.push(record);
    start = end + 1;
  }
  return records;
}

function result(verdict, reasons, counts, finalized, allowSkipped) {
  return {
    ok: verdict === 'passed', verdict, exitCode: EXIT_CODES[verdict], reasons, finalized, allowSkipped, counts,
  };
}

const EMPTY_COUNTS = { total: 0, completed: 0, passed: 0, failed: 0, skipped: 0, unrun: 0, committedRecords: 0, committedBytes: 0, unconfirmedBytes: 0 };

/**
 * Decide what a results directory proves. Only a finalized run whose fsynced `cases.jsonl` prefix parses, matches the
 * reporter's own counters and contains only passes (skips only if allowed) is `passed`; a crashed run keeps its
 * confirmed prefix and is `incomplete`; integrity problems are refused with exit code 2 and never read past their bounds.
 */
export function verifyResultsDir(dir, { allowSkipped = false } = {}) {
  let counts = { ...EMPTY_COUNTS };
  let finalized = false;
  let casesFile;
  let logFile;
  try {
    let stat;
    try { stat = lstatSync(dir); } catch { throw new Refusal('unsafe', 'results directory is missing'); }
    if (!stat.isDirectory()) throw new Refusal('unsafe', 'results path is not a directory');
    casesFile = openRegular(join(dir, 'cases.jsonl'), 'cases.jsonl');
    logFile = openRegular(join(dir, 'browser-stderr.log'), 'browser-stderr.log');
    if (casesFile.size > MAX_CASES_BYTES) throw new Refusal('unsafe', 'cases.jsonl exceeds the size limit');

    const record = lastStressRecord(logFile.fd, logFile.size);
    counts.unconfirmedBytes = casesFile.size;
    if (record === undefined) {
      return result('incomplete', ['no reporter progress or summary record: nothing is confirmed'], counts, false, allowSkipped);
    }
    for (const key of COUNTERS) {
      if (!isCount(record[key])) throw new Refusal('corrupt', `reporter record has an invalid ${key}`);
    }
    if (typeof record.uncommittedTail !== 'boolean') throw new Refusal('corrupt', 'reporter record has an invalid uncommittedTail');
    finalized = record.type === 'stress-summary';
    const storageFailed = record.storageError !== undefined || record.uncommittedTail === true;
    if (record.committedBytes > casesFile.size) throw new Refusal('truncated', 'cases.jsonl is shorter than its committed length');
    if (record.committedBytes > MAX_CASES_BYTES) throw new Refusal('unsafe', 'committed length exceeds the size limit');

    const records = parseCommittedPrefix(readExactly(casesFile.fd, record.committedBytes));
    if (records.length !== record.committedRecords) {
      throw new Refusal('count-mismatch', `cases.jsonl holds ${records.length} committed records, the reporter recorded ${record.committedRecords}`);
    }
    const tally = { passed: 0, failed: 0, skipped: 0 };
    for (const entry of records) tally[entry.status] += 1;
    const unconfirmedBytes = casesFile.size - record.committedBytes;
    counts = {
      total: record.total, completed: records.length, ...tally, unrun: Math.max(0, record.total - records.length),
      committedRecords: records.length, committedBytes: record.committedBytes, unconfirmedBytes,
    };
    if (!storageFailed) {
      const consistent = record.completed === records.length && record.passed === tally.passed && record.failed === tally.failed &&
        record.skipped === tally.skipped && record.unrun === counts.unrun && record.total >= records.length;
      if (!consistent) throw new Refusal('count-mismatch', 'the reporter counters disagree with the committed records');
      if (finalized && unconfirmedBytes > 0) throw new Refusal('corrupt', 'cases.jsonl has bytes after the committed prefix of a finished run');
    } else if (record.passed < tally.passed || record.failed < tally.failed || record.skipped < tally.skipped) {
      throw new Refusal('count-mismatch', 'the committed records exceed the reporter counters');
    }

    if (!finalized) return result('incomplete', ['the run ended without a summary (crashed or killed)'], counts, false, allowSkipped);
    if (storageFailed) return result('storage-failed', [`results storage failed (${record.storageError ?? 'uncommitted tail'})`], counts, true, allowSkipped);
    if (counts.failed > 0) return result('failed', [`${counts.failed} case(s) failed`], counts, true, allowSkipped);
    if (counts.total === 0 || counts.unrun > 0 || counts.completed !== counts.total) {
      return result('incomplete', [`${counts.unrun} of ${counts.total} planned case(s) did not run`], counts, true, allowSkipped);
    }
    if (counts.skipped > 0 && (!allowSkipped || counts.passed === 0)) {
      return result('skipped', [`${counts.skipped} case(s) were skipped; a skip is not a pass`], counts, true, allowSkipped);
    }
    return result('passed', [], counts, true, allowSkipped);
  } catch (error) {
    if (error instanceof Refusal) return result(error.verdict, [error.message], counts, finalized, allowSkipped);
    return result('unsafe', [`results could not be read (${error?.code ?? 'error'})`], counts, finalized, allowSkipped);
  } finally {
    if (casesFile) closeSync(casesFile.fd);
    if (logFile) closeSync(logFile.fd);
  }
}

/**
 * The process exit status of a replay. Zero only when the child exited cleanly and its results verified; a discovery
 * (`--list`) run has no results to verify. Anything that is not a plain 1-255 child status becomes 1.
 */
export function finalExitCode({ childCode, listOnly = false, verification } = {}) {
  if (childCode !== 0) return Number.isInteger(childCode) && childCode > 0 && childCode <= 255 ? childCode : 1;
  if (listOnly) return 0;
  if (verification === undefined || verification === null) return 1;
  return verification.exitCode === 0 ? 0 : verification.exitCode === 2 ? 2 : 1;
}
