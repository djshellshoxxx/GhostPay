import { useEffect, useId, useRef, type ReactNode } from 'react';
import { displayMessage } from '../lib/errors';
import type { Downgrade } from '../lib/privacyDowngrade';
import type { Translator } from '../i18n/translator';

/**
 * Explicit confirmation for a Settings save that lowers privacy protection (shared-core: no silent downgrades). Lists
 * what changes. Focus starts on Cancel, so Enter or Space on the default focus keeps the current settings; only an
 * explicit press of the confirm button saves. Both buttons are type="button": submitting the form again never confirms.
 * A changed `focusRequest` (the form was submitted again while asking) moves focus back to Cancel and into view.
 * The dialog is not modal: Escape cancels only while focus is inside it, and the rest of the form stays usable.
 */
export function DowngradeConfirm(props: {
  readonly list: readonly Downgrade[];
  readonly t: Translator['t'];
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly focusRequest?: number;
}): ReactNode {
  const { list, t } = props;
  const uid = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
    cancel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [props.focusRequest]);
  return (
    <div role="alertdialog" aria-labelledby={`${uid}-h`} aria-describedby={`${uid}-d`} className="panel" data-downgrade-confirm=""
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); props.onCancel(); } }}>
      <h4 id={`${uid}-h`}>{t('settings.downgrade.title')}</h4>
      <p id={`${uid}-d`}>{t('settings.downgrade.body')}</p>
      <ul>
        {list.map((d) => <li key={JSON.stringify(d.message)}>{displayMessage(d.message, t)}</li>)}
      </ul>
      <div className="actions">
        <button ref={cancel} type="button" className="btn btn-primary" onClick={props.onCancel}>{t('settings.downgrade.cancel')}</button>
        <button type="button" className="btn" onClick={props.onConfirm}>{t('settings.downgrade.confirm')}</button>
      </div>
    </div>
  );
}
