// The runtime in real Chromium against anvil 31337: isolation, start order, failures and restarts.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { id } from 'ethers';
import { ENGINE_DB, ENGINE_LOCK } from '../src/names.mjs';
import { STORE_LIMITS } from '../src/store.mjs';
import { HEADER_MODES, feeOf, newKey, newPayer, openPage, sendTx, startAll } from './browser.testutil.mjs';

const C = { chainId: 31337 };
const SELF = { sendWithPublicWallet: true };
const LATER = { timeout: 180_000 };
let env;
before(async () => { env = await startAll(); });
after(async () => { await env?.close(); });
afterEach(() => { if (env !== undefined) env.tap.answer = null; });

const token = () => env.stack.config.assets[0].address;
const head = () => env.stack.provider.getBlockNumber();
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function open(t, mode = 'none', o = {}) {
  const page = await openPage(env, mode, o);
  t.after(() => page.close());
  return page;
}
/** Deposits each amount as its own note. Returns the private sum after fees. */
async function deposit(p, name, address, amounts) {
  const payer = await newPayer(env, amounts.reduce((x, y) => x + y));
  for (const amount of amounts) {
    const s = await p.ok(name, 'engine.populateShield', { ...C, token: token(), amount: String(amount), recipient: address, from: payer.address.toLowerCase() });
    await sendTx(payer, s.approval);
    await sendTx(payer, s.shield);
  }
  return amounts.reduce((sum, x) => sum + x - feeOf(x), 0n);
}
const spendable = async (p, name) => BigInt((await p.ok(name, 'engine.balances', { ...C, token: token() })).Spendable);
/** `fatal` is its own message after the answer, so it can arrive a moment later. No `fatal` at all is a failure. */
const fatalOf = async (p, name) => {
  await until('fatal', async () => await p.rg('fatal', name) !== null, 10_000);
  return p.rg('fatal', name);
};
/** Messages keep their order: a `fatal` of an earlier call would be here before the answer of this one. */
const staysUsable = async (p, name) => {
  await p.ok(name, 'engine.status');
  assert.equal(await p.rg('fatal', name), null, 'the runtime stays usable');
};
const until = async (what, test_, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(20)) if (await test_()) return;
  throw new Error(`timeout: ${what}`);
};
const FEE = { maxFeePerGas: '3000000000', maxPriorityFeePerGas: '1000000000' };
/** Asks for a proof and returns when its first progress is here, with the time. */
async function startProof(p, name, op, args) {
  const events = await p.rg('events', name);
  await p.rg('post', name, op, args);
  await until('proof runs', async () => await p.rg('events', name) > events);
  return Date.now();
}
const lastOf = async (p, name) => (await p.rg('log', name)).at(-1);
/**
 * Milliseconds from the first progress to the end of a whole proof on this machine. The tests below stop a proof at its middle, and
 * a fixed wait cannot do that: 1500 ms were inside a proof on most machines and after its end on a fast one in CI.
 */
async function proofTime(p, name, op, args) {
  const at = await startProof(p, name, op, args);
  await until('proof ends', async () => (await lastOf(p, name)).t === 'res');
  assert.equal((await lastOf(p, name)).ok, true, 'the whole proof');
  return Date.now() - at;
}
/** Starts a proof and returns in its middle. */
async function insideProof(p, name, op, args, whole) {
  await startProof(p, name, op, args);
  await pause(whole / 2);
  assert.equal((await lastOf(p, name)).t, 'evt', `the proof was not finished yet (a whole one took ${whole} ms)`);
}

for (const mode of HEADER_MODES) {
  test(`RT-W01 (${mode} headers): the policy alone stops foreign fetch, XHR, WebSocket, import() and Worker in a Blob worker`, async (t) => {
    const p = await open(t, mode);
    assert.equal(await p.rg('start', 'r'), 'started');
    const before_ = env.trap.hits();
    const frame = p.page.frames().find((f) => f.url().includes('/railgun-runtime/'));
    // A second worker from the same page, without our guards: what stops it is the policy.
    const result = await frame.evaluate((foreign) => new Promise((resolve) => {
      const code = `
        const url = ${JSON.stringify(foreign)};
        const tell = async (f) => { try { await f(); return 'reached'; } catch (e) { return 'refused'; } };
        const out = {};
        out.fetch = await tell(() => fetch(url, { mode: 'no-cors' }));
        out.xhr = await tell(() => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.open('GET', url); x.onload = ok; x.onerror = no; x.send(); }));
        out.websocket = await tell(() => new Promise((ok, no) => { const w = new WebSocket(url.replace('http', 'ws')); w.onopen = ok; w.onerror = no; }));
        out.import = await tell(() => import(url + '/x.js'));
        out.importData = await tell(() => import('data:text/javascript,export default 1'));
        out.eval = await tell(() => (0, eval)('1'));
        out.func = await tell(() => new Function('return 1')());
        postMessage(out);`;
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), { type: 'module' });
      w.onmessage = (e) => { w.terminate(); resolve(e.data); };
      w.onerror = (e) => resolve({ error: e.message });
    }), env.trap.url);
    assert.deepEqual(result, { fetch: 'refused', xhr: 'refused', websocket: 'refused', import: 'refused', importData: 'refused', eval: 'refused', func: 'refused' });
    assert.equal(env.trap.hits(), before_, 'nothing reached the foreign origin');
  });

  test(`RT-W01 (${mode} headers): inside the runtime worker every way out is gone, and a try ends the runtime`, async (t) => {
    const p = await open(t, mode, { probes: {
      // The policy refuses import(). It has a probe of its own, because it is no refusal of a guard and the runtime goes on.
      import: async (foreign) => import(`${foreign}/x.js`).then(() => 'reached', (e) => e.code ?? e.name),
      gone: async () => ['WebSocket', 'EventSource', 'WebTransport', 'BroadcastChannel', 'SharedWorker', 'RTCPeerConnection', 'caches', 'importScripts'].filter((n) => globalThis[n] !== undefined),
      guarded: async (foreign) => {
        const tell = async (f) => { try { await f(); return 'reached'; } catch (e) { return e.code ?? e.name; } };
        return { fetch: await tell(() => fetch(foreign)), xhr: await tell(() => new XMLHttpRequest().open('GET', foreign)) };
      },
    } });
    await p.boot('r', newKey());
    const before_ = env.trap.hits();
    assert.equal(await p.probe('import', env.trap.url), 'TypeError');
    assert.deepEqual(await p.probe('gone'), []);
    await staysUsable(p, 'r');
    assert.deepEqual(await p.probe('guarded', env.trap.url), { fetch: 'egress-refused', xhr: 'egress-refused' });
    assert.equal(env.trap.hits(), before_);
    assert.equal(await fatalOf(p, 'r'), 'egress-refused');
    assert.deepEqual((await p.call('r', 'engine.status')).code, 'egress-refused');
  });
}

