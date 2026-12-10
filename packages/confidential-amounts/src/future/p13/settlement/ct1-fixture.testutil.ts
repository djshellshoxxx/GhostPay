/**
 * Typed access to the real CT-1 fhEVM-mock fixtures (chain 31337) for settlement tests.
 * Source: fixtures/ct1-mock-v1.json, produced by docs/agent-results/p13-cv/tools/gen-ct1-fixtures.cts.
 * Mock signer keys and mock contract addresses only; nothing here refers to a live deployment. Test use only.
 */
import { readFileSync } from 'node:fs';
import type { ReceiptView, SettlementPinsV1, TxView } from './model.js';

/** One fixture payment exactly as recorded from the mock chain. */
export interface Ct1FixturePayment {
  readonly label:
    | 'seller-pays-1e6'
    | 'payer-pays-net-1e6'
    | 'fee-boundary-400'
    | 'zero-fee-399'
    | 'silent-zero-insufficient'
    | 'second-payer'
    | 'other-router-token';
  readonly gross: string;
  readonly payer: string;
  readonly stealth: string;
  readonly amountHandle: string;
  readonly inputProof: string;
  readonly deadline: string;
  readonly maxBufferWei: string;
  readonly ephemeralPubKey: string;
  readonly viewTag: string;
  readonly tx: TxView & { readonly nonce: number };
  readonly receipt: ReceiptView;
  /** Handles read from the token after the call: `transferred` = t, `netSent` = h. */
  readonly handles: { readonly transferred: string; readonly netSent: string };
  /** Mock user-decrypt results (decimal strings). */
  readonly decrypted: { readonly payerTransferred: string; readonly payerNetSent: string; readonly stealthNetSent: string };
}

/** Deployment addresses; index 0 is the primary deployment, index 1 is used only by `other-router-token`. */
export interface Ct1FixtureDeployment {
  readonly router: string;
  readonly token: string;
  readonly announcer: string;
  readonly feeRecipient: string;
}

interface Ct1FixtureFile {
  readonly schema: 'ghostpay.p13cv.ct1-mock-fixtures/v1';
  readonly chainId: 31337;
  readonly pins: {
    readonly executor: string;
    readonly inputVerifier: string;
    readonly coprocessorSigners: readonly string[];
    readonly threshold: number;
    readonly eip712Domain: { readonly name: 'InputVerification'; readonly version: '1'; readonly chainId: number; readonly verifyingContract: string };
  };
  readonly deployments: readonly Ct1FixtureDeployment[];
  readonly payments: readonly Ct1FixturePayment[];
}

let cached: Ct1FixtureFile | undefined;

/** Fresh deep copy of the whole fixture file (tests may mutate the result freely). */
export function ct1Fixture(): Ct1FixtureFile {
  cached ??= JSON.parse(readFileSync(new URL('./fixtures/ct1-mock-v1.json', import.meta.url), 'utf8')) as Ct1FixtureFile;
  return structuredClone(cached);
}

/** Fresh deep copy of one payment by label. */
export function ct1Payment(label: Ct1FixturePayment['label']): Ct1FixturePayment {
  const p = ct1Fixture().payments.find((x) => x.label === label);
  if (p === undefined) throw new Error(`unknown fixture payment ${label}`);
  return p;
}

/** Deployment index a payment belongs to. */
export function deploymentIndexOf(label: Ct1FixturePayment['label']): 0 | 1 {
  return label === 'other-router-token' ? 1 : 0;
}

/**
 * Reviewed-pin object for a fixture deployment. `executor` and `inputVerification` can be dropped to exercise the
 * `unpinned` paths.
 */
export function ct1Pins(
  deployment: 0 | 1 = 0,
  opts: { readonly executor?: boolean; readonly inputVerification?: boolean } = {},
): SettlementPinsV1 {
  const f = ct1Fixture();
  const d = f.deployments[deployment];
  if (d === undefined) throw new Error('unknown deployment');
  return {
    schema: 'ghostpay.p13.settlement-pins/v1',
    chainId: f.chainId,
    router: d.router,
    token: d.token,
    announcer: d.announcer,
    feeRecipient: d.feeRecipient,
    executor: opts.executor === false ? null : f.pins.executor,
    acl: null,
    inputVerification:
      opts.inputVerification === false
        ? null
        : {
            domain: { ...f.pins.eip712Domain },
            signers: [...f.pins.coprocessorSigners],
            threshold: f.pins.threshold,
            source: { kind: 'fhevm-mock-fixture', blockNumber: 0 },
          },
    provenance: 'fhevm-mock-fixture',
  };
}

/** Hex string (with `0x`) to fresh bytes; test helper. */
export function hexBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
