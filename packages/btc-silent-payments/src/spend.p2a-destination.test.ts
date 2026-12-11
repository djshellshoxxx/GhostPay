import { Address, NETWORK, OutScript, TEST_NETWORK, Transaction } from '@scure/btc-signer';
import { describe, expect, it } from 'vitest';
import { p2wpkhInput } from './fixtures.testutil.js';
import { generateSilentPaymentKeys } from './keys.js';
import { silentPaymentAddress } from './labels.js';
import { computeTransactionTweak, scanOutputsForTweak, type FoundOutput } from './receiver.js';
import { seededRng } from './rng.testutil.js';
import { createSilentPaymentOutputs } from './sender.js';
import {
  SoftwareSilentPaymentSigner,
  buildSpendTransaction,
  buildSpendTransactionWithSigner,
  previewSweep,
  type SpendableOutput,
} from './spend.js';
import { SilentPaymentError } from './errors.js';

function expectInvalidAddress(fn: () => unknown, context?: string): void {
  try {
    fn();
  } catch (err) {
    expect(err, context).toBeInstanceOf(SilentPaymentError);
    expect((err as SilentPaymentError).code, context).toBe('INVALID_ADDRESS');
    return;
  }
  expect.unreachable(`${context ?? 'call'} should throw INVALID_ADDRESS`);
}

const P2A_SCRIPT = Uint8Array.of(0x51, 0x02, 0x4e, 0x73);
const REGTEST_NET = { ...TEST_NETWORK, bech32: 'bcrt' };

const MAINNET_P2A = Address(NETWORK).encode({ type: 'p2a', script: P2A_SCRIPT });
const TESTNET_P2A = Address(TEST_NETWORK).encode({ type: 'p2a', script: P2A_SCRIPT });
const REGTEST_P2A = Address(REGTEST_NET).encode({ type: 'p2a', script: P2A_SCRIPT });

const wallet = generateSilentPaymentKeys(seededRng('p2a-spend-wallet'));
const SPENDABLE_MAINNET = Address(NETWORK).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(5) });
const SPENDABLE_TESTNET = Address(TEST_NETWORK).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(6) });

function receive(network: 'mainnet' | 'testnet', seed: string, amountSats: bigint): SpendableOutput {
  const t = p2wpkhInput(seed);
  const addr = silentPaymentAddress(wallet, network);
  const outs = createSilentPaymentOutputs({
    inputs: [t.key],
    outpoints: [{ txid: t.input.txid, vout: t.input.vout }],
    recipients: [addr],
    network,
  });
  const tw = computeTransactionTweak([t.input]);
  if (tw === null) throw new Error('ineligible');
  const found = scanOutputsForTweak(
    { scanSecret: wallet.scanSecret, spendPublicKey: wallet.spendPublicKey },
    tw.tweak,
    outs.map((o) => o.xOnlyPublicKey),
  );
  const f = found[0] as FoundOutput;
  return {
    txid: `${t.input.txid.slice(0, 62)}aa`,
    vout: 0,
    amountSats,
    xOnlyPublicKey: f.xOnlyPublicKey,
    spendTweak: f.spendTweak,
  };
}

describe('spend P2A (anyone-can-spend Pay-to-Anchor) refusal', () => {
  it('refuses P2A addresses in previewSweep across mainnet, testnet, and regtest', () => {
    for (const [label, address, network, regtest] of [
      ['mainnet', MAINNET_P2A, 'mainnet', false],
      ['mainnet uppercase', MAINNET_P2A.toUpperCase(), 'mainnet', false],
      ['testnet', TESTNET_P2A, 'testnet', false],
      ['testnet uppercase', TESTNET_P2A.toUpperCase(), 'testnet', false],
      ['regtest', REGTEST_P2A, 'testnet', true],
      ['regtest uppercase', REGTEST_P2A.toUpperCase(), 'testnet', true],
    ] as const) {
      expectInvalidAddress(
        () => previewSweep({ inputAmountsSats: [100_000n], address, feeRate: 2, network, regtest }),
        `previewSweep should reject ${label} P2A address ${address}`,
      );
    }
  });

  it('refuses P2A addresses as sweep destination or changeAddress in buildSpendTransaction', () => {
    const outMain = receive('mainnet', 'p2a-main', 100_000n);
    const outTest = receive('testnet', 'p2a-test', 100_000n);

    expectInvalidAddress(() =>
      buildSpendTransaction({
        outputs: [outMain],
        spendSecret: wallet.spendSecret,
        destinations: [{ address: MAINNET_P2A }],
        feeRate: 2,
        network: 'mainnet',
      }),
    );

    expectInvalidAddress(() =>
      buildSpendTransaction({
        outputs: [outMain],
        spendSecret: wallet.spendSecret,
        destinations: [{ address: SPENDABLE_MAINNET, amountSats: 20_000n }],
        changeAddress: MAINNET_P2A,
        feeRate: 2,
        network: 'mainnet',
      }),
    );

    expectInvalidAddress(() =>
      buildSpendTransaction({
        outputs: [outTest],
        spendSecret: wallet.spendSecret,
        destinations: [{ address: TESTNET_P2A }],
        feeRate: 2,
        network: 'testnet',
      }),
    );

    expectInvalidAddress(() =>
      buildSpendTransaction({
        outputs: [outTest],
        spendSecret: wallet.spendSecret,
        destinations: [{ address: REGTEST_P2A }],
        feeRate: 2,
        network: 'testnet',
        regtest: true,
      }),
    );

    // Spendable standard addresses remain accepted cleanly.
    const valid = buildSpendTransaction({
      outputs: [outTest],
      spendSecret: wallet.spendSecret,
      destinations: [{ address: SPENDABLE_TESTNET }],
      feeRate: 2,
      network: 'testnet',
    });
    expect(valid.rawTx.length).toBeGreaterThan(0);
  });

  it('refuses P2A destination in buildSpendTransactionWithSigner and raw P2A PSBT outputs in SoftwareSilentPaymentSigner.signSpend', async () => {
    const outTest = receive('testnet', 'p2a-signer', 100_000n);
    let confirmCalled = false;
    const signer = new SoftwareSilentPaymentSigner(wallet.spendSecret, {
      confirm: () => {
        confirmCalled = true;
        return true;
      },
    });

    await expect(
      buildSpendTransactionWithSigner(
        {
          outputs: [outTest],
          destinations: [{ address: TESTNET_P2A }],
          feeRate: 2,
          network: 'testnet',
        },
        signer,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ADDRESS' });

    // Hostile host crafting a raw PSBT directly with a P2A output must also be refused by signSpend before confirm runs.
    const hostileTx = new Transaction({ allowUnknownOutputs: true });
    hostileTx.addInput({
      txid: outTest.txid,
      index: outTest.vout,
      witnessUtxo: {
        amount: outTest.amountSats,
        script: OutScript.encode({ type: 'tr', pubkey: outTest.xOnlyPublicKey }),
      },
    });
    hostileTx.addOutput({ script: P2A_SCRIPT, amount: 90_000n });

    await expect(
      signer.signSpend({
        psbt: hostileTx.toPSBT(),
        inputs: [
          {
            txid: outTest.txid,
            vout: outTest.vout,
            amountSats: outTest.amountSats,
            xOnlyPublicKey: outTest.xOnlyPublicKey,
            spendTweak: outTest.spendTweak,
          },
        ],
        silentPaymentOutputs: [],
        network: 'testnet',
      }),
    ).rejects.toMatchObject({ code: 'SIGNER_REFUSED' });
    expect(confirmCalled).toBe(false);
  });
});