/** Data of the app next to the runtime: two databases with their real names and stores, and the lock of the open tab. */
const seedApp = (p) => p.page.evaluate(async () => {
  const put = (name, store, key, value) => new Promise((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(store);
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => { r.result.close(); resolve(); };
    };
  });
  await put('ghostpay-encrypted-seller-vault', 'vault', 'k', 'sealed seller keys');
  await put('ghostpay-wallet-attempt-journal', 'journal', 'k', '["attempt"]');
  window.appLock = 'held';
  await new Promise((resolve) => {
    navigator.locks.request('ghostpay.railgun.v1.app', () => { resolve(); return new Promise(() => {}); }).catch((e) => { window.appLock = e.name; });
  });
});
/** What the page finds afterwards. A deleted database would read as `null`. */
const readApp = (p) => p.page.evaluate(async () => {
  const get = (name, store) => new Promise((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      if (!r.result.objectStoreNames.contains(store)) { r.result.close(); resolve(null); return; }
      const q = r.result.transaction(store).objectStore(store).get('k');
      q.onsuccess = () => { r.result.close(); resolve(q.result); };
    };
  });
  return { vault: await get('ghostpay-encrypted-seller-vault', 'vault'), journal: await get('ghostpay-wallet-attempt-journal', 'journal'), lock: window.appLock };
});

for (const mode of HEADER_MODES) {
  test(`W4-RUNTIME-01 (${mode} headers): code in the worker cannot list, read, change or delete the data of the app or take its lock`, LATER, async (t) => {
    const untouched = { vault: 'sealed seller keys', journal: '["attempt"]', lock: 'held' };
    // Each try has its own runtime, because the first refusal ends it. The functions run inside the worker.
    const openJournal = async (how) => new Promise((resolve, reject) => {
      const r = indexedDB.open('ghostpay-wallet-attempt-journal');
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const s = r.result.transaction('journal', 'readwrite').objectStore('journal');
        const q = how === 'read' ? s.get('k') : s.put('[]', 'k');
        q.onsuccess = () => { r.result.close(); resolve(q.result); };
      };
    });
    const tries = {
      'list the databases': [async () => indexedDB.databases()],
      'read the attempt journal': [openJournal, 'read'],
      'overwrite the attempt journal': [openJournal, 'write'],
      'delete the seller vault': [async () => new Promise((resolve, reject) => { const r = indexedDB.deleteDatabase('ghostpay-encrypted-seller-vault'); r.onsuccess = resolve; r.onerror = reject; r.onblocked = reject; })],
      'take the lock of the app by force': [async () => navigator.locks.request('ghostpay.railgun.v1.app', { steal: true }, () => 'stolen')],
      // Variants: the prototype function, the engine lock by force, and the list of locks.
      'delete through the prototype': [async () => IDBFactory.prototype.deleteDatabase.call(indexedDB, 'ghostpay-encrypted-seller-vault')],
      'take the engine lock by force': [async (name) => navigator.locks.request(name, { steal: true }, () => 'stolen'), ENGINE_LOCK],
      'list the locks': [async () => navigator.locks.query()],
    };
    const left = async () => [
      ...['storage', 'storageBuckets', 'serviceWorker'].filter((n) => navigator[n] !== undefined),
      ...['webkitRequestFileSystem', 'webkitRequestFileSystemSync', 'webkitResolveLocalFileSystemURL', 'webkitResolveLocalFileSystemSyncURL', 'caches', 'cookieStore', 'localStorage', 'sessionStorage'].filter((n) => globalThis[n] !== undefined),
    ];
    const p = await open(t, mode, { probes: { left,
      ...Object.fromEntries(Object.entries(tries).map(([what, [attack]]) => [what, `(arg) => (${attack})(arg).then(() => 'reached', (e) => e.code ?? e.name)`])) } });
    await seedApp(p);
    for (const [what, [, arg]] of Object.entries(tries)) {
      await p.boot('r', newKey());
      const outcome = await p.probe(what, arg);
      assert.deepEqual(await readApp(p), untouched, what);
      assert.equal(outcome, 'egress-refused', what);
      assert.equal(await fatalOf(p, 'r'), 'egress-refused', what);
      assert.equal((await p.call('r', 'engine.status')).code, 'egress-refused', what);
      await p.rg('terminate', 'r');
      await p.page.evaluate((name) => new Promise((resolve, reject) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = resolve; r.onerror = reject; r.onblocked = reject; }), ENGINE_DB);
    }
    await p.boot('r', newKey());
    assert.deepEqual(await p.probe('left'), [], 'no other storage of the origin is in reach');
    await staysUsable(p, 'r');
  });
}

