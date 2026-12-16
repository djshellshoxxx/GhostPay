import { useEffect, useState, type ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';

/** How long an operation runs before the page says that a slow connection is expected to take longer. */
export const SLOW_HINT_AFTER_MS = 8_000;

/**
 * Text for a status line that is already announcing a running operation ("Checking…"). Renders nothing until the
 * operation has run for `afterMs`, then one sentence saying that slow connections (Tor included) take longer and that
 * the tab should stay open. It adds no live region of its own: put it inside the existing one so a screen reader hears
 * a single update. It does not detect the network, send anything or change what the operation does.
 */
// i18n-use: torNetwork.slow.hint
export function SlowHint(props: { readonly active: boolean; readonly afterMs?: number }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const [slow, setSlow] = useState(false);
  const afterMs = props.afterMs ?? SLOW_HINT_AFTER_MS;
  useEffect(() => {
    setSlow(false);
    if (!props.active) return undefined;
    const timer = setTimeout(() => { setSlow(true); }, afterMs);
    return () => { clearTimeout(timer); };
  }, [props.active, afterMs]);
  return props.active && slow ? <> {t('torNetwork.slow.hint')}</> : null;
}
