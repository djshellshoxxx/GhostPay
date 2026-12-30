// Message rules of the worker. It knows the protocol and the order of operations, nothing about the SDK.
import { HEAVY_OPS, P, RuntimeError, V, checkReply, checkValue, decodeRequest, eventKind } from './protocol.mjs';

/**
 * @param {{epoch: string, send: (message: object, transfer: ArrayBuffer[]) => void, ops: Record<string, (args: object, emit: (n: number) => void) => Promise<object|null>>}} o
 * @returns {{receive: (data: unknown) => void, fail: (code: string) => void}} `fail` latches the first failure.
 */
export function createDispatcher({ epoch, send, ops }) {
  let stage = 'new'; // new, booting, ready, wiped
  let latched = null;
  let heavy = false;
  /** Open calls: id to op. */
  const open = new Map();

  const post = (id, op, body, transfer = []) => send(checkReply({ p: P, v: V, epoch, id, ...body }, { epoch, id, op }), transfer);
  const refuse = (id, op, code) => post(id, op, { t: 'res', ok: false, code });
  const fail = (code) => {
    if (latched !== null) return;
    latched = new RuntimeError(code).code;
    for (const [id, op] of open) refuse(id, op, latched);
    open.clear();
    post(0, 'boot', { t: 'fatal', code: latched });
  };

  async function run(id, op, args) {
    const isHeavy = HEAVY_OPS.includes(op);
    open.set(id, op);
    if (isHeavy) heavy = true;
    if (op === 'boot') stage = 'booting';
    let last = -1;
    const kind = eventKind(op);
    const emit = (n) => {
      if (kind === null || !open.has(id) || !Number.isSafeInteger(n) || n <= last || (kind === 'progress' && n > 10_000)) return;
      last = n;
      post(id, op, { t: 'evt', kind, n });
    };
    try {
      const value = checkValue(op, await ops[op](args, emit));
      if (!open.has(id)) return; // latched while it ran
      if (op === 'boot') stage = 'ready';
      if (op === 'wallet.wipe') stage = 'wiped';
      post(id, op, { t: 'res', ok: true, value }, value?.mnemonic instanceof ArrayBuffer ? [value.mnemonic] : []);
      open.delete(id);
    } catch (e) {
      const code = e instanceof RuntimeError ? e.code : 'fatal';
      // A failed boot or wipe leaves nothing to continue on.
      if (code === 'fatal' || op === 'boot' || op === 'wallet.wipe') fail(code);
      else if (open.delete(id)) refuse(id, op, code);
    } finally {
      if (isHeavy) heavy = false;
    }
  }

  function receive(data) {
    const r = decodeRequest(data, epoch);
    if (r.id === 0 || open.has(r.id)) { fail('bad-request'); return; }
    // The op of a refused request may be unknown. A refusal has the same form for every op.
    const no = (code) => refuse(r.id, 'boot', code);
    if (latched !== null) no(latched);
    else if (!r.ok) no(r.code);
    else if (stage === 'wiped') no('not-booted');
    else if (r.op === 'boot' && stage !== 'new') no('already-booted');
    else if (r.op !== 'boot' && stage !== 'ready' && !(r.op === 'wallet.wipe' && stage === 'new')) no('not-booted');
    else if (heavy && HEAVY_OPS.includes(r.op)) no('busy');
    else if (ops[r.op] === undefined) no('unsupported-op');
    else void run(r.id, r.op, r.args);
  }
  return { receive, fail };
}