test('RT-W09: a nested worker cannot start, and the try ends the runtime', async (t) => {
  const p = await open(t, 'none', { probes: {
    cores: async () => navigator.hardwareConcurrency,
    nested: async () => { try { new Worker('blob:x'); return 'started'; } catch (e) { return e.code; } },
  } });
  await p.boot('r', newKey());
  assert.ok(await p.probe('cores') > 1, 'more than one core, so snarkjs would start workers');
  assert.equal(await p.probe('nested'), 'egress-refused');
  await until('fatal', async () => await p.rg('fatal', 'r') !== null);
  assert.equal(p.workers(), 1);
});

test('RT-W02 WP2-V02: a page with a weakened policy stops at csp-not-enforced', LATER, async (t) => {
  const { url: foreign } = env.trap;
  const more = (directive, source) => (h) => h.replace(`${directive} 'self'`, `${directive} 'self' ${source}`);
  const weaker = [
    ['no policy', (h) => h.replace(/<meta http-equiv[^>]*>/, '')],
    ['foreign hosts allowed', more('connect-src', 'https:')],
    ['eval allowed', (h) => h.replace("'wasm-unsafe-eval'", "'wasm-unsafe-eval' 'unsafe-eval'")],
    ['one more script host', more('script-src', foreign)],
    ['http scripts allowed', more('script-src', 'http:')],
    ['data scripts allowed', more('script-src', 'data:')],
    ['another directive for scripts', (h) => h.replace("; base-uri 'none'", `; script-src-elem 'self' ${foreign}; base-uri 'none'`)],
    ['one more connect host', more('connect-src', foreign)],
    ['reports go to a foreign host', (h) => h.replace("; base-uri 'none'", `; report-to x; base-uri 'none'`)],
  ];
  for (const [name, change] of weaker) {
    const p = await open(t, 'none', {
      beforeOpen: ({ context }) => context.route('**/railgun-runtime/index.html', async (route) => {
        const r = await route.fetch();
        const html = await r.text();
        assert.notEqual(change(html), html, name);
        await route.fulfill({ response: r, body: change(html) });
      }),
    });
    env.tap.methods.length = 0;
    assert.equal(await p.rg('start', 'r'), 'started', name);
    const r = await p.call('r', 'boot', p.bootArgs(newKey()));
    assert.equal(r.code, 'csp-not-enforced', name);
    assert.equal(await fatalOf(p, 'r'), 'csp-not-enforced', name);
    assert.equal((await p.call('r', 'boot', p.bootArgs(newKey()))).code, 'csp-not-enforced', name);
    assert.deepEqual(env.tap.methods, [], `${name}: no chain request`);
    assert.deepEqual(await p.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name)), [], `${name}: no database`);
    await p.close();
  }
});

test('RT-W02: with hosting headers the header alone still enforces the policy', async (t) => {
  const p = await open(t, 'hosting', {
    beforeOpen: ({ context }) => context.route('**/railgun-runtime/index.html', async (route) => {
      const r = await route.fetch();
      await route.fulfill({ response: r, body: (await r.text()).replace(/<meta http-equiv[^>]*>/, '') });
    }),
  });
  assert.equal((await p.boot('r', newKey())).store, 'empty');
});

test('RT-B01/RT-B02 browser: another manifest pin, a changed worker or a changed circuit file is refused', async (t) => {
  const p = await open(t);
  assert.equal(await p.rg('start', 'pin', { manifestSha256: '00'.repeat(32) }), 'manifest');
  const swapped = await open(t, 'none', { beforeOpen: ({ context }) => context.route('**/railgun-runtime/worker.*.js', async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, body: `${await r.text()}\n` });
  }) });
  assert.equal(await swapped.rg('start', 'r'), 'worker');
  assert.equal(swapped.workers(), 0);
});

test('RT-W04: another chain, another proxy or an address without code is refused at boot', async (t) => {
  const p = await open(t);
  const cases = [
    ['wrong-chain', (c) => (c.method === 'eth_chainId' ? { result: '0x1' } : undefined), {}],
    ['proxy-mismatch', null, { proxy: `0x${'12'.repeat(20)}` }],
    ['proxy-mismatch', null, { proxy: token() }], // has code, but the SDK would use another contract
    ['proxy-mismatch', (c) => (c.method === 'eth_getCode' ? { result: '0x' } : undefined), {}],
    ['rpc', (c) => (c.method === 'eth_chainId' ? { error: { code: -32000, message: 'secret text' } } : undefined), {}],
  ];
  for (const [i, [code, answer, over]] of cases.entries()) {
    env.tap.answer = answer;
    env.tap.methods.length = 0;
    assert.equal(await p.rg('start', `r${i}`), 'started');
    assert.equal((await p.call(`r${i}`, 'boot', { ...p.bootArgs(newKey()), ...over })).code, code);
    assert.equal(await fatalOf(p, `r${i}`), code);
    assert.equal((await p.call(`r${i}`, 'engine.status')).code, code);
    assert.equal(env.tap.methods.some((m) => !['eth_chainId', 'eth_getCode'].includes(m)), false, 'the SDK was not started');
    assert.equal(JSON.stringify(await p.rg('log', `r${i}`)).includes('secret'), false);
    await p.rg('terminate', `r${i}`);
  }
  assert.deepEqual(await p.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name)), []);
});

