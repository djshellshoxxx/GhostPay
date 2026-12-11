import type { Address, Hex } from 'viem';
import { NOT_PROTECTED_KEYS } from '../copy.js';
import { assertAmount, encodeConfidentialTransfer, encodeFinalizeUnwrap, encodePayConfidential, encodeSetOperator, encodeUnwrap } from '../calldata.js';
import { assertCtChain, parseAddress } from '../manifest.js';
import { assertHandle } from '../metadata.js';
import type { ConfidentialBackend, CtBackendInfo, CtEncryptedInput, CtPayParams, CtTx, StealthSigner } from '../types.js';
import { CleartextLedger } from './ledger.js';

const ID = 'ctm-cleartext';

/** Static description of CT-M. */
export const CTM_INFO: CtBackendInfo = {
  id: ID,
  chains: [31337],
  trust: 'none',
  maturity: 'test-double',
  licence: 'UNLICENSED (this repository)',
  relayerOrigin: null,
  whatItHides: [],
  whatItDoesNotHide: ['CT_M_NO_PRIVACY', ...NOT_PROTECTED_KEYS],
};

/**
 * CT-M backend: same calldata and semantics as CT-1, executed against an in-memory
 * {@link CleartextLedger} instead of fhEVM. For local development and CI only.
 * @security NO PRIVACY. Refuses every chain except 31337. Never shown in a production UI.
 */
export class CleartextBackend implements ConfidentialBackend {
  public readonly info: CtBackendInfo = CTM_INFO;

  /** @param ledger The simulated chain state shared with the test harness. */
  public constructor(public readonly ledger: CleartextLedger) {}

  /** @inheritdoc */
  public encryptAmount(p: { chainId: number; contract: Address; user: Address; amount: bigint }): Promise<CtEncryptedInput> {
    try {
      const { chainId, contract, user, amount } = p;
      assertCtChain(chainId, ID);
      assertAmount(amount, 'amount', true);
      const { handle, inputProof } = this.ledger.registerInput(parseAddress(user, 'user'), parseAddress(contract, 'contract'), amount);
      return Promise.resolve({ handle, inputProof });
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }

  /** @inheritdoc */
  public async buildPayCalldata(p: CtPayParams): Promise<CtTx> {
    const input: CtPayParams = {
      chainId: p.chainId,
      router: p.router,
      token: p.token,
      stealth: p.stealth,
      gross: p.gross,
      deadline: p.deadline,
      bufferWei: p.bufferWei,
      ephemeralPubKey: p.ephemeralPubKey,
      viewTag: p.viewTag,
      payer: p.payer,
    };
    assertCtChain(input.chainId, ID);
    const enc = await this.encryptAmount({ chainId: input.chainId, contract: input.router, user: input.payer, amount: input.gross });
    return encodePayConfidential(input, { handle: enc.handle, inputProof: enc.inputProof });
  }

  /** @inheritdoc */
  public buildSetOperator(p: { chainId: number; token: Address; operator: Address; until: number; nowSec: number }): CtTx {
    const { chainId, token, operator, until, nowSec } = p;
    assertCtChain(chainId, ID);
    return encodeSetOperator({ token, operator, until, nowSec });
  }

  /** @inheritdoc */
  public async userDecrypt(p: { chainId: number; contract: Address; handle: Hex; signer: StealthSigner }): Promise<bigint> {
    const { chainId, contract: rawContract, handle, signer } = p;
    assertCtChain(chainId, ID);
    assertHandle(handle, 'handle', true);
    const contract = parseAddress(rawContract, 'contract');
    const address = parseAddress(signer.address, 'signer');
    if (BigInt(handle) === 0n) return 0n;
    // Exercise the same scoped-key path as the real backend so key handling is covered in tests.
    return signer.withKey(() => Promise.resolve(this.ledger.userDecrypt(handle, address, contract)));
  }

  /** @inheritdoc */
  public buildConfidentialTransfer(p: { chainId: number; token: Address; to: Address; amountHandle: Hex }): CtTx {
    const { chainId, token, to, amountHandle } = p;
    assertCtChain(chainId, ID);
    return encodeConfidentialTransfer({ token, to, amountHandle });
  }

  /** @inheritdoc */
  public buildUnwrap(p: { chainId: number; token: Address; from: Address; to: Address; amountHandle: Hex }): CtTx {
    const { chainId, token, from, to, amountHandle } = p;
    assertCtChain(chainId, ID);
    return encodeUnwrap({ token, from, to, amountHandle });
  }

  /** @inheritdoc */
  public finalizeUnwrap(p: { chainId: number; token: Address; requestId: Hex }): Promise<CtTx> {
    try {
      const { chainId, token, requestId } = p;
      assertCtChain(chainId, ID);
      assertHandle(requestId, 'requestId');
      const { cleartext, proof } = this.ledger.publicDecrypt(requestId);
      return Promise.resolve(encodeFinalizeUnwrap({ token, requestId, cleartext, decryptionProof: proof }));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
}
