/** An approval without its deposit leaves the Entrypoint able to take the tokens: offer to set that back to zero. */
import type { PublicAnnouncement } from '@ghostpay/core-crypto';
import type { PreparedTx } from '@ghostpay/external-pools';
import { useId, useState, type ReactNode } from 'react';
import type { Address } from 'viem';
import { UserFacingError } from '../../lib/errors';
import { useServices } from '../../lib/services';
import { ReviewPanel } from './ReviewPanel';
import { TaskError } from './common';
import { usePoolText, useStepUp, useTask } from './hooks';
import { SEPOLIA, assertAllowanceResetTx } from './review';
import { depositorSender, feeCeiling } from './sender';
import { assetInfo } from './terms';
import { useWorkspace } from './workspace';

export interface Leftover {
  readonly asset: Address;
  readonly depositor: Address;
  readonly announcement: PublicAnnouncement;
}

export function AllowanceReset({ leftover, onDone }: { readonly leftover: Leftover; readonly onDone: () => void }): ReactNode {
  const t = usePoolText();
  const services = useServices();
  const ws = useWorkspace();
  const task = useTask();
  const stepUp = useStepUp();
  const title = useId();
  const [review, setReview] = useState<{ readonly tx: PreparedTx; readonly maxFeePerGas: bigint }>();
  const { asset, depositor, announcement } = leftover;

  const prepare = (): void => {
    void task.run(async () => {
      const [prepared] = await ws.engine.adapter.prepareAllowanceCleanup(SEPOLIA, asset, depositor);
      if (prepared === undefined) {
        onDone();
        return;
      }
      assertAllowanceResetTx(ws.entry, asset, depositor, prepared);
      setReview({ tx: prepared, maxFeePerGas: await feeCeiling(ws.rpc) });
    });
  };
  const sign = (): void => {
    void task.run(async () => {
      const assertAuthorized = await stepUp.authorize();
      const { tx, maxFeePerGas } = review!;
      const send = depositorSender({ rpc: ws.rpc, owner: depositor, announcement, reviewed: [tx], maxFeePerGas, assertAuthorized, sleep: services.sleep });
      try {
        const receipt = await send(tx, () => Promise.resolve());
        if (receipt.status !== 'success') throw new UserFacingError({ key: 'privacyPools.error.generic' });
        onDone();
      } finally {
        setReview(undefined);
      }
    });
  };

  return (
    <section className="stack" aria-labelledby={title}>
      <h4 id={title}>{t('privacyPools.allowance.title')}</h4>
      <p>{t('privacyPools.allowance.text', { symbol: assetInfo(asset).symbol, address: depositor })}</p>
      {review === undefined
        ? <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={prepare}>{t('privacyPools.allowance.reset')}</button>
        : <ReviewPanel txs={[review.tx]} maxFeePerGas={review.maxFeePerGas} needsAck={false} busy={task.busy} stepUp={stepUp} onSign={sign} onCancel={() => { setReview(undefined); }} />}
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