test('RT-W05: a changed, removed or added record or another key gives store-corrupt before the SDK starts', LATER, async (t) => {
  const p = await open(t);
  const key = newKey();
  await p.boot('r', key);
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  await p.ok('r', 'engine.sync', C);
  await p.rg('terminate', 'r');
  const dump = await p.page.evaluate(() => new Promise((resolve) => {
    const r = indexedDB.open('ghostpay-railgun-engine');
    r.onsuccess = async () => {
      const get = (q) => new Promise((ok) => { q.onsuccess = () => ok(q.result); });
      const s = r.result.transaction(['r', 'meta']);
      const [records, keys, meta] = [await get(s.objectStore('r').getAll()), await get(s.objectStore('r').getAllKeys()), await get(s.objectStore('meta').getAll())];
      r.result.close();
      const text = [...records, ...meta].map((x) => new TextDecoder('latin1').decode(x.ct)).join('');
      resolve({ count: keys.length, plain: /0zk1|wallet|merkletree|scannedAt/.test(text) });
    };
  }));
  assert.ok(dump.count > 3, String(dump.count));
  assert.equal(dump.plain, false, 'no readable name on disk');
  const edit = (how) => p.page.evaluate((kind) => new Promise((resolve, reject) => {
    const r = indexedDB.open('ghostpay-railgun-engine');
    r.onsuccess = () => {
      const tx = r.result.transaction('r', 'readwrite');
      const s = tx.objectStore('r');
      s.openCursor().onsuccess = ({ target: { result: c } }) => {
        const v = c.value;
        window.kept ??= [c.key, v];
        if (kind === 'change') { const ct = new Uint8Array(v.ct); ct[ct.length - 1] ^= 1; c.update({ ...v, ct }); }
        if (kind === 'remove') c.delete();
        if (kind === 'restore') s.put(window.kept[1], window.kept[0]);
        if (kind === 'add') s.put(v, new Uint8Array(32));
      };
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }), how);
  const refused = async (name, storeKey) => {
    env.tap.methods.length = 0;
    assert.equal(await p.rg('start', name), 'started');
    assert.equal((await p.call(name, 'boot', p.bootArgs(storeKey))).code, 'store-corrupt', name);
    assert.deepEqual(env.tap.methods.filter((m) => !['eth_chainId', 'eth_getCode'].includes(m)), [], `${name}: the SDK was not started`);
    assert.equal((await p.call(name, 'wallet.load', { expectedAddress: address })).code, 'store-corrupt');
    await p.rg('terminate', name);
  };
  await refused('otherkey', newKey());
  await edit('change');
  await refused('changed', key);
  await edit('restore');
  await p.boot('again', key);
  await p.ok('again', 'wallet.load', { expectedAddress: address });
  await p.rg('terminate', 'again');
  await edit('remove');
  await refused('removed', key);
  await edit('restore');
  await edit('add');
  await refused('added', key);
  // A wipe works in a fresh worker without boot, also for a store that does not open.
  assert.equal(await p.rg('start', 'wipe'), 'started');
  assert.deepEqual(await p.ok('wipe', 'wallet.wipe'), {});
  assert.equal((await p.call('wipe', 'boot', p.bootArgs(key))).code, 'not-booted');
  await p.rg('terminate', 'wipe');
  const fresh = await p.boot('fresh', key);
  assert.deepEqual([fresh.store, fresh.wallet], ['empty', false]);
});

test('RT-W06: a failing RPC gives sync-incomplete, and a later sync gives the exact balance', LATER, async (t) => {
  const p = await open(t);
  await p.boot('r', newKey());
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  const sum = await deposit(p, 'r', address, [3000n]);
  env.tap.answer = (c) => (c.method === 'eth_getLogs' ? { error: { code: -32000, message: 'secret text' } } : undefined);
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'sync-incomplete');
  assert.equal(await spendable(p, 'r'), 0n);
  assert.equal((await p.ok('r', 'restore.localState', C)).scannedAt, null);
  env.tap.answer = (c) => (c.method === 'eth_blockNumber' ? { error: { code: -32000, message: 'secret text' } } : undefined);
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'rpc');
  await staysUsable(p, 'r');
  env.tap.answer = null;
  await p.ok('r', 'engine.sync', C);
  assert.equal(await spendable(p, 'r'), sum);
  assert.equal(JSON.stringify(await p.rg('log', 'r')).includes('secret'), false);
});

test('RT-W06 WP2-V01: a store that was synced before does not take a failing scan for a complete one', LATER, async (t) => {
  const p = await open(t);
  await p.boot('r', newKey());
  const creationBlock = await head();
  const { address } = await p.ok('r', 'wallet.create', { creationBlock });
  const first = (await p.ok('r', 'engine.sync', C)).scannedToBlock;
  const known = await p.ok('r', 'restore.localState', C);
  assert.equal(known.scannedToBlock, first);
  const fails = async (what) => {
    assert.equal((await p.call('r', 'engine.sync', C)).code, 'sync-incomplete', what);
    assert.deepEqual(await p.ok('r', 'restore.localState', C), known, `${what}: the last complete scan stays on record`);
    await staysUsable(p, 'r');
    env.tap.answer = null;
  };
  // Only the event of the SDK shows this one: nothing is new on the chain, so the block and the wallet are fine.
  const rootHistory = id('rootHistory(uint256,bytes32)').slice(0, 10);
  let hit = 0;
  env.tap.answer = (c) => {
    if (c.method !== 'eth_call' || !c.params[0].data.startsWith(rootHistory)) return undefined;
    hit += 1;
    return { error: { code: -32000, message: 'down' } };
  };
  await fails('the root check of the SDK fails');
  assert.ok(hit > 0);
  // Only the block shows this one: the SDK hears an older head than the runtime, and no event is missing below it.
  await env.stack.anvil.rpc('anvil_mine', ['0x3']);
  const real = await head();
  let heads = 0;
  env.tap.answer = (c) => {
    if (c.method !== 'eth_blockNumber') return undefined;
    heads += 1;
    return { result: `0x${(heads === 1 ? real : first).toString(16)}` };
  };
  await fails('the SDK stops below the head');
  assert.ok(heads > 1);

  const sum = await deposit(p, 'r', address, [5000n]);
  env.tap.answer = (c) => (c.method === 'eth_getLogs' ? { error: { code: -32000, message: 'down' } } : undefined);
  await fails('no logs after a deposit');
  assert.equal(await spendable(p, 'r'), 0n);
  assert.equal((await p.ok('r', 'engine.sync', C)).scannedToBlock, await head());
  assert.equal(await spendable(p, 'r'), sum);
});

