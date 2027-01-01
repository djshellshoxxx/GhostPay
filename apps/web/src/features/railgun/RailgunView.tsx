import type { ReactNode } from 'react';
import type { UseRailgun } from './contract';
import { useRailgun } from './flow/useRailgun';
import { RailgunPanels } from './panels/RailgunPanels';
import { t } from './panels/shared';

/**
 * Entry of the RAILGUN view, loaded by `App.tsx` behind the build flag. `useController` makes one controller per mount and
 * disposes it. Null while there is none yet. The app never passes it; tests may pass the hook of another controller.
 */
export function RailgunView({ useController = useRailgun }: { readonly useController?: UseRailgun }): ReactNode {
  const controller = useController();
  if (controller === null) return <p role="status">{t('railgun.loading')}</p>;
  return <RailgunPanels controller={controller} />;
}

export default RailgunView;
