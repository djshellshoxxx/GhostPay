// The two offline recovery readers (tools/offline-recovery, tools/payment-journal-reader) are the only published files
// that may carry an inline script. Each must be one self-contained file whose own CSP allows its script and style by
// hash and nothing else.
import { createHash } from 'node:crypto';

export const RECOVERY_READERS = Object.freeze(['recovery/ghostpay-offline-recovery.html', 'recovery/payment-journal-reader.html']);

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('base64');

/** `scan` is scanHtml() of the reader, from verify-pages-site.mjs. */
export function checkRecoveryReader(rel, scan) {
  const problems = scan.problems.map((msg) => `${rel}: ${msg}`);
  const [script, ...extraScripts] = scan.scripts;
  if (script === undefined || extraScripts.length > 0 || script.attrs.trim() !== '') {
    return [...problems, `${rel}: an offline reader needs exactly one inline <script> without attributes`];
  }
  // Everything outside the script body is markup.
  const markup = scan.live.replace(script.body, '');
  const style = /<style>([\s\S]*?)<\/style>/.exec(markup);
  if (style === null || (markup.match(/<style\b/gi) ?? []).length !== 1) {
    return [...problems, `${rel}: an offline reader needs exactly one inline <style> without attributes`];
  }
  const meta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${sha256(script.body)}'; `
    + `style-src 'sha256-${sha256(style[1])}'; connect-src 'none'; form-action 'none'; base-uri 'none'">`;
  // A meta policy governs only what follows it, so it must come before the style and the script.
  const at = markup.indexOf(meta);
  if (at < 0 || at > markup.search(/<(?:style|script)\b/i)) problems.push(`${rel}: missing, late or unexpected reader Content-Security-Policy`);
  if ((markup.match(/http-equiv/gi) ?? []).length !== 1) problems.push(`${rel}: only the one reader policy may use http-equiv`);
  if (/\s(?:src|href|action|formaction|srcdoc|data)\s*=|\son[a-z]+\s*=|<(?:base|iframe|frame|object|embed|link)\b/i.test(markup)) {
    problems.push(`${rel}: offline reader must not load, link or handle anything outside its own script`);
  }
  return problems;
}