/** Lets through the logs that `keep` accepts. The rest is missing without any error, as from a slow or broken index. */
const filterLogs = (keep, state = { answers: 0 }) => {
  env.tap.answer = async (c) => {
    if (c.method !== 'eth_getLogs') return undefined;
    state.answers += 1;
    return { result: (await env.stack.provider.send(c.method, c.params)).filter((log) => keep(log, state.answers)) };
  };
  return state;
};

test('RT-W06 WP2-V03: a log answer that is too short is refused, and an honest answer repairs it at the same block', LATER, async (t) => {
  const p = await open(t);
  const key = newKey();
  await p.boot('r', key);
  const creationBlock = await head();
  const { address } = await p.ok('r', 'wallet.create', { creationBlock });
  const one = await deposit(p, 'r', address, [5000n]);

  // The first scan of a new store.
  filterLogs(() => false);
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'sync-incomplete');
  assert.equal((await p.call('r', 'restore.scan', { ...C, fromBlock: creationBlock })).code, 'sync-incomplete');
  const local = await p.ok('r', 'restore.localState', C);
  assert.deepEqual([local.scannedToBlock, local.scannedAt], [null, null], 'a restore must not take this for a complete scan');
  await staysUsable(p, 'r');
  env.tap.answer = null;
  const now = await head();
  assert.equal((await p.ok('r', 'engine.sync', C)).scannedToBlock, now, 'no new block is needed');
  assert.equal(await spendable(p, 'r'), one);

  // A later deposit is missing, blocks go by, the worker is killed, and the next one has to find the gap.
  const two = one + await deposit(p, 'r', address, [2000n]);
  await env.stack.anvil.rpc('anvil_mine', ['0x5']);
  filterLogs((log) => Number(log.blockNumber) <= now);
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'sync-incomplete');
  assert.equal((await p.ok('r', 'restore.localState', C)).scannedToBlock, now);
  assert.equal(await spendable(p, 'r'), one);
  await p.rg('terminate', 'r');
  await p.boot('q', key);
  await p.ok('q', 'wallet.load', { expectedAddress: address });
  assert.equal((await p.ok('q', 'restore.localState', C)).scannedToBlock, now);
  assert.equal((await p.call('q', 'engine.sync', C)).code, 'sync-incomplete');
  // The answer gets complete while the scan still tries.
  const state = filterLogs((_log, n) => n > 1);
  assert.equal((await p.ok('q', 'engine.sync', C)).scannedToBlock, await head());
  assert.ok(state.answers > 1);
  assert.equal(await spendable(p, 'q'), two);
});

test('RT-W06 WP2-V03: a worker that ends between a short log answer and the comparison leaves no gap for ever', LATER, async (t) => {
  const p = await open(t);
  const key = newKey();
  await p.boot('r', key);
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  const one = await deposit(p, 'r', address, [5000n]);
  await env.stack.anvil.rpc('anvil_mine', ['0x5']);
  const merkleRoot = id('merkleRoot()').slice(0, 10); // only the comparison asks for it
  let compares = false;
  env.tap.answer = (c) => {
    if (c.method === 'eth_getLogs') return { result: [] };
    if (c.method !== 'eth_call' || !c.params[0].data.startsWith(merkleRoot)) return undefined;
    compares = true;
    return pause(5000);
  };
  await p.rg('post', 'r', 'engine.sync', C);
  await until('the comparison runs', async () => compares);
  await p.rg('terminate', 'r');
  env.tap.answer = null;
  await p.boot('q', key);
  await p.ok('q', 'wallet.load', { expectedAddress: address });
  assert.equal((await p.ok('q', 'restore.localState', C)).scannedToBlock, null);
  const two = one + await deposit(p, 'q', address, [2000n]); // starts at leaf 1, and leaf 0 is not in the store
  assert.equal((await p.ok('q', 'engine.sync', C)).scannedToBlock, await head());
  assert.equal(await spendable(p, 'q'), two);
});

test('RT-W06 WP2-V03: a spend whose log is missing does not leave a spent note in the balance', LATER, async (t) => {
  const p = await open(t);
  await p.boot('r', newKey());
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  const sum = await deposit(p, 'r', address, [4000n]);
  await p.ok('r', 'engine.sync', C);
  const args = { ...C, token: token(), amount: '1500', recipient: `0x${'33'.repeat(20)}`, ...SELF };
  await p.ok('r', 'engine.estimateGas', { operation: 'unshield', ...args });
  const { transaction } = await p.ok('r', 'engine.proveUnshield', { ...args, gas: FEE });
  await sendTx(await newPayer(env), transaction);
  const nullified = id('Nullified(uint16,bytes32[])');
  let dropped = 0;
  filterLogs((log) => { if (log.topics[0] !== nullified) return true; dropped += 1; return false; });
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'sync-incomplete');
  assert.ok(dropped > 0);
  assert.equal((await p.ok('r', 'restore.localState', C)).scannedToBlock, null);
  env.tap.answer = null;
  await p.ok('r', 'engine.sync', C);
  assert.equal(await spendable(p, 'r'), sum - 1500n);
});

test('RT-W08 WP2-V04: a reload in the middle of a proof does not lock the next start out', LATER, async (t) => {
  const p = await open(t);
  const key = newKey();
  await p.boot('r', key);
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  const sum = await deposit(p, 'r', address, [4000n]);
  await p.ok('r', 'engine.sync', C);
  const args = { ...C, token: token(), amount: '1500', recipient: `0x${'33'.repeat(20)}`, ...SELF };
  await p.ok('r', 'engine.estimateGas', { operation: 'unshield', ...args });
  const whole = await proofTime(p, 'r', 'engine.proveUnshield', { ...args, gas: FEE });
  t.diagnostic(`a whole proof takes ${whole} ms`);
  for (const how of ['boot', 'wallet.wipe']) {
    await insideProof(p, 'r', 'engine.proveUnshield', { ...args, gas: FEE }, whole); // where the old worker needs a while to end
    await p.page.reload();
    await p.page.waitForSelector('html[data-ready]', { state: 'attached' });
    if (how === 'boot') {
      assert.deepEqual(await p.boot('r', key).then((b) => [b.store, b.wallet]), ['opened', true]);
      await p.ok('r', 'wallet.load', { expectedAddress: address });
      await p.ok('r', 'engine.sync', C);
      assert.equal(await spendable(p, 'r'), sum);
    } else {
      assert.equal(await p.rg('start', 'r'), 'started');
      assert.deepEqual(await p.ok('r', 'wallet.wipe'), {});
    }
  }
});

