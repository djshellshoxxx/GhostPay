import type { CreateRailgunController, Phase, RailgunController } from '../contract';
import { Core } from './core';
import { createPayments } from './payments';
import { createSetup } from './setup';
import { IDLE_SEPOLIA, derive } from './view';

/**
 * The logic behind the RAILGUN view. One controller per mounted view. It starts with the start checks by itself. Local test chain
 * only: nothing here can be used on a public network.
 */
export const createRailgunController: CreateRailgunController = (deps) => {
  const core = new Core(deps, IDLE_SEPOLIA, derive, (from) => { entered(from); });
  const setup = createSetup(core);
  const payments = createPayments(core, setup);

  /** Work that belongs to a phase and not to an action. */
  function entered(from: Phase): void {
    const o = core.open;
    if (o === null) return;
    const { k } = core.phase;
    if (k === 'ready' && o.stale) void setup.refresh(o);
    if (k === 'loss-review' && from.k !== 'possibly-paid-review') setup.watchHead(o);
    payments.entered(from);
  }

  const back: RailgunController['back'] = () => core.now('back', payments.back);

  let gone: Promise<void> | null = null;
  const dispose = (): Promise<void> => gone ??= (async () => {
    core.close({ ok: false, why: 'disposed' });
    core.disposed = true;
    payments.dispose();
    await core.settled();
    await setup.release();
  })();

  void setup.check().catch(() => { core.send({ t: 'gate', why: 'no-storage' }); });
  return Object.freeze<RailgunController>({
    getSnapshot: () => core.getSnapshot(), subscribe: (listener) => core.subscribe(listener), lock: () => { core.lock(null); }, dispose, back, ...setup.actions, ...payments.actions,
  });
};
