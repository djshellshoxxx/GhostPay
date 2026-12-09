import test from 'node:test';
import assert from 'node:assert/strict';
import { unauthorizedSince, finalizeUnauth, STEP_IDS } from './native-stress.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const rig = (records, received = 0) => ({ originHP: 'localhost:80', origin: 'http://localhost:80', so: { records }, rpc: { state: { received } } });
const rec = (host, port, decision = 'routed') => ({ host, port, decision });

test('unauthorizedSince counts page off-origin and RPC use without consent, lists other observer records separately', () => {
  const r = rig([rec('localhost', 80), rec('accounts.google.com', 443, 'refused')], 3);
  const u = unauthorizedSince(r, { offOrigin: ['https://x.example/'] }, { so: 0, rpc: 1, off: 0 });
  assert.equal(u.count, 1 + 2); assert.deepEqual(u.observerOther, ['accounts.google.com:443[refused]']); assert.equal(u.rpcRequestsWithoutConsent, 2);
});
test('unauthorizedSince with consent allows only the RPC host on 443', () => {
  const r = rig([rec('rpc.torqa-synthetic.example', 443), rec('rpc.torqa-synthetic.example', 80)], 5);
  const u = unauthorizedSince(r, { offOrigin: ['https://rpc.torqa-synthetic.example/', 'https://other.example/'] }, { so: 0, rpc: 0, off: 0 }, { rpcAllowed: true });
  assert.equal(u.count, 1); assert.deepEqual(u.observerOther, ['rpc.torqa-synthetic.example:80[routed]']);
});
test('unauthorizedSince honours the mark (only later records)', () => {
  const u = unauthorizedSince(rig([rec('a.example', 1), rec('localhost', 80)]), null, { so: 1, rpc: 0, off: 0 }); assert.equal(u.count, 0); assert.deepEqual(u.observerOther, []);
});
function netlogFile(events) { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nl-')), 'n.json'); fs.writeFileSync(f, JSON.stringify({ constants: { logEventTypes: { URL_REQUEST_START_JOB: 1 }, logSourceType: { URL_REQUEST: 1 } }, events })); return f; }
test('finalizeUnauth: app-initiated off-origin request counts, browser-initiated is only listed', () => {
  const f = netlogFile([
    { type: 1, source: { type: 1 }, params: { url: 'https://evil.example/x', initiator: 'http://localhost:80' } },
    { type: 1, source: { type: 1 }, params: { url: 'https://accounts.google.com/', initiator: 'not an origin' } },
    { type: 1, source: { type: 1 }, params: { url: 'http://localhost:80/a.js', initiator: 'http://localhost:80' } },
  ]);
  const u = finalizeUnauth({ count: 0, rpcAllowed: false }, f, rig([]));
  assert.equal(u.count, 1); assert.deepEqual(u.appInitiatedOffOrigin, ['evil.example:443']); assert.deepEqual(u.chromiumInternalHosts, ['accounts.google.com:443']);
});
test('finalizeUnauth fails closed on an unreadable net-log and allows the consented RPC host only when permitted', () => {
  const u = finalizeUnauth({ count: 0, rpcAllowed: false }, '/nonexistent/netlog.json', rig([])); assert.equal(u.count, 1); assert.ok(u.netlogError);
  const f = netlogFile([{ type: 1, source: { type: 1 }, params: { url: 'https://rpc.torqa-synthetic.example/', initiator: 'http://localhost:80' } }]);
  assert.equal(finalizeUnauth({ count: 0, rpcAllowed: true }, f, rig([])).count, 0); assert.equal(finalizeUnauth({ count: 0, rpcAllowed: false }, f, rig([])).count, 1);
});
test('step ids are stable', () => { assert.equal(Object.keys(STEP_IDS).length, 7); });