test('RT-W07/RT-W08: a kill in a scan and in a proof frees the lock, and a rescan gives the exact balance', LATER, async (t) => {
  const p = await open(t);
  const key = newKey();
  await p.boot('r', key);
  const other = await p.ok('r', 'wallet.derive', { mnemonic: { $text: 'test test test test test test test test test test test junk' } });
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  const sum = await deposit(p, 'r', address, [4000n]);

  // A second runtime on the same profile cannot open the store while the first one lives.
  assert.equal(await p.rg('start', 'second'), 'started');
  const second = await p.call('second', 'boot', p.bootArgs(key));
  assert.equal(second.code, 'store-locked');
  assert.ok(second.ms > 2500 && second.ms < 20_000, `it waits for a worker that is about to end, but not for ever: ${second.ms} ms`);
  await staysUsable(p, 'r');
  await p.rg('terminate', 'second', { waitForLock: false });

  let asked = 0;
  env.tap.answer = async (c) => { if (c.method === 'eth_getLogs') { asked += 1; await pause(400); } };
  await p.rg('post', 'r', 'engine.sync', C);
  await until('scan runs', async () => asked > 0);
  const inScan = await p.rg('terminate', 'r');
  env.tap.answer = null;

  const back = await p.boot('r2', key);
  assert.deepEqual([back.store, back.wallet], ['opened', true]);
  await p.ok('r2', 'wallet.load', { expectedAddress: address });
  await p.ok('r2', 'engine.sync', C);
  assert.equal(await spendable(p, 'r2'), sum);

  await p.ok('r2', 'engine.estimateGas', { ...C, operation: 'transfer', token: token(), amount: '1500', recipient: other.address, ...SELF });
  const proof = ['r2', 'engine.proveTransfer', { ...C, token: token(), amount: '1500', recipient: other.address, ...SELF, gas: FEE }];
  await insideProof(p, ...proof, await proofTime(p, ...proof)); // not only before it
  const inProof = await p.rg('terminate', 'r2');

  await p.boot('r3', key);
  await p.ok('r3', 'wallet.load', { expectedAddress: address });
  await p.ok('r3', 'engine.sync', C);
  assert.equal(await spendable(p, 'r3'), sum);
  const inIdle = await p.rg('terminate', 'r3');
  t.diagnostic(`lock free after terminate: idle ${inIdle.free} ms, scan ${inScan.free} ms, proof ${inProof.free} ms`);
  for (const m of [inIdle, inScan, inProof]) assert.ok(m.free < 10_000, JSON.stringify(m));
  assert.equal(p.workers(), 4, 'RT-W09: one worker for each start, none nested');
});

/** The app deletes the engine database, as its wipe does. `blocked`: the worker kept its connection open. */
const pageWipes = (p) => p.page.evaluate(() => new Promise((resolve) => {
  const at = performance.now();
  const r = indexedDB.deleteDatabase('ghostpay-railgun-engine');
  const done = (blocked) => async () => {
    const names = (await indexedDB.databases()).map((d) => d.name);
    resolve({ blocked, ms: Math.round(performance.now() - at), names });
  };
  r.onsuccess = done(false);
  r.onblocked = done(true);
}));

test('WP3-ASK versionchange: a wipe by the page finishes within a second while the worker holds the database, idle and in a scan', LATER, async (t) => {
  const p = await open(t);
  for (const busy of [false, true]) {
    const key = newKey();
    await p.boot('r', key);
    await p.ok('r', 'wallet.create', { creationBlock: await head() });
    await p.ok('r', 'engine.sync', C);
    let asked = 0;
    if (busy) {
      await env.stack.anvil.rpc('anvil_mine', ['0x3']);
      env.tap.answer = async (c) => { if (c.method === 'eth_getLogs') { asked += 1; await pause(400); } };
      await p.rg('post', 'r', 'engine.sync', C);
      await until('scan runs', async () => asked > 0);
    }
    const wipe = await pageWipes(p);
    t.diagnostic(`${busy ? 'scan' : 'idle'}: ${wipe.ms} ms`);
    assert.deepEqual([wipe.blocked, wipe.names], [false, []], JSON.stringify(wipe));
    assert.ok(wipe.ms < 1000, JSON.stringify(wipe));
    assert.equal(await fatalOf(p, 'r'), 'store-write');
    for (const [op, args] of [['engine.walletAddress', {}], ['engine.sync', C], ['engine.balances', { ...C, token: token() }]]) assert.equal((await p.call('r', op, args)).code, 'store-write', op);
    env.tap.answer = null;
    await p.rg('terminate', 'r');
    assert.deepEqual(await p.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name)), [], 'the worker does not make it again');
    const fresh = await p.boot('q', key);
    assert.deepEqual([fresh.store, fresh.wallet], ['empty', false]);
    await p.rg('terminate', 'q');
  }
});

