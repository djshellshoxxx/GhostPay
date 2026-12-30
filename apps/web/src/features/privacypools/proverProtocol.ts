/** Messages between the page and the prover worker. Note secrets travel in `input`; the worker lives for one job. */
export type ProverOp = 'proveWithdrawal' | 'verifyWithdrawal' | 'proveRagequit' | 'verifyRagequit';

export interface ProverJob {
  readonly op: ProverOp;
  readonly input: unknown;
  /** Already checked against the pinned digests, so the worker never fetches. */
  readonly artifacts: Readonly<Record<string, Uint8Array>>;
}

/** Failures carry no detail: SDK errors can embed note secrets. */
export type ProverReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false };
