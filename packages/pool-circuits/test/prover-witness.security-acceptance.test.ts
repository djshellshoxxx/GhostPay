/** Real proof-generation regression: pending artifact loading must not change a reviewed witness. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createSnarkjsEngine, prove, terminateProver, verify, type ProverArtifacts } from '@ghostpay/pool-prover';

interface Fixture {
  readonly pubSignals: readonly string[];
  readonly input: Record<string, string | string[]>;
}
const fixture = JSON.parse(readFileSync(new URL('../fixtures/withdraw-noasp-full.json', import.meta.url), 'utf8')) as Fixture;
const vkey: unknown = JSON.parse(readFileSync(new URL('../vkeys/withdraw32.vkey.json', import.meta.url), 'utf8'));
// Required acceptance: missing artifacts fail, rather than silently skipping proof generation.
const wasmUrl = fileURLToPath(new URL('../build/withdraw32_js/withdraw32.wasm', import.meta.url));
const zkeyUrl = fileURLToPath(new URL('../build/withdraw32_final.zkey', import.meta.url));
const bytes = new Map([
  [wasmUrl, new Uint8Array(readFileSync(wasmUrl))],
  [zkeyUrl, new Uint8Array(readFileSync(zkeyUrl))],
]);
const sha = (path: string) => createHash('sha256').update(bytes.get(path)!).digest('hex');
const artifacts: ProverArtifacts = {
  wasmUrl, zkeyUrl, sha256: { wasm: sha(wasmUrl), zkey: sha(zkeyUrl) }, label: 'INSECURE-LOCAL',
};

afterAll(terminateProver);

describe('real prover retains its original witness before asynchronous artifact loading', () => {
  const mutations: readonly { name: string; mutate: (inputs: Fixture['input']) => void; bindExpected: boolean }[] = [
    { name: 'unchanged positive control', mutate: () => undefined, bindExpected: true },
    { name: 'public context replacement without caller-supplied expected signals', mutate: inputs => {
      inputs['context'] = (BigInt(inputs['context'] as string) + 1n).toString();
    }, bindExpected: false },
    { name: 'nested state authentication path mutation', mutate: inputs => {
      const siblings = inputs['stateSiblings'] as string[];
      siblings[0] = (BigInt(siblings[0]!) + 1n).toString();
    }, bindExpected: true },
  ];

  it.each(mutations)('$name', async ({ mutate, bindExpected }) => {
    const inputs = structuredClone(fixture.input);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const pending = prove({ kind: 'withdraw', chainId: 31337, inputs, artifacts,
      ...(bindExpected ? { expectedSignals: fixture.pubSignals } : {}),
    }, {
      engine: createSnarkjsEngine(true),
      loader: async path => {
        await barrier;
        const artifact = bytes.get(path);
        if (artifact === undefined) throw new Error('Unexpected local artifact');
        return artifact;
      },
    });
    mutate(inputs);
    release();
    const result = await pending;
    expect(result.publicSignals).toEqual(fixture.pubSignals);
    expect(await verify('withdraw', vkey, result.proof, result.publicSignals)).toBe(true);
  });
});