test('V3T-1: a wipe by the page in a proof of three notes finishes within a second, and the open call never answers with a transaction', { timeout: 300_000 }, async (t) => {
  const p = await open(t);
  // Before the first progress, at its start, and deep in the part that keeps the thread busy.
  for (const moment of ['called', 'progress', 'progress + 400 ms', 'middle']) {
    const key = newKey();
    await p.boot('r', key);
    const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
    await deposit(p, 'r', address, [4000n, 4000n, 4000n]);
    await p.ok('r', 'engine.sync', C);
    const args = { ...C, token: token(), amount: '11000', recipient: `0x${'33'.repeat(20)}`, ...SELF };
    await p.ok('r', 'engine.estimateGas', { operation: 'unshield', ...args });
    const proof = ['r', 'engine.proveUnshield', { ...args, gas: FEE }];
    if (moment === 'called') await p.rg('post', ...proof);
    else if (moment === 'middle') await insideProof(p, ...proof, await proofTime(p, ...proof));
    else await startProof(p, ...proof);
    if (moment === 'progress + 400 ms') await pause(400);
    const answers = (await p.rg('log', 'r')).filter((m) => m.t === 'res').length;
    const wipe = await pageWipes(p);
    const name = moment;
    t.diagnostic(`${name}: ${wipe.ms} ms`);
    assert.deepEqual([wipe.blocked, wipe.names], [false, []], `${name}: ${JSON.stringify(wipe)}`);
    assert.ok(wipe.ms < 1000, `${name}: ${JSON.stringify(wipe)}`);
    await until('fatal', async () => await p.rg('fatal', 'r') !== null);
    const after_ = (await p.rg('log', 'r')).filter((m) => m.t === 'res').slice(answers);
    assert.deepEqual(after_.map((m) => [m.ok, m.code]), [[false, 'store-write']], name);
    assert.equal(await p.rg('fatal', 'r'), 'store-write', name);
    await p.rg('terminate', 'r');
    assert.deepEqual(await p.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name)), [], `${name}: the worker does not make it again`);
  }
});

test('RT-W06 full tree: notes missing in a closed tree are not taken for a complete scan', LATER, async (t) => {
  const { anvil, railgun } = env.stack;
  const snapshot = await anvil.rpc('evm_snapshot', []);
  t.after(() => anvil.rpc('evm_revert', [snapshot]));
  const p = await open(t);
  await p.boot('r', newKey());
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  const one = await deposit(p, 'r', address, [5000n]);
  await p.ok('r', 'engine.sync', C);
  assert.equal(await spendable(p, 'r'), one);
  // The contract gets a full first tree. The logs of the other notes do not exist, as if the node had lost them.
  const proxy = env.stack.config.deployment.proxy;
  const now = await railgun.nextLeafIndex();
  const word = (n) => `0x${n.toString(16).padStart(64, '0')}`;
  for (let slot = 0; slot < 500 && await railgun.nextLeafIndex() !== 65_536n; slot++) {
    if (BigInt(await anvil.rpc('eth_getStorageAt', [proxy, word(slot), 'latest'])) !== now) continue;
    await anvil.rpc('anvil_setStorageAt', [proxy, word(slot), word(65_536)]);
    if (await railgun.nextLeafIndex() !== 65_536n) await anvil.rpc('anvil_setStorageAt', [proxy, word(slot), word(now)]);
  }
  await deposit(p, 'r', address, [2000n]);
  assert.deepEqual([await railgun.treeNumber(), await railgun.nextLeafIndex()], [1n, 1n], 'the deposit opened the second tree');
  const known = await p.ok('r', 'restore.localState', C);
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'sync-incomplete');
  assert.deepEqual(await p.ok('r', 'restore.localState', C), known);
  await staysUsable(p, 'r');
});

test('V3T-3: each note of the contract takes three to five records, so the store is full long before the first tree is', LATER, async (t) => {
  const [own, foreign] = [await open(t), await open(t)];
  const records = (p) => p.page.evaluate(() => new Promise((resolve) => {
    const r = indexedDB.open('ghostpay-railgun-engine');
    r.onsuccess = () => { r.result.transaction('r').objectStore('r').count().onsuccess = (e) => { r.result.close(); resolve(e.target.result); }; };
  }));
  const creationBlock = await head();
  let address;
  for (const p of [foreign, own]) {
    await p.boot('r', newKey());
    ({ address } = await p.ok('r', 'wallet.create', { creationBlock }));
  }
  const notes = 16;
  const each = [];
  for (const amounts of [[4000n], Array(notes).fill(4000n)]) { // the first note also brings the path to the root
    await deposit(own, 'r', address, amounts);
    for (const [i, p] of [own, foreign].entries()) {
      await p.ok('r', 'engine.sync', C);
      const now = await records(p);
      each[i] = { now, perNote: (now - (each[i]?.now ?? 0)) / notes };
    }
  }
  const [mine, theirs] = each.map((x) => x.perNote);
  t.diagnostic(`records for each note: own ${mine}, foreign ${theirs}. Notes at the limit: ${Math.floor(STORE_LIMITS.records / mine)} to ${Math.floor(STORE_LIMITS.records / theirs)}`);
  assert.ok(theirs >= 3 && theirs <= mine && mine <= 5, JSON.stringify(each));
  assert.ok(STORE_LIMITS.records / theirs < 65_536, 'README and DEVIATIONS S12 say that a full first tree does not fit');
});

