/**
 * Plain-language texts for the request flow. Pure data, no DOM. Keyed by reason: by the provider code alone a swapped
 * 0zk address reads like a typing error (WP4-V1).
 */
import type { SettlementErrorCode } from '@ghostpay/settlement-provider';
import { disclosure, say, type DisclosureText, type Tone } from '../ui-model-text.js';
import { RAILGUN_REQUEST_REASON_CODES, isRailgunRequestError, type RailgunRequestReason } from './errors.js';

/** The fields of `SettlementErrorView`, with the reason of the request. */
export interface RailgunRequestErrorView {
  readonly code: SettlementErrorCode;
  readonly reason: RailgunRequestReason;
  readonly title: string;
  readonly summary: string;
  /** One instruction for the side that was asked for. */
  readonly nextAction: string;
  readonly tone: Tone;
  /** True when the same request can be accepted after the next action. */
  readonly retryable: boolean;
}

/** [title, summary, next action of the payer, tone]. */
type RequestText = readonly [string, string, string, Tone];

const NEW_REQUEST = 'Do not pay this request. Ask the seller for a new one.';
/** Whoever changed the text may control the channel it came through. */
const NEW_REQUEST_ELSEWHERE = 'Do not pay this request. Ask the seller for a new one, and get it another way than this one.';
const COPY_AGAIN = 'Do not pay from this text. Copy the whole request again, or ask the seller for a new one.';

const TEXT: Readonly<Record<RailgunRequestReason, RequestText>> = Object.freeze({
  malformed: ['Request not readable', 'This is not a valid payment request, or a value in it is outside the allowed range.', COPY_AGAIN, 'warning'],
  'too-large': ['Request too long', 'The text is longer than a payment request can be.', COPY_AGAIN, 'warning'],
  'not-canonical': ['Request text changed', 'The text is not written exactly as the app writes it. Spaces, line breaks or other characters were added or changed.', COPY_AGAIN, 'warning'],
  signature: [
    'Request signature not valid', 'The signature does not fit the content. The request was damaged or changed after it was signed, for example to another 0zk address.', NEW_REQUEST_ELSEWHERE, 'danger',
  ],
  'invoice-mismatch': ['Request for another invoice', 'The request was made for another invoice, or it runs longer than this invoice.', 'Do not pay this request. Open the invoice it was made for, or ask the seller for a new request.', 'danger'],
  'invoice-unsigned': ['Invoice signature not valid', 'The invoice has no valid signature, so it cannot be shown that the request belongs to it.', 'Do not pay this request. Ask the seller for a signed invoice and a new request.', 'danger'],
  'signer-mismatch': ['Request signed by another key', 'The request was signed with another key than the invoice. Someone other than the seller may have made it.', NEW_REQUEST_ELSEWHERE, 'danger'],
  'chain-mismatch': ['Request for another network', 'The request names another network than the invoice, or a network that is not allowed here.', NEW_REQUEST, 'danger'],
  'token-mismatch': ['Request for another token', 'The request names another token than the invoice.', NEW_REQUEST, 'danger'],
  'amount-mismatch': ['Request for another amount', 'The request names another amount than the invoice.', NEW_REQUEST, 'danger'],
  'amount-not-fixed': [
    'Invoice without a fixed amount', 'The invoice has no fixed token amount. A RAILGUN request needs one.', 'Do not pay this request. Ask the seller for an invoice with a fixed token amount, or pay the invoice on the Pay page.', 'warning',
  ],
  'native-token': [
    'Token not supported here', 'The invoice or the request asks for the coin of the network itself. A RAILGUN request needs an ERC-20 token.', 'Do not pay this request. Ask the seller for an invoice in an ERC-20 token, or pay the invoice on the Pay page.', 'warning',
  ],
  expired: ['Request expired', 'The request, or the invoice it belongs to, has expired.', 'Do not pay this request. Ask the seller for a new one, and for a new invoice if that has expired too.', 'warning'],
  'not-yet-valid': ['Request not valid yet', 'The request was made later than the clock of this device says. One of the two clocks is wrong.', 'Do not pay yet. Check the date and time of this device, then open the request again.', 'warning'],
  'address-invalid': ['0zk address not valid', 'The 0zk address in the request failed its checks, or it is for another network.', NEW_REQUEST, 'danger'],
});

const FIXED_ERC20 = 'Make an invoice with a fixed amount in an ERC-20 token, then make the request for that invoice.';
const SELLER_NEXT: Readonly<Partial<Record<RailgunRequestReason, string>>> = Object.freeze({
  'amount-not-fixed': FIXED_ERC20,
  'native-token': FIXED_ERC20,
  expired: 'Make a new request. If the invoice has expired too, make a new invoice first.',
  'invoice-unsigned': 'Make a new invoice, then make the request for that invoice.',
  'signer-mismatch': 'Load the seller keys that signed this invoice, then make the request again.',
  'not-yet-valid': 'Check the date and time of this device, then make the request again.',
});
const SELLER_OTHER = 'Do not send this request. Check the invoice, the network and your 0zk address, then make a new one.';

/**
 * Fixed text for a refused request.
 *
 * @param e Any thrown value.
 * @param side Who reads it. The payer (default) opens a request, the seller makes one. Only the next action differs.
 * @returns `null` when `e` is not a `RailgunRequestError` with a known reason: use `settlementErrorView` then.
 * @security The error message is never shown.
 */
export function railgunRequestErrorView(e: unknown, side: 'payer' | 'seller' = 'payer'): RailgunRequestErrorView | null {
  if (!isRailgunRequestError(e)) return null;
  const { reason } = e;
  if (typeof reason !== 'string' || !Object.hasOwn(TEXT, reason)) return null;
  const [title, summary, payerNext, tone] = TEXT[reason];
  return Object.freeze({
    code: RAILGUN_REQUEST_REASON_CODES[reason], reason, title: say(title), summary: say(summary),
    nextAction: say(side === 'seller' ? (SELLER_NEXT[reason] ?? SELLER_OTHER) : payerNext), tone, retryable: reason === 'not-yet-valid',
  });
}

/** For the seller, next to the request text and before it is copied or saved (WP4-V2). */
export const RAILGUN_REQUEST_DISCLOSURE: DisclosureText = disclosure('The request text is not encrypted. Anyone who sees it can read it.', [
  'It shows your 0zk address, the token, the exact amount, the network, when it was made and when it expires.',
  'It also shows the digest of the invoice and the key that signed it. Both link it to the invoice. Your 0zk address and that key link it to your other requests.',
  'A passphrase on the invoice link does not protect the request text.',
  'Send it only to the payer, and not through a channel that others can read.',
]);
