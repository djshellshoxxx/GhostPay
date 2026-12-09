/**
 * P13 user-facing copy (English, plain language). Keys extend `CT_COPY`; wording obeys `findForbiddenWording`
 * (no "private", "anonymous", "untraceable", "unlinkable", "mix") and never claims an audit or deployment.
 */
import { CT_COPY, NOT_PROTECTED_KEYS } from '../../copy.js';

/** P13 additions to `CT_COPY`. */
export const P13_COPY = {
  P13_TRANSPARENT_PUBLIC:
    'Normal ETH and token payments show the exact amount on-chain to everyone. Nothing in this app changes that.',
  P13_UI_MASK_ONLY:
    'Hiding an amount on screen only covers it on this device. The amount stays public on-chain.',
  P13_FIXTURE_ONLY: 'Test fixture. Amounts are plain numbers in memory. Nothing is hidden.',
  P13_SETTLEMENT_OFF:
    'Confidential payments are turned off in this build. A test plan can be prepared and reviewed, but nothing is signed or sent.',
  P13_COMMITMENT_ZK_UNAVAILABLE:
    'Commitment-based amount hiding is not available. No reviewed protocol has been selected for it.',
  P13_RECORD_KEY:
    'Saved confidential payment records open only with the same local record key. Losing that key loses these records. Funds stay controlled by your stealth keys; finding them again needs a rescan.',
  P13_NO_FEE_ADDON:
    'No extra fee is charged for hiding the amount in this build. The router keeps 0.25% of the gross amount, as for other router payments.',
  P13_NOT_REVIEWED:
    'This code has had no independent security review. Use test networks and test tokens only.',
  // Privacy modes (modes.ts). One key per displayed line so each is checked by the forbidden-wording test.
  P13_MODE_TESTNET_NOT_REVIEWED: 'Test networks and test tokens only. This code has had no independent security review.',
  P13_MODE_STANDARD_TITLE: 'Standard payment',
  P13_MODE_STANDARD_SUMMARY: 'Pays a one-time stealth address, and the amount is public on-chain like any normal payment.',
  P13_MODE_STANDARD_PROTECTS_1: 'Each payment goes to a fresh stealth address, not to one published seller address.',
  P13_MODE_STANDARD_PROTECTS_2:
    'A signed invoice shows if its details changed after signing. It does not prove who the seller is.',
  P13_MODE_STANDARD_PUBLIC_1: 'The exact amount and the token.',
  P13_MODE_STANDARD_PUBLIC_2: 'The payer address, the stealth address, the time and the contracts used.',
  P13_MODE_STANDARD_TECH_1: 'Stealth addresses derived from secp256k1 keys, announced on-chain with an ERC-5564 style note.',
  P13_MODE_STANDARD_TECH_2: 'Invoices signed with ECDSA on secp256k1.',
  P13_MODE_STANDARD_PARTIES_1: 'Your RPC provider sees the addresses you query and your network address.',
  P13_MODE_STANDARD_PARTIES_2: 'A relayer, if you use one, sees the payment details it submits.',
  P13_MODE_STANDARD_RECOVERY_1: 'Your stealth keys and a rescan of chain data.',
  P13_MODE_STANDARD_FEES_1: 'The router keeps 0.25% of the gross amount. Network gas applies.',
  P13_MODE_STANDARD_FEES_2: 'No large download is needed.',
  P13_MODE_STANDARD_WHEN_OFF: 'If this mode cannot run, nothing is sent. The app does not switch to another mode on its own.',
  P13_MODE_STANDARD_DETAIL_1: 'The amount, payer address, stealth address, token and time can be read from any block explorer.',
  P13_MODE_STANDARD_DETAIL_2: 'Finding a payment again needs your stealth keys and a scan of the announcements on-chain.',
  P13_MODE_STANDARD_AVAILABLE: 'Always on. This is the default for every invoice.',
  P13_MODE_FHE_TITLE: 'Confidential amount (Sepolia test network)',
  P13_MODE_FHE_SUMMARY:
    'Encrypts the amount of supported tokens with Zama fhEVM and ERC-7984 confidential tokens, while addresses and timing stay public.',
  P13_MODE_FHE_PROTECTS_1:
    'The public cannot read the amount of a supported-token payment. Only a reference (handle) is on-chain; the amount ciphertext is held by Zama coprocessors.',
  P13_MODE_FHE_PROTECTS_2:
    'Only addresses the token grants access can ask to decrypt it: the payer, the stealth key holder and, for fee totals, the fee recipient. The Zama key service could decrypt any amount if enough of its nodes worked together.',
  P13_MODE_FHE_PUBLIC_1: 'The payer address, the stealth address, the token, the time and the use of the router.',
  P13_MODE_FHE_PUBLIC_2: 'Wrap and unwrap amounts, which are normal on-chain values.',
  P13_MODE_FHE_PUBLIC_3: 'Ciphertext handles, who is allowed to decrypt which value, and the wrapped total supply.',
  P13_MODE_FHE_TECH_1: 'Zama fhEVM with ERC-7984 confidential tokens, on the Sepolia test network only.',
  P13_MODE_FHE_TECH_2: 'Fully homomorphic encryption (TFHE). Amounts are encrypted 64-bit values.',
  P13_MODE_FHE_TECH_3:
    'A zero-knowledge proof of knowledge validates the encrypted input before use. On-chain it is checked as a threshold signature attestation by Zama coprocessors, not as a proof the contract verifies.',
  P13_MODE_FHE_PARTIES_1:
    'Zama coprocessors compute on the encrypted values. Results are valid only while an honest majority of them behaves.',
  P13_MODE_FHE_PARTIES_2: 'The Zama threshold key-management service (KMS) decrypts values for you.',
  P13_MODE_FHE_PARTIES_3:
    'The Zama relayer, run by Zama, receives your payer address, the router address and the amount ciphertext when you pay. It receives your stealth address and the handle when you reveal an amount, and the handle when you unwrap. It also sees your network address.',
  P13_MODE_FHE_PARTIES_4: 'The hosts that serve the encryption key can see that your device downloaded it.',
  P13_MODE_FHE_PARTIES_5: 'Your RPC provider sees the addresses you query and your network address.',
  P13_MODE_FHE_PARTIES_6:
    'The owner and pause accounts of the Zama encryption contracts can pause them, block an address, upgrade them and change the decryption signers. While they are paused, confidential payments and unwraps fail.',
  P13_MODE_FHE_RECOVERY_1: 'Your stealth keys and a rescan of chain data find the payments again.',
  P13_MODE_FHE_RECOVERY_2: 'Reading an amount again needs a live Zama decryption service.',
  P13_MODE_FHE_RECOVERY_3:
    'Unwrapping back to the normal token needs a proof from a live Zama decryption service. If it stops, your funds stay in the confidential token.',
  P13_MODE_FHE_RECOVERY_4: 'Saved records open only with your local record key.',
  P13_MODE_FHE_FEES_1: 'The router keeps 0.25% of the gross amount. This mode adds no extra GhostPay fee.',
  P13_MODE_FHE_FEES_2: 'The first use downloads encryption key files of about 50 MB.',
  P13_MODE_FHE_FEES_3: 'Network gas applies.',
  P13_MODE_FHE_WHEN_OFF:
    'This mode is off in this build. An invoice that asks for it cannot be paid here, and the app does not switch to a standard payment, because that would make the amount public.',
  P13_MODE_FHE_DETAIL_1: 'The gross amount must fit in 64 bits and in the exact wrapper rate of the token.',
  P13_MODE_FHE_DETAIL_2:
    'A payment can silently transfer 0 if the payer balance was too low. Only decrypting the received amount confirms payment.',
  P13_MODE_FHE_DETAIL_3: 'The owner of the input verifier contract can change its signer set.',
  P13_MODE_FHE_DETAIL_4: 'Wrapping into the confidential token and unwrapping out of it are normal transactions with public amounts.',
  P13_MODE_FHE_DETAIL_5:
    'Paying approves the router to move your confidential balance for a short, capped time of at most 15 minutes. The approval then ends on its own.',
  P13_MODE_FHE_UNAVAILABLE:
    'Confidential amount preparation is turned off in this build. The Zama route has no pinned contract manifest and has only been run against test doubles.',
  P13_MODE_ZK_TITLE: 'Shielded pool (test pool, not wired into the app)',
  P13_MODE_ZK_SUMMARY:
    'Deposits into a shielded test pool and withdraws with a zero-knowledge proof, so a withdrawal is hidden among the deposits of a small test crowd, and timing and matching amounts can narrow it.',
  P13_MODE_ZK_PROTECTS_1:
    'The link between a deposit and a later withdrawal is hidden among the deposits of a small test crowd.',
  P13_MODE_ZK_PUBLIC_1: 'Deposit value and depositor address.',
  P13_MODE_ZK_PUBLIC_2: 'Withdrawn value, recipient, relayer and relayer fee.',
  P13_MODE_ZK_PUBLIC_3:
    'Timing and the gas payer. Matching deposit and withdrawal values can narrow the crowd further.',
  P13_MODE_ZK_TECH_1: 'Groth16 proofs over BN254, with circuits written in circom 2.2.3 and proofs made by snarkjs 0.7.6.',
  P13_MODE_ZK_TECH_2: 'Circuits forked from 0xbow privacy-pools-core, with extra checks.',
  P13_MODE_ZK_TECH_3:
    'The proofs establish the validity of shielded settlement state transitions: a withdrawal spends a note that is in the pool state.',
  P13_MODE_ZK_PARTIES_1: 'An optional relayer submits withdrawals and sees the recipient, value, fee and your network address.',
  P13_MODE_ZK_PARTIES_2: 'Your RPC provider sees the addresses you query and your network address.',
  P13_MODE_ZK_PARTIES_3:
    'The association-set publisher is trusted to separate deposits and can exclude deposits or fall behind.',
  P13_MODE_ZK_PARTIES_4: 'The host that serves the proving files sees the requests for them.',
  P13_MODE_ZK_RECOVERY_1: 'Your seed and your note backup. Notes are rebuilt from the seed and chain events.',
  P13_MODE_ZK_RECOVERY_2: 'Without the seed, notes cannot be rebuilt and funds in the pool cannot be withdrawn.',
  P13_MODE_ZK_FEES_1: 'A relayer fee applies if you use a relayer. Network gas applies.',
  P13_MODE_ZK_FEES_2: 'Proofs are made on your device. Browser time and memory on real devices have not been measured.',
  P13_MODE_ZK_WHEN_OFF:
    'This mode is dormant. An invoice that asks for it cannot be paid here, and the app does not switch to a standard payment, because that would make the amount public.',
  P13_MODE_ZK_DETAIL_1:
    'The setup is an insecure development ceremony. Its secret values are public, so proofs can be forged. Do not use it for value.',
  P13_MODE_ZK_DETAIL_2: 'Notes have no fixed denomination. A withdrawal can be partial and returns a change note.',
  P13_MODE_ZK_DETAIL_3: 'Mainnets are refused. It runs on a local chain, Sepolia or Base Sepolia only.',
  P13_MODE_ZK_DETAIL_4: 'No app screen uses this mode and no live contract for it is pinned.',
  P13_MODE_ZK_UNAVAILABLE:
    'The shielded pool is dormant: no app screen uses it and no live contract is pinned in this build.',
} as const;

