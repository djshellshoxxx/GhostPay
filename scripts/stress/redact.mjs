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

/** Redacts secrets in ONE line of text, keeping its length structure (for live output). Callers pass single lines. */
export function redactStream(value) {
  let text = String(value ?? '');
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (_match, prefix) => typeof prefix === 'string' ? `${prefix}[redacted]` : '[redacted]');
  }
  return text;
}

const MAX_PENDING_LINE = 65_536;

/**
 * Line-buffered stream redactor: only complete lines are written, each redacted on its own, so a secret split across
 * chunks is never emitted half-redacted and a multi-line pattern never spans lines. A line longer than the buffer is
 * replaced by a marker and its remainder is dropped up to the next newline (never written unredacted).
 */
export function createLineRedactor(write) {
  let pending = '';
  let dropping = false;
  const emit = (line) => write(`${redactStream(line.replace(/\r$/, ''))}\n`);
  return {
    write(chunk) {
      pending += String(chunk);
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (dropping) dropping = false;
        else emit(line);
      }
      if (pending.length > MAX_PENDING_LINE) {
        if (!dropping) write('[line too long; omitted]\n');
        dropping = true;
        pending = '';
      }
    },
    end() {
      if (pending.length > 0 && !dropping) write(redactStream(pending));
      pending = '';
      dropping = false;
    },
  };
}
