import type { ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import { MoreDetails } from './StatusBadge';
import type { RuntimeSupportProps } from './types';

/**
 * Dormant explanation of missing browser features (for example WebAssembly turned off by a hardened browser). R1 (W5):
 * a synchronous hint with nothing missing is "not checked yet", not "cannot run".
 */
export function RuntimeSupportNotice({ runtime: r }: { readonly runtime: RuntimeSupportProps }): ReactNode {
  if (r.supported) return null;
  const untested = r.probe === 'hint' && r.missing.length === 0;
  return (
    <Notice kind={untested ? 'info' : 'warn'} title={untested ? 'Not checked in this browser yet' : 'This browser cannot run this feature'}>
      <p>{r.summary}</p>
      {r.missing.length > 0 && (
        <ul className="plain-list">{r.missing.map((m) => <li key={m.feature}>{m.text}</li>)}</ul>
      )}
      <MoreDetails items={r.details} label={untested ? 'About this check' : 'What you can do'} />
    </Notice>
  );
}
