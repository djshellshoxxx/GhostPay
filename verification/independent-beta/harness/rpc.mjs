// W5 independent payment-state verifier: JSON-RPC node over the synthetic chain, served by Playwright request
// interception (the request never leaves the browser process), plus a deny-all guard for every other origin.
// Original work; the fake contract code bytes and addresses are the repository's public E2E fixture values.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { CHAIN_ID_HEX } from './chain.mjs';
import { routerExecutor } from './router-model.mjs';

export const RPC_URL = 'https://rpc.e2e.test';
// Second, independent provider for two-RPC cross-checks (S20). Answered in-browser like the first.
export const RPC2_URL = 'https://rpc2.e2e.test';
export const ROUTER = '0x1111111111111111111111111111111111111111';
const SWEEP = '0x2222222222222222222222222222222222222222';
const ANNOUNCER = '0x55649e01b5df198d18d95b5cc5051630cfd45564';
const FEE_RECIPIENT = '0x4444444444444444444444444444444444444444';
// keccak256 of these bytes equals the fixture manifest's bytecodeHashes (apps/web/e2e/fixtures/84532.json).
const CODE = { [ROUTER]: '0x60016000', [SWEEP]: '0x60026000', [ANNOUNCER]: '0x60036000' };

const enc = new TextEncoder();
const selector = (sig) => `0x${Buffer.from(keccak_256(enc.encode(sig))).toString('hex').slice(0, 8)}`;
const word = (h) => `0x${h.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`;
const SEL = {
  FEE_BPS: selector('FEE_BPS()'),
  FEE_RECIPIENT: selector('FEE_RECIPIENT()'),
  ANNOUNCER: selector('ANNOUNCER()'),
};
const hex = (n) => `0x${n.toString(16)}`;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
};

export class MockRpc {
  constructor(chain, { url = RPC_URL } = {}) {
    this.url = url;
    this.chain = chain;
    this.mode = 'up'; // 'up' | 'down'
    this.failAfter = null; // when a number: answer that many more requests, then go down (mid-scan fault)
    this.failOnLogs = false; // M11/M15: allow setup RPCs, interrupt the first actual log read
    this.calls = []; // { method, at, mode }
    this.unknownMethods = new Set();
    this.withheldReceipts = new Set(); // fault: hashes whose receipt the provider withholds although it reports inclusion
    this.blockedOrigins = []; // every off-origin request the guard refused
  }

  answer(method, params) {
    const c = this.chain;
    switch (method) {
      case 'eth_chainId':
        return CHAIN_ID_HEX;
      case 'net_version':
        return String(parseInt(CHAIN_ID_HEX, 16));
      case 'eth_blockNumber':
        return hex(c.head);
      case 'eth_getBlockByNumber': {
        const tag = params[0];
        const n = tag === 'earliest' ? 0 : tag === 'latest' || tag === 'pending' || tag === 'safe' || tag === 'finalized' ? c.head : parseInt(tag, 16);
        if (!Number.isInteger(n)) throw Object.assign(new Error('invalid block tag'), { code: -32602 });
        const b = c.blockObject(n);
        // Full transaction objects when asked (audit finding 13).
        return b !== null && params[1] === true ? { ...b, transactions: b.transactions.map((h) => c.txObject(h)) } : b;
      }
      case 'eth_getBlockByHash': {
        const want = String(params[0]).toLowerCase();
        for (let n = c.head; n >= 0 && n > c.head - 10_000; n -= 1) if (c.hashOf(n) === want) return c.blockObject(n);
        return null;
      }
      case 'eth_getTransactionByHash':
        return c.txObject(params[0]);
      case 'eth_getTransactionReceipt': {
        const hash = String(params[0]).toLowerCase();
        if (this.withheldReceipts.has(hash)) {
          this.onWithheldReceipt?.(hash);
          return null;
        }
        return c.receiptObject(params[0]);
      }
      case 'eth_getTransactionCount':
        return hex(c.nonceOf(params[0], params[1]));
      case 'eth_getCode':
        return CODE[String(params[0]).toLowerCase()] ?? '0x';
      case 'eth_getBalance':
        return hex(10n ** 21n);
      case 'eth_gasPrice':
        return hex(1_000_000_000);
      case 'eth_maxPriorityFeePerGas':
        return hex(1_000_000);
      case 'eth_estimateGas': {
        const call = params[0] ?? {};
        if (String(call.to ?? '').toLowerCase() === ROUTER) {
          const sim = routerExecutor({ ...call, data: call.data ?? call.input }, { timestamp: c.clock + 2 });
          if (sim !== null && !Array.isArray(sim) && sim.revert !== undefined) throw Object.assign(new Error(`execution reverted: ${sim.revert}`), { code: 3, data: '0x' });
        }
        return hex(200_000);
      }
      case 'eth_feeHistory':
        return { oldestBlock: hex(c.head), baseFeePerGas: [hex(1_000_000), hex(1_000_000)], gasUsedRatio: [0.5], reward: [[hex(1_000_000)]] };
      case 'eth_getLogs': {
        const f = params[0] ?? {};
        // A real node errors for an unknown blockHash rather than returning nothing (audit finding 13).
        if (f.blockHash !== undefined && c.getLogs({ blockHash: f.blockHash }).length === 0 && ![...Array(c.head + 1).keys()].some((n) => c.hashOf(n) === String(f.blockHash).toLowerCase())) {
          throw Object.assign(new Error('unknown block'), { code: -32000 });
        }
        return c.getLogs(f);
      }
      case 'eth_call': {
        const call = params[0] ?? {};
        const to = String(call.to ?? '').toLowerCase();
        const sel = String(call.data ?? call.input ?? '').slice(0, 10);
        if (to === ROUTER) {
          if (sel === SEL.FEE_BPS) return word((25).toString(16));
          if (sel === SEL.FEE_RECIPIENT) return word(FEE_RECIPIENT);
          if (sel === SEL.ANNOUNCER) return word(ANNOUNCER);
          // A dry run reverts exactly when the contract model would on the next block (audit finding 13: dry runs
          // used to always succeed, so the app's preflight was never exercised).
          const sim = routerExecutor({ ...call, data: call.data ?? call.input }, { timestamp: c.clock + 2 });
          if (sim !== null && !Array.isArray(sim) && sim.revert !== undefined) throw Object.assign(new Error(`execution reverted: ${sim.revert}`), { code: 3, data: '0x' });
          return '0x';
        }
        return '0x';
      }
      default:
        this.unknownMethods.add(method);
        throw Object.assign(new Error(`method ${method} not supported by W5 mock`), { code: -32601 });
    }
  }

