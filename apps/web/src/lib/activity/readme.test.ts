import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STATUS_MAPPING_ROWS } from './status';
import { ACTIVITY_STATUSES } from './types';

const README = readFileSync(new URL('./README.md', import.meta.url), 'utf8');

describe('README status table', () => {
  it('has exactly one line per documented mapping row, in the code order', () => {
    const lines = STATUS_MAPPING_ROWS.map((row) =>
      `| ${row.source} | \`${row.fact}\` | ${row.status === null ? 'none (not an activity row)' : `\`${row.status}\``} | ${row.why} |`);
    let from = 0;
    for (const line of lines) {
      const at = README.indexOf(line, from);
      expect(at, `missing or out of order: ${line}`).toBeGreaterThanOrEqual(0);
      from = at + line.length;
    }
    const tableLines = README.split('\n').filter((l) => /^\| (reconciliation-evidence|attempt-resolution|wallet-attempt|transaction-phase) \|/.test(l));
    expect(tableLines).toHaveLength(STATUS_MAPPING_ROWS.length);
  });
  it('names every status code', () => {
    for (const status of ACTIVITY_STATUSES) expect(README).toContain(`\`${status}\``);
  });
});
