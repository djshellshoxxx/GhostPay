// A saved journal is one line of text. Editors, mail clients and file managers add a byte-order mark or a line ending,
// and some tools upper-case hex, so a copy that decrypts perfectly can fail the strict shape check and look like a wrong
// passphrase. Undo exactly those changes and nothing else: the library's authenticated decryption still decides
// integrity, and every other deviation (interior whitespace, non-hex, truncation, a changed prefix, non-ASCII whitespace)
// still reaches it unchanged and is refused.
const BYTE_ORDER_MARK = 0xfeff;
const EDGE_ASCII_WHITESPACE = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g;

export function normalizeJournalText(raw: string): string {
  const text = (raw.charCodeAt(0) === BYTE_ORDER_MARK ? raw.slice(1) : raw).replace(EDGE_ASCII_WHITESPACE, '');
  // The fixed prefix is case-sensitive and ends at its last dot; only the hex after it may be upper-case.
  const body = text.lastIndexOf('.') + 1;
  if (body === 0) return text;
  return text.slice(0, body) + text.slice(body).replace(/[A-F]/g, character => character.toLowerCase());
}
