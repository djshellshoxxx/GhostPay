import { keccak256, recoverPublicKey, stringToBytes, toHex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import type { Hex } from '../util.js';

export const RAILGUN_REQUEST_DOMAIN = 'GhostPay.RailgunRequest.v1\0';

export interface RailgunRequestBody {
  readonly v: 1;
  readonly invoiceDigest: Hex;
  readonly chainId: number;
  readonly token: Hex;
  readonly amount: string;
  readonly railgunAddress: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly signer: string;
}
export interface SignedRailgunRequest extends RailgunRequestBody {
  readonly signature: string;
}

const compressed = (publicKey: Hex): string => (parseInt(publicKey.slice(-1), 16) % 2 === 0 ? '02' : '03') + publicKey.slice(4, 68);

const bodyText = (r: RailgunRequestBody): string =>
  JSON.stringify({
    v: r.v, invoiceDigest: r.invoiceDigest, chainId: r.chainId, token: r.token, amount: r.amount, railgunAddress: r.railgunAddress,
    issuedAt: r.issuedAt, expiresAt: r.expiresAt, signer: r.signer,
  });

export const railgunRequestDigest = (r: RailgunRequestBody): Hex => keccak256(stringToBytes(RAILGUN_REQUEST_DOMAIN + bodyText(r)));

export async function signRailgunRequest(body: Omit<RailgunRequestBody, 'v' | 'signer'>, signingKey: Uint8Array): Promise<SignedRailgunRequest> {
  const privateKey = toHex(signingKey);
  const full: RailgunRequestBody = { v: 1, ...body, signer: compressed(privateKeyToAccount(privateKey).publicKey) };
  const { r, s } = await sign({ hash: railgunRequestDigest(full), privateKey });
  return { ...full, signature: r.slice(2) + s.slice(2) };
}

export const encodeRailgunRequest = (r: SignedRailgunRequest): string => `${bodyText(r).slice(0, -1)},"signature":"${r.signature}"}`;

export async function decodeRailgunRequest(text: string): Promise<SignedRailgunRequest> {
  const r = JSON.parse(text) as SignedRailgunRequest;
  const signature = { r: `0x${r.signature.slice(0, 64)}`, s: `0x${r.signature.slice(64)}` } as const;
  for (const yParity of [0, 1]) {
    if (compressed(await recoverPublicKey({ hash: railgunRequestDigest(r), signature: { ...signature, yParity } })) === r.signer) return r;
  }
  throw new Error('signature');
}
