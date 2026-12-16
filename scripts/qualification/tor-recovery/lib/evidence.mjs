// Every scenario records what it measured here. With W3_EVIDENCE_FILE set (run.mjs does this) the records are appended
// as JSON lines and become the numbers in docs/qualification/tor/W3_EVIDENCE.md; without it the call is a no-op.
import { appendFileSync } from 'node:fs';

export function record(id, data) {
  const file = process.env.W3_EVIDENCE_FILE;
  if (file === undefined || file === '') return;
  appendFileSync(file, `${JSON.stringify({ id, at: new Date().toISOString(), ...data })}\n`);
}

/** The honesty labels used in every record: what kind of run produced the observation. */
export const CLASS = Object.freeze({
  node: 'Node process on Linux; not Tor Browser evidence',
  chromium: 'Chromium (Playwright) on Linux; not Tor Browser evidence',
  static: 'static analysis of a build artifact; not Tor Browser evidence',
});
