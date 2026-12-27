import { useEffect, useState, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { downloadText, Notice } from './Common';

/** A blocked local export leaves the payment result and its copy and QR controls intact. */
export function ProofDownload({ text, kind = 'proof' }: { readonly text: string; readonly kind?: 'proof' | 'receipt' }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [text, kind]);
  const download = (): void => {
    try {
      if (kind === 'receipt') {
        if (!window.confirm(t('pay.receipt.download.confirm'))) return;
        downloadText('ghostpay-receipt.json', text, 'application/json');
      } else {
        downloadText('ghostpay-proof-of-payment.json', text, 'application/json');
      }
      setFailed(false);
    } catch {
      setFailed(true);
    }
  };
  return (
    <>
      <button type="button" className="btn" onClick={download}>
        {kind === 'receipt' ? t('pay.receipt.download') : t('proof.download')}
      </button>
      {failed && <Notice kind="error">{t('stealthExport.downloadBlocked')}</Notice>}
    </>
  );
}