  one(body) {
    if (body === null || typeof body !== 'object' || typeof body.method !== 'string') {
      return { jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'invalid request' } }; // audit finding 21
    }
    const call = { method: body.method, at: Date.now(), mode: this.mode };
    if (process.env.W5_RPC_DEBUG === '1') call.params = JSON.stringify(body.params ?? []).slice(0, 200);
    this.calls.push(call);
    try {
      const result = this.answer(body.method, body.params ?? []);
      if (process.env.W5_RPC_DEBUG === '1') call.result = JSON.stringify(result ?? null).slice(0, 160);
      return { jsonrpc: '2.0', id: body.id, result };
    } catch (e) {
      return { jsonrpc: '2.0', id: body.id, error: { code: e.code ?? -32603, message: String(e.message), ...(e.data === undefined ? {} : { data: e.data }) } };
    }
  }

  /**
   * Install the guard and this RPC's route on a browser context. `origin` is the loopback app origin. A second
   * provider on the same context passes `{ guard: false }` so the deny-all guard is registered only once.
   */
  async install(context, origin, { guard = true } = {}) {
    // Registered first, so it runs LAST: anything not handled by a more specific route is refused and recorded.
    if (guard) await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin || ['data:', 'blob:', 'about:'].includes(url.protocol)) return route.continue();
      this.blockedOrigins.push(url.origin);
      return route.abort('blockedbyclient');
    });
    await context.route(`${this.url}/**`, async (route) => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      if (this.failAfter !== null) {
        if (this.failAfter <= 0) {
          this.mode = 'down';
          this.failAfter = null;
        } else this.failAfter -= 1;
      }
      const refuse = () => {
        this.calls.push({ method: '(refused: rpc down)', at: Date.now(), mode: 'down' });
        return route.abort('connectionreset');
      };
      if (this.mode === 'down') return refuse();
      let parsed;
      try {
        parsed = JSON.parse(req.postData() ?? 'null');
      } catch {
        return route.fulfill({ status: 400, headers: CORS, body: 'bad json' });
      }
      if (this.failOnLogs && (Array.isArray(parsed) ? parsed : [parsed]).some((q) => q?.method === 'eth_getLogs')) {
        this.failOnLogs = false;
        this.mode = 'down';
        return refuse();
      }
      const out = Array.isArray(parsed) ? parsed.map((b) => this.one(b)) : this.one(parsed);
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(out) });
    });
  }
}
