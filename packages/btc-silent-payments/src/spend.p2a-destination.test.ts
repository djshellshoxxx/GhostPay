import { Address, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import { describe, expect, it } from 'vitest';
import { toHex } from './ecc.js';
import { SilentPaymentError } from './errors.js';
import { fakeTxid, p2wpkhInput } from './fixtures.testutil.js';
import { generateSilentPaymentKeys } from './keys.js';
import { createLabelTable, silentPaymentAddress } from './labels.js';
import { computeTransactionTweak, scanOutputsForTweak } from './receiver.js';
import { seededRng } from './rng.testutil.js';
import { createSilentPaymentOutputs } from './sender.js';
import { buildSpendTransaction, previewSweep, type SpendableOutput } from './spend.js';

// Pay-to-Anchor (BIP-433 style, witness v1 program 0x4e73): anyone can spend it with an empty witness.
const P2A_TESTNET = 'tb1pfees9rn5nz';
const P2A_MAINNET = 'bc1pfeessrawgf';

const wallet = generateSilentPaymentKeys(seededRng('zz-p2a-wallet'));

function code(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return e instanceof SilentPaymentError ? e.code : 'OTHER';
  }
  return 'NO_THROW';
}

/** One detected silent-payment output owned by `wallet`. */
function received(amountSats: bigint): SpendableOutput {
  const t = p2wpkhInput('zz-p2a');
  const outs = createSilentPaymentOutputs({
    inputs: [t.key],
    outpoints: [{ txid: t.input.txid, vout: t.input.vout }],
    recipients: [silentPaymentAddress(wallet, 'mainnet')],
    network: 'mainnet',
  });
  const tw = computeTransactionTweak([t.input]);
  if (tw === null) throw new Error('ineligible');
  const found = scanOutputsForTweak(
    { scanSecret: wallet.scanSecret, spendPublicKey: wallet.spendPublicKey, labels: createLabelTable(wallet.scanSecret) },
    tw.tweak,
    outs.map((o) => o.xOnlyPublicKey),
  );
  const f = found[0];
  if (f === undefined) throw new Error('not detected');
  return { txid: fakeTxid('zz-p2a-fund'), vout: 0, amountSats, xOnlyPublicKey: f.xOnlyPublicKey, spendTweak: f.spendTweak };
}

describe('anyone-can-spend destinations are refused', () => {
  it('the literal addresses really are P2A for @scure/btc-signer', () => {
    expect(Address(TEST_NETWORK).decode(P2A_TESTNET).type).toBe('p2a');
    expect(Address(NETWORK).decode(P2A_MAINNET).type).toBe('p2a');
  });

  it('previewSweep rejects a P2A destination (testnet and mainnet)', () => {
    expect(
      code(() => previewSweep({ inputAmountsSats: [250_000n], address: P2A_TESTNET, feeRate: 1, network: 'testnet' })),
    ).toBe('INVALID_ADDRESS');
    expect(
      code(() => previewSweep({ inputAmountsSats: [250_000n], address: P2A_MAINNET, feeRate: 1, network: 'mainnet' })),
    ).toBe('INVALID_ADDRESS');
  });

  it('buildSpendTransaction refuses to sweep the whole balance into a P2A output', () => {
    const outputs = [received(250_000n)];
    let observed = 'none';
    const c = code(() => {
      const r = buildSpendTransaction({
        outputs,
        spendSecret: wallet.spendSecret,
        destinations: [{ address: P2A_TESTNET }],
        feeRate: 1,
        network: 'testnet',
      });
      observed = toHex(r.rawTx);
    });
    // While the bug exists the signed transaction carries one output `51024e73` (OP_1 <4e73>) with all the value.
    expect({ code: c, rawTxContainsP2A: observed.includes('0451024e73') }).toEqual({
      code: 'INVALID_ADDRESS',
      rawTxContainsP2A: false,
    });
  });
});
