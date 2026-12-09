/** Real proof-generation regression: pending artifact loading must not change a reviewed witness. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSnarkjsEngine, prove, terminateProver, verify, type ProverArtifacts } from '@ghostpay/pool-prover';
import { HAVE_WASM, HAVE_ZKEY, SKIP_NOTE, art } from './circuit.testutil.js';

interface Fixture {
  readonly pubSignals: readonly string[];
  readonly input: Record<string, string | string[]>;
}
const fixture = JSON.parse(readFileSync(new URL('../fixtures/withdraw-noasp-full.json', import.meta.url), 'utf8')) as Fixture;
const vkey: unknown = JSON.parse(readFileSync(new URL('../vkeys/withdraw32.vkey.json', import.meta.url), 'utf8'));

if (!HAVE_WASM || !HAVE_ZKEY) console.warn(SKIP_NOTE);

afterAll(terminateProver);

describe.skipIf(!HAVE_WASM || !HAVE_ZKEY)('real prover retains its original witness before asynchronous artifact loading', () => {
  const bytes = new Map<string, Uint8Array>();
  let artifacts!: ProverArtifacts;

  beforeAll(() => {
    const wasmBytes = new Uint8Array(readFileSync(art.withdrawWasm));
    const zkeyBytes = new Uint8Array(readFileSync(art.withdrawZkey));
    bytes.set(art.withdrawWasm, wasmBytes);
    bytes.set(art.withdrawZkey, zkeyBytes);
    const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
    artifacts = {
      wasmUrl: art.withdrawWasm,
      zkeyUrl: art.withdrawZkey,
      sha256: { wasm: sha(wasmBytes), zkey: sha(zkeyBytes) },
      label: 'INSECURE-LOCAL',
    };
  });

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
