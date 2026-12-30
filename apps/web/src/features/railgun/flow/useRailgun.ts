import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useWalletDisclosure } from '../../../components/WalletDisclosure';
import { useServices } from '../../../lib/services';
import { useApp } from '../../../state';
import type { RailgunController, UseRailgun } from '../contract';
import { createRailgunDeps, type AppSide } from './deps';
import { createRailgunController } from './session';

/** The end of the last controller of this page. It frees the tab lock and stops the runtime, so the next one has to wait for it. */
let ended: Promise<void> = Promise.resolve();

/** One controller for one mount of the view. Null until it is made. */
export const useRailgun: UseRailgun = () => {
  const now: AppSide = { app: useApp(), services: useServices(), disclosure: useWalletDisclosure() };
  const latest = useRef(now);
  useLayoutEffect(() => { latest.current = now; });
  const [controller, setController] = useState<RailgunController | null>(null);
  useEffect(() => {
    let own: RailgunController | null = null;
    let gone = false;
    void ended.then(() => {
      if (gone) return;
      own = createRailgunController(createRailgunDeps(() => latest.current));
      setController(own);
    });
    return () => {
      gone = true;
      if (own === null) return;
      ended = own.dispose().catch(() => undefined);
      setController(null);
    };
  }, []);
  return controller;
};
