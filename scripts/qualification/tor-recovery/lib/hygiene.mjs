// Turns a fixture set into the canary lists the secret-hygiene checks scan for. All fixture secrets are synthetic and
// per-run random (journal, keystore) or published test vectors; the point is that none of them may surface anywhere a
// recovery run could leave them: files, logs, trace payloads, the browser profile, the evidence record, the report.
const MIN = 12;
const bare = (value) => value.replace(/^0x/i, '');

/** @returns {{passphrases: {label: string, value: string}[], masterKeys: ..., paymentKeys: ..., records: ...}} */
export function fixtureCanaries(fx) {
  const passphrases = [];
  const masterKeys = [];
  const paymentKeys = [];
  const records = [];
  const add = (list, label, value) => {
    if (typeof value === 'string' && bare(value).length >= MIN) list.push({ label, value: bare(value) });
  };
  for (const name of ['journal', 'keystore', 'vectorKeystore', 'spec18']) add(passphrases, `${name}.passphrase`, fx[name]?.passphrase);
  for (const name of ['keystore', 'vectorKeystore']) for (const [key, value] of Object.entries(fx[name]?.secrets ?? {})) add(masterKeys, `${name}.${key}`, value);
  (fx.spec18?.expected ?? []).forEach((entry, i) => add(paymentKeys, `spec18.payment[${i}]`, entry.privateKey));
  for (const [key, value] of Object.entries(fx.journal?.values ?? {})) add(records, `journal.${key}`, value);
  return { passphrases, masterKeys, paymentKeys, records };
}
