// TEST ORACLE ONLY. Decides whether the static help page names the offline recovery route (gap G3, GUID-02).
// Two forms are accepted, and nothing weaker:
//   1. names-the-script: the visible text names the reference recovery script (the original check; the form a help text
//      that spells the route out would take).
//   2. links-the-guide: the page links docs/user/recover-stealth-payment-keys.md (absolute or relative), the same list item or
//      paragraph mentions Node.js, and the guide itself, which the caller supplies from the repository, names the script
//      path and Node.js 22. This is the form the W1 help text takes ("... with the Node.js recovery tools ... Follow
//      recover-stealth-payment-keys.md in the source repository").
// The word "recovery" alone, a path in plain text, a link to another guide or a guide that no longer names the script are
// all refused (controls in help-oracle.test.mjs).
export const GUIDE_PATH = 'docs/user/recover-stealth-payment-keys.md';
const NAMES_SCRIPT = /stealth-export-recover|reference recovery script|recovery script/i;

const visibleText = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();

/** @param {string} helpHtml the help page source @param {string} guideText the text of GUIDE_PATH from the same checkout */
export function helpNamesRecoveryRoute(helpHtml, guideText) {
  if (NAMES_SCRIPT.test(visibleText(helpHtml))) return { ok: true, form: 'names-the-script', why: 'the help text names the reference recovery script' };
  const anchors = [...helpHtml.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi)]
    .filter((m) => (m[1] ?? m[2]).split(/[?#]/)[0].endsWith(GUIDE_PATH));
  if (anchors.length === 0) return { ok: false, why: `the help text neither names the script nor links the recovery guide (${GUIDE_PATH})` };
  const blocks = [...helpHtml.matchAll(/<(li|p|dd|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  const beside = (anchor) => blocks.find((b) => b.index <= anchor.index && anchor.index < b.index + b[0].length);
  if (!anchors.some((a) => /Node\.js/.test(visibleText(beside(a)?.[2] ?? '')))) return { ok: false, why: 'the help links the guide but the same item does not mention Node.js' };
  if (!/scripts\/recovery\/stealth-export-recover\.mjs/.test(guideText)) return { ok: false, why: `the linked guide does not name scripts/recovery/stealth-export-recover.mjs` };
  if (!/Node\.js 22/.test(guideText)) return { ok: false, why: 'the linked guide does not name Node.js 22' };
  return { ok: true, form: 'links-the-guide', why: 'the help links the guide beside a Node.js mention, and the guide names the script and Node.js 22' };
}
