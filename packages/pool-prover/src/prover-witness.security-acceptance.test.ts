import { describe, expect, it } from 'vitest';
import { prove, type ProverArtifacts } from './prover.js';

const artifacts: ProverArtifacts = {
  wasmUrl: 'https://unused.example.test/circuit.wasm', zkeyUrl: 'https://unused.example.test/circuit.zkey',
  sha256: { wasm: '0'.repeat(64), zkey: '0'.repeat(64) }, label: 'INSECURE-LOCAL',
};

describe('witness capture failures are bounded before loading or proving', () => {
  const malformed: readonly { name: string; inputs: () => Record<string, unknown> }[] = [
    { name: 'uncloneable nested function', inputs: () => ({ nested: { secret: () => 'private-marker' } }) },
    { name: 'throwing nested accessor', inputs: () => ({ nested: { get secret() { throw new Error('private-marker'); } } }) },
    { name: 'shared memory cannot form an owned witness', inputs: () => ({ nested: [new Uint8Array(new SharedArrayBuffer(8))] }) },
    { name: 'null witness', inputs: () => null as unknown as Record<string, unknown> },
  ];

  it.each(malformed)('$name', async ({ inputs }) => {
    let loads = 0;
    const pending = prove({ kind: 'withdraw', chainId: 31337, inputs: inputs(), artifacts }, {
      loader: () => { loads++; return Promise.reject(new Error('Artifact loading must not start')); },
    });
    await expect(pending).rejects.toMatchObject({
      code: 'BAD_REQUEST', message: 'could not capture witness inputs',
    });
    expect(loads).toBe(0);
  });
});
