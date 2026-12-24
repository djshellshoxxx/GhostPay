import { ChainAdapterError, type Address, type RpcClient } from '@ghostpay/chain-adapters';
import { isAddress } from 'viem';
import { requireConfig } from './errors.js';
import type { Finding, Probe } from './types.js';
import { HEXDATA, clientsFor, errTag, ethCall, mk, padAddress, selector, wordToBigint } from './util.js';

/** Options for {@link createW2Probe}. */
export interface W2Options {
  /** Allowlisted tokens per chain id (configured addresses). */
  readonly tokensByChain: Readonly<Record<number, readonly Address[]>>;
}

async function checkClient(rpc: RpcClient, chainId: number, who: Address, tokens: readonly Address[]): Promise<Finding[]> {
  try {
    await rpc.blockNumber();
  } catch (e) {
    return [mk('W2', 'warn', who, `endpoint unreachable (${errTag(e)})`, chainId)];
  }
  const out: Finding[] = [];
  for (const token of tokens) {
    const flags: readonly [string, string][] = [
      ['isBlacklisted', `${selector('isBlacklisted(address)')}${padAddress(who)}`],
      ['paused', selector('paused()')],
    ];
    for (const [name, data] of flags) {
      let word: string;
      try {
        word = await ethCall(rpc, token, data);
      } catch (e) {
        // Only a positively identified plain EVM revert means the token lacks this getter.
        // Transport, timeout, out-of-gas/opcode halts, and malformed answers fail closed as warn.
        if (e instanceof ChainAdapterError && e.executionReverted) continue;
        const halted = e instanceof ChainAdapterError && e.reverted ? ', halted' : '';
        out.push(mk('W2', 'warn', token, `${name}() check failed (${errTag(e)}${halted})`, chainId));
        continue;
      }
      const val = wordToBigint(word);
      if (val === 1n) {
        out.push(mk('W2', 'page', token, `${name}() is true for the fee recipient path`, chainId));
      } else if (val !== 0n) {
        out.push(mk('W2', 'warn', token, `${name}() returned malformed boolean`, chainId));
      }
    }
  }
  try {
    const res = await rpc.request('eth_call', [{ to: who, value: '0x0' }, 'latest']);
    if (typeof res !== 'string' || !HEXDATA.test(res)) {
      out.push(mk('W2', 'warn', who, 'zero-value native send returned malformed hex', chainId));
    }
  } catch (e) {
    if (e instanceof ChainAdapterError && e.reverted) {
      out.push(mk('W2', 'page', who, `zero-value native send to the fee recipient fails (${errTag(e)})`, chainId));
    } else {
      out.push(mk('W2', 'warn', who, `zero-value native send check failed (${errTag(e)})`, chainId));
    }
  }
  return out;
}

/**
 * W2 fee recipient health: token `isBlacklisted(recipient)` / `paused()` where exposed, plus a zero-value
 * native `eth_call` to the recipient (a recipient that reverts on plain sends bricks the native router path, M-01).
 *
 * @remarks Only a clean EVM execution revert (`ChainAdapterError.executionReverted`) is treated as an
 * unimplemented getter. Transport errors, timeouts, halts (out-of-gas/invalid opcode), and malformed
 * boolean returns fail closed as `warn`. Checks all configured RPC clients per chain.
 * @security Read-only. Findings are keyed by configured token or recipient addresses.
 */
export function createW2Probe(opts: W2Options): Probe {
  for (const [cid, list] of Object.entries(opts.tokensByChain)) {
    requireConfig(/^(?:0|[1-9][0-9]*)$/.test(cid), 'tokensByChain');
    for (const token of list) requireConfig(isAddress(token, { strict: false }), 'tokensByChain');
  }
  return {
    id: 'W2',
    async run(ctx) {
      const out: Finding[] = [];
      for (const m of ctx.manifests) {
        const who = m.feeRecipient;
        if (!isAddress(who, { strict: false })) {
          out.push(mk('W2', 'warn', 'monitor', 'manifest feeRecipient is invalid', m.chainId));
          continue;
        }
        const cs = clientsFor(ctx.rpcs, m.chainId);
        if (cs.length === 0) {
          out.push(mk('W2', 'warn', who, 'no RPC client configured for this chain', m.chainId));
          continue;
        }
        const key = String(m.chainId);
        const tokens = Object.hasOwn(opts.tokensByChain, key) ? (opts.tokensByChain[m.chainId] ?? []) : [];
        const perClient = await Promise.all(cs.map((rpc) => checkClient(rpc, m.chainId, who, tokens)));
        const chainFindings: Finding[] = [];
        const seen = new Set<string>();
        for (const f of perClient.flat()) {
          const dedupeKey = JSON.stringify([f.severity, f.subject, f.detail]);
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          chainFindings.push(f);
        }
        if (chainFindings.length > 0) out.push(...chainFindings);
        else out.push(mk('W2', 'info', who, 'fee recipient accepts native and allowlisted tokens', m.chainId));
      }
      return out;
    },
  };
}
