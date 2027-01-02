import { findToken } from '@ghostpay/chain-adapters';

/** Static, isolated review build. No URL, wallet, saved setting or manifest can qualify a payment. */
export function inSepoliaReview(): boolean {
  return import.meta.env.MODE === 'sepolia-review';
}

// The reviewed registry row is a candidate only. Never infer qualification from a match.
export function matchesSepoliaCandidate(chainId: number, token: string): boolean {
  const address = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
  if (chainId !== 11155111 || token.toLowerCase() !== address.toLowerCase()) return false;
  const row = findToken(chainId, address);
  return row?.chainId === chainId && row.address === address && row.symbol === 'USDC' &&
    row.decimals === 6 && row.permit === true && row.blacklistCapable === true && row.nonStandardApprove === undefined;
}
