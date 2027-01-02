import { useLayoutEffect, useId, useRef, type ReactNode } from 'react';
import { displayMessage } from '../lib/errors';
import type { Downgrade } from '../lib/privacyDowngrade';
import type { Translator } from '../i18n/translator';

/**
 * Explicit confirmation for a Settings save that lowers privacy protection (shared-core: no silent downgrades). Lists
 * what changes. Focus starts on Cancel, so Enter or Space on the default focus keeps the current settings; only an
 * explicit press of the confirm button saves. Both buttons are type="button": submitting the form again never confirms.
 * Focus returns to Cancel whenever the listed changes differ (a re-shown confirmation), so a repeated press or a held
 * Enter on the confirm button never saves a list the user has not seen. Resubmitting the form brings the same
 * warning back into view and focuses Cancel without changing what was reviewed.
 */
export function DowngradeConfirm(props: {
  readonly list: readonly Downgrade[];
  readonly focusRequest?: number;
  readonly t: Translator['t'];
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const { list, t } = props;
  const uid = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  // A newly reviewed field may have the same public description, e.g. another private URL for the same chain.
  useLayoutEffect(() => {
    cancel.current?.focus();
    cancel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [list, props.focusRequest]);
  return (
    <div role="alertdialog" aria-labelledby={`${uid}-h`} aria-describedby={`${uid}-d ${uid}-changes`} className="panel" data-downgrade-confirm=""
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); props.onCancel(); } }}>
      <h4 id={`${uid}-h`}>{t('settings.downgrade.title')}</h4>
      <p id={`${uid}-d`}>{t('settings.downgrade.body')}</p>
      <ul id={`${uid}-changes`}>
        {list.map((d) => <li key={JSON.stringify(d.message)}>{displayMessage(d.message, t)}</li>)}
      </ul>
      <div className="actions">
        <button ref={cancel} type="button" className="btn btn-primary" onClick={props.onCancel}>{t('settings.downgrade.cancel')}</button>
        <button type="button" className="btn" onClick={props.onConfirm}>{t('settings.downgrade.confirm')}</button>
      </div>
    </div>
  );
}