test('wallet: create, import, load and derive refuse what does not fit, and a refusal writes nothing', LATER, async (t) => {
  const p = await open(t);
  const key = newKey();
  await p.boot('r', key);
  const phrase = 'test test test test test test test test test test test junk';
  const { address } = await p.ok('r', 'wallet.derive', { mnemonic: { $text: phrase } });
  const imported = (over) => p.call('r', 'wallet.import', { mnemonic: { $text: phrase }, creationBlock: 0, expectedAddress: null, ...over });
  const now = await head();
  assert.equal((await p.call('r', 'wallet.create', { creationBlock: now + 50 })).code, 'bad-request');
  assert.equal((await imported({ creationBlock: now + 50 })).code, 'bad-request');
  for (const bad of ['test test', `${phrase} `, phrase.toUpperCase(), phrase.replace('junk', 'test'), 'x']) assert.equal((await imported({ mnemonic: { $text: bad } })).code, 'bad-mnemonic', bad);
  assert.equal((await p.call('r', 'wallet.derive', { mnemonic: { $text: 'no words' } })).code, 'bad-mnemonic');
  assert.equal((await imported({ expectedAddress: `0zk1${'q'.repeat(123)}` })).code, 'wallet-mismatch');
  assert.equal((await p.call('r', 'wallet.load', { expectedAddress: address })).code, 'wallet-missing');
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'wallet-missing');
  assert.deepEqual(await p.ok('r', 'restore.localState', C), { walletLoaded: false, scannedToBlock: null, scannedAt: null, address: null, scannedFromBlock: null });
  assert.equal((await p.ok('r', 'engine.status')).ready, false);
  await p.rg('terminate', 'r');
  assert.equal((await p.boot('r', key)).wallet, false, 'nothing was stored');
  assert.deepEqual((await imported({ expectedAddress: address })).value, { address });
  assert.equal((await imported({})).code, 'wallet-exists');
  assert.equal((await p.call('r', 'wallet.create', { creationBlock: 0 })).code, 'wallet-exists');
  assert.deepEqual(await p.ok('r', 'engine.walletAddress'), { address });
  await staysUsable(p, 'r');
  // A wipe while the engine runs: the store is gone and the worker takes no further call.
  assert.deepEqual(await p.ok('r', 'wallet.wipe'), {});
  assert.equal((await p.call('r', 'engine.walletAddress')).code, 'not-booted');
  await p.rg('terminate', 'r');
  const fresh = await p.boot('r', key);
  assert.deepEqual([fresh.store, fresh.wallet], ['empty', false]);
});

test('restore.scan: checkpoints rise to the head, and a start below the creation block is refused', LATER, async (t) => {
  const p = await open(t);
  await p.boot('r', newKey());
  const creationBlock = await head();
  const { address } = await p.ok('r', 'wallet.create', { creationBlock });
  const sum = await deposit(p, 'r', address, [2000n]);
  assert.equal((await p.call('r', 'restore.scan', { ...C, fromBlock: creationBlock - 1 })).code, 'wallet-mismatch');
  const r = await p.call('r', 'restore.scan', { ...C, fromBlock: creationBlock });
  assert.equal(r.ok, true, r.code);
  assert.equal(r.value.scannedToBlock, await head());
  assert.equal(r.events.at(-1), r.value.scannedToBlock);
  assert.ok(r.events.every((b, i) => b >= creationBlock && (i === 0 || b > r.events[i - 1])));
  assert.equal(await spendable(p, 'r'), sum);
  const local = await p.ok('r', 'restore.localState', C);
  assert.deepEqual([local.scannedToBlock, local.scannedFromBlock], [r.value.scannedToBlock, creationBlock]);
});

test('spends: wrong recipient, amount, balance and unsupported shape each give their own code', LATER, async (t) => {
  const p = await open(t);
  await p.boot('r', newKey());
  const other = await p.ok('r', 'wallet.derive', { mnemonic: { $text: 'test test test test test test test test test test test junk' } });
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  assert.equal(await p.ok('r', 'engine.activity', C), null);
  const sum = await deposit(p, 'r', address, [1000n, 1000n, 1000n, 1000n]);
  await p.ok('r', 'engine.sync', C);
  const estimate = (over) => p.call('r', 'engine.estimateGas', { ...C, operation: 'transfer', token: token(), amount: '10', recipient: other.address, ...SELF, ...over });
  const transfer = (over) => p.call('r', 'engine.proveTransfer', { ...C, token: token(), amount: '10', recipient: other.address, ...SELF, gas: FEE, ...over });
  assert.equal((await estimate({ amount: '0' })).code, 'bad-request');
  assert.equal((await estimate({ amount: String(1n << 120n) })).code, 'bad-request');
  assert.equal((await estimate({ recipient: address })).code, 'recipient-refused');
  assert.equal((await transfer({ recipient: address })).code, 'recipient-refused');
  assert.equal((await estimate({ operation: 'shield' })).code, 'recipient-refused');
  assert.equal((await p.call('r', 'engine.populateShield', { ...C, token: token(), amount: '10', recipient: other.address, from: `0x${'11'.repeat(20)}` })).code, 'recipient-refused');
  assert.equal((await estimate({ amount: String(sum + 1n) })).code, 'insufficient-balance');
  assert.equal((await transfer({ amount: String(sum + 1n) })).code, 'insufficient-balance');
  assert.equal((await estimate({ amount: String(sum - 1n) })).code, 'shape-unsupported', 'four notes need 04x02');
  assert.equal((await transfer({ amount: String(sum - 1n) })).code, 'shape-unsupported');
  assert.equal((await estimate({ amount: '998' })).code, 'shape-unsupported', 'one note without change needs 01x01');
  assert.equal((await p.call('r', 'engine.artifacts', { nullifiers: 1, commitments: 2 })).code, 'artifact-mismatch', 'no proof was made');
  assert.equal((await p.call('r', 'engine.artifacts', { nullifiers: 4, commitments: 2 })).code, 'shape-unsupported');
  await staysUsable(p, 'r');
  assert.equal((await estimate({})).ok, true);
});

test('RT-B02 browser: a changed circuit file ends the runtime before a proof', LATER, async (t) => {
  const p = await open(t, 'none', { beforeOpen: ({ context }) => context.route('**/artifacts/*/zkey', (route) => route.fulfill({ status: 200, body: 'other bytes' })) });
  await p.boot('r', newKey());
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await head() });
  await deposit(p, 'r', address, [1000n]);
  await p.ok('r', 'engine.sync', C);
  const r = await p.call('r', 'engine.proveUnshield', { ...C, token: token(), amount: '10', recipient: `0x${'22'.repeat(20)}`, ...SELF, gas: FEE });
  assert.equal(r.code, 'artifact-mismatch');
  assert.equal(await fatalOf(p, 'r'), 'artifact-mismatch');
  assert.equal((await p.call('r', 'engine.sync', C)).code, 'artifact-mismatch');
});