/** P13 copy key. */
export type P13CopyKey = keyof typeof P13_COPY;

/**
 * Copy keys each protocol may show (audit A3). The cleartext fixture hides nothing, so it may not carry FHE wording
 * such as "hides how much" or operator-trust lines; CT-1 may not carry fixture wording.
 */
export const PROTOCOL_COPY: Readonly<Record<'ct1-zama' | 'ctm-cleartext', readonly string[]>> = Object.freeze({
  'ct1-zama': [
    'CT_HIDES_AMOUNT_ONLY',
    'CT_TRUST_ZAMA',
    'CT_TESTNET_ONLY',
    'CT_WRAP_PUBLIC',
    'CT_WRAP_EQUALS_GROSS',
    'CT_WRAP_NOT_ROUND',
    'CT_UNWRAP_PUBLIC',
    ...NOT_PROTECTED_KEYS,
    'P13_SETTLEMENT_OFF',
    'P13_NOT_REVIEWED',
    'P13_RECORD_KEY',
    'P13_NO_FEE_ADDON',
  ],
  'ctm-cleartext': ['CT_M_NO_PRIVACY', 'P13_FIXTURE_ONLY', 'CT_TESTNET_ONLY', 'P13_SETTLEMENT_OFF', 'P13_NOT_REVIEWED', 'P13_RECORD_KEY'],
});

/** True if `key` names an existing `CT_COPY` or {@link P13_COPY} entry. */
export function isKnownCopyKey(key: string): boolean {
  return Object.hasOwn(CT_COPY, key) || Object.hasOwn(P13_COPY, key);
}

/** Text of a known copy key, or `undefined`. */
export function copyText(key: string): string | undefined {
  if (Object.hasOwn(P13_COPY, key)) return P13_COPY[key as P13CopyKey];
  return Object.hasOwn(CT_COPY, key) ? CT_COPY[key] : undefined;
}
