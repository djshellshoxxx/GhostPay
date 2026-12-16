import type { ReactNode } from 'react';
import { Notice } from '../../../components/Common';
import { MoreDetails } from './StatusBadge';
import type { RuntimeSupportProps } from './types';

/** Dormant explanation of missing browser features (for example WebAssembly turned off by a hardened browser). */
export function RuntimeSupportNotice({ runtime: r }: { readonly runtime: RuntimeSupportProps }): ReactNode {
  if (r.supported) return null;
  return (
    <Notice kind="warn" title="This browser cannot run this feature">
      <p>{r.summary}</p>
      {r.missing.length > 0 && (
        <ul className="plain-list">{r.missing.map((m) => <li key={m.feature}>{m.text}</li>)}</ul>
      )}
      <MoreDetails items={r.details} label="What you can do" />
    </Notice>
  );
}
