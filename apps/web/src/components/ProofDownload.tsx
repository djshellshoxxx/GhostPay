import { useEffect, useState, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { downloadText, Notice } from './Common';

/** A blocked local export leaves the payment result and its copy and QR controls intact. */
export function ProofDownload({ text }: { readonly text: string }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [text]);
  const download = (): void => {
    try {
      downloadText('ghostpay-proof-of-payment.json', text, 'application/json');
      setFailed(false);
    } catch {
      setFailed(true);
    }
  };
  return (
    <>
      <button type="button" className="btn" onClick={download}>{t('proof.download')}</button>
      {failed && <Notice kind="error">{t('stealthExport.downloadBlocked')}</Notice>}
    </>
  );
}
