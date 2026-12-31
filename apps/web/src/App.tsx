import { lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react';
import type { ViewId } from './state';
import { BtcView } from './features/btc/BtcView';
import { SolanaView } from './features/solana/SolanaView';
import { TronView } from './features/tron/TronView';
import { isPolicyFeatureEnabled } from './features/policy/flag';
import { PolicyView } from './features/policy/PolicyView';
import { BackupPanel } from './components/BackupPanel';
import { AppShell } from './AppShell';
import { MerchantProfilePanel } from './components/MerchantProfilePanel';
import { RichText } from './components/RichText';

const ORDER: readonly ViewId[] = ['home', 'seller', 'create', 'pay', 'scan', 'sweep', 'btc', 'solana', 'tron', 'registry', 'settings', 'about'];

let railgun: ComponentType | undefined;
/**
 * The RAILGUN view, or undefined without the build flag. The flag is written out here, not read through a helper, so that the
 * build drops the `import()` and emits no RAILGUN chunk when it is not set. The view is the only place that deletes RAILGUN data.
 */
function railgunView(): ComponentType | undefined {
  if (import.meta.env.VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN === '1') {
    railgun ??= lazy(() => import('./features/railgun/RailgunView'));
    return railgun;
  }
  return undefined;
}

// Only the opt-in local build (`build:privacy-pools`) has this view; elsewhere the import is removed as dead code.
const PrivacyPoolsView = (import.meta.env.VITE_GHOSTPAY_PRIVACY_POOLS_V1 as unknown) === '1'
  ? lazy(() => import('./features/privacypools/PrivacyPoolsView'))
  : undefined;

export function App(): ReactNode {
  const [merchantSearch] = useState(() => window.location.search);

  const policyOn = isPolicyFeatureEnabled();
  const Railgun = railgunView();
  const experimental: readonly ViewId[] = [...(policyOn ? ['policy' as const] : []), ...(Railgun === undefined ? [] : ['railgun' as const]),
    ...(PrivacyPoolsView === undefined ? [] : ['privacypools' as const])];
  const order: readonly ViewId[] = [...ORDER.slice(0, -2), ...experimental, ...ORDER.slice(-2)];
  const extraViews = {
    btc: <BtcView />,
    solana: <SolanaView />,
    tron: <TronView />,
    ...(policyOn ? { policy: <PolicyView /> } : {}),
    ...(Railgun === undefined ? {} : { railgun: <Suspense fallback={<p role="status"><RichText id="railgun.loading" /></p>}><Railgun /></Suspense> }),
    ...(PrivacyPoolsView === undefined ? {} : { privacypools: <Suspense fallback={<p className="view-loading" role="status">…</p>}><PrivacyPoolsView /></Suspense> }),
  };
  return (
    <AppShell profile="full" order={order} extraViews={extraViews} sellerArchive={<BackupPanel />} mainPrelude={<MerchantProfilePanel search={merchantSearch} />} />
  );
}
