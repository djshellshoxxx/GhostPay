import type { ReactNode } from 'react';
import type { UseRailgun } from './contract';
import { RailgunPanels } from './panels/RailgunPanels';
import { t } from './panels/shared';

/** Placeholder until the flow is connected: no controller, so the view only says that it is loading. */
const notConnected: UseRailgun = () => null;

/**
 * Entry of the RAILGUN view, loaded by `App.tsx` behind the build flag. `useController` makes one controller per mount and
 * disposes it. Null while there is none yet.
 */
export function RailgunView({ useController = notConnected }: { readonly useController?: UseRailgun }): ReactNode {
  const controller = useController();
  if (controller === null) return <p role="status">{t('railgun.loading')}</p>;
  return <RailgunPanels controller={controller} />;
}

export default RailgunView;
