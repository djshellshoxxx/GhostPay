import type { ReactNode } from 'react';
import { FeeAuthorizationReview } from '../ui/FeeAuthorizationReview';
import { EligibilityStatus } from '../ui/SettlementStatus';
import type { ReviewSnapshot } from '../contract';
import { English, Local, MainPanel, Refused, t, timeText, useAction, type PanelProps } from './shared';
import { BLOCK_TEXT } from './texts';
import { PublicWallet } from './WalletPanel';

/**
 * Why Continue stays disabled, or null. Fails closed: an eligibility view that does not allow the spend stops the payment even
 * when `canContinue` is true. No control on this screen goes around it (T12).
 */
function whyStopped(r: ReviewSnapshot, busy: boolean): ReactNode {
  if (r.blocked !== null) return t(BLOCK_TEXT[r.blocked]);
  if (r.eligibility !== null && !r.eligibility.canSpend) return t(BLOCK_TEXT['not-eligible']);
  if (!r.canContinue) return t('railgun.refusal.notAllowed');
  return busy ? t('railgun.refusal.busy') : null;
}

/** Every fee, everything that others can see, and one tick for each point. */
export function ReviewPanel({ controller, view }: PanelProps): ReactNode {
  const act = useAction();
  const { review } = view;
  const connected = view.publicWallet.status === 'connected';
  const wallet = <PublicWallet controller={controller} view={view} />;
  return (
    <MainPanel view={view} flat title={t('railgun.h.review')}>
      {!connected && wallet}
      {review !== null && (
        <>
          <p>{t('railgun.review.ends', { time: timeText(review.expiresAt) })}</p>
          <p>{t('railgun.review.gas')}</p>
          <English>
            {review.eligibility !== null && <EligibilityStatus eligibility={review.eligibility} />}
            <FeeAuthorizationReview
              fees={review.fees} authorization={review.authorization} stopped={whyStopped(review, view.busy !== null)}
              onContinue={(consent) => { void act.run(controller.authorize({ intentDigest: review.intentDigest, consent })); }}
              onCancel={() => { void act.run(controller.back()); }}
            >
              <Local><Refused of={act} /></Local>
            </FeeAuthorizationReview>
          </English>
        </>
      )}
      {connected && wallet}
    </MainPanel>
  );
}
