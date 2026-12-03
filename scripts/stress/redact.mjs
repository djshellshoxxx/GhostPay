const SECRET_PATTERNS = [
  /\b[a-z][a-z\d+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/gi,
  /0x[a-f\d]{40,}/gi,
  /\b[a-f\d]{64,}\b/gi,
  /\b[A-Za-z0-9_-]{64,}\b/g,
  /((?:password|passphrase|private[_ -]?key|secret|keystore)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^,;]+)/gi,
];

export function redactDiagnostics(value, limit = 1_000) {
  let text = String(value ?? '').replace(/[\r\n\t]+/g, ' ');
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (_match, prefix) => typeof prefix === 'string' ? `${prefix}[redacted]` : '[redacted]');
  }
  return text.slice(0, limit);
}

/** Redacts secrets in a text block while keeping line structure and length (for live output). */
export function redactStream(value) {
  let text = String(value ?? '');
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (_match, prefix) => typeof prefix === 'string' ? `${prefix}[redacted]` : '[redacted]');
  }
  return text;
}

/**
 * Line-buffered stream redactor: a secret split across two chunks is never emitted half-redacted,
 * because only complete lines are redacted and written. Call end() to flush a final partial line.
 */
export function createLineRedactor(write) {
  let pending = '';
  return {
    write(chunk) {
      pending += String(chunk);
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      if (lines.length > 0) write(`${redactStream(lines.join('\n'))}\n`);
      if (pending.length > 65_536) { write(redactStream(pending)); pending = ''; }
    },
    end() {
      if (pending.length > 0) write(redactStream(pending));
      pending = '';
    },
  };
}
