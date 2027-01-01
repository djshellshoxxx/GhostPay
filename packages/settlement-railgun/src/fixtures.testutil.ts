import { readFileSync } from 'node:fs';

/** Typed view of `fixtures/anvil-capture.json` (see scripts/capture-fixtures.mjs). All values are synthetic. */
export interface CapturedOutput {
  readonly index: number;
  readonly random: string;
  readonly value: string;
  readonly receiverMasterPublicKey: string;
  readonly notePublicKey: string;
  readonly tokenHash: string;
  readonly commitment: string;
}
export interface CapturedTx {
  readonly to: string;
  readonly data: `0x${string}`;
  readonly value: string;
  readonly gasLimit: string;
  readonly maxFeePerGas: string;
  readonly maxPriorityFeePerGas: string;
  readonly type: number;
}
export interface CapturedReceipt {
  readonly transactionHash: `0x${string}`;
  readonly status: number;
  readonly to: string;
  readonly from: string;
  readonly blockNumber: number;
  readonly blockHash: `0x${string}`;
  readonly gasUsed: string;
  readonly logs: readonly { readonly address: string; readonly topics: readonly `0x${string}`[]; readonly data: `0x${string}`; readonly logIndex: number }[];
}
export interface CapturedSnark {
  readonly proof: { readonly pi_a: string[]; readonly pi_b: string[][]; readonly pi_c: string[] };
  readonly publicSignals: readonly string[];
  readonly boundParamsHash: string;
  readonly verified: boolean;
}
export interface CapturedSpend {
  readonly amount: string;
  readonly transaction: CapturedTx;
  readonly gasEstimate: string;
  readonly nullifiers: readonly `0x${string}`[];
  readonly snarkjs: CapturedSnark;
  readonly outputs: readonly CapturedOutput[];
  readonly receipt: CapturedReceipt;
}
export interface AnvilCapture {
  readonly chainId: 31337;
  readonly deployment: {
    readonly proxy: string; readonly implementation: string; readonly proxyCodeHash: `0x${string}`; readonly implementationCodeHash: `0x${string}`;
    readonly implementationSlotRaw: `0x${string}`; readonly pausedSlotRaw: `0x${string}`; readonly shieldFeeBps: string; readonly unshieldFeeBps: string;
  };
  readonly token: { readonly address: string; readonly decimals: number; readonly symbol: string };
  readonly wallets: { readonly payer: { readonly railgunAddress: string; readonly masterPublicKey: string }; readonly payee: { readonly railgunAddress: string; readonly masterPublicKey: string } };
  readonly eoas: { readonly payer: string; readonly submitter: string; readonly exit: string };
  readonly vkey01x02: Record<string, unknown>;
  readonly onchainVkey01x02: {
    readonly alpha1: { x: string; y: string }; readonly beta2: { x: string[]; y: string[] }; readonly gamma2: { x: string[]; y: string[] };
    readonly delta2: { x: string[]; y: string[] }; readonly ic: readonly { x: string; y: string }[]; readonly artifactsIPFSHash: string;
  };
  readonly shield: { readonly amount: string; readonly transaction: CapturedTx; readonly random: string; readonly recipientMasterPublicKey: string; readonly receipt: CapturedReceipt };
  readonly transfer: CapturedSpend & { readonly merkleRootAtSubmit: string };
  readonly unshield: CapturedSpend & { readonly to: string; readonly unshieldCommitment: string };
}

export const CAPTURE: AnvilCapture = JSON.parse(readFileSync(new URL('./fixtures/anvil-capture.json', import.meta.url), 'utf8')) as AnvilCapture;
