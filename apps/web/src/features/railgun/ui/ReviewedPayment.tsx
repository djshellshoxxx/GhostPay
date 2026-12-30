import type { ReactNode } from 'react';
import { Mono } from '../../../components/Common';
import type { ReviewedPaymentProps } from './types';

/** The payment a review is about (UI-V2-07): the short line, and the digest that tells two equal payments apart. */
export function ReviewedPayment({ payment: p }: { readonly payment: ReviewedPaymentProps }): ReactNode {
  return (
    <>
      <p><strong>{p.text}</strong></p>
      <p className="hint">Payment id: <Mono>{p.intentDigest}</Mono></p>
    </>
  );
}
