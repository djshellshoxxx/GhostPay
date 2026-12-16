import type { ReactNode } from 'react';
import { createViewGroup } from './viewLoader';

/**
 * The core views the shell loads after Home has painted (Home stays in the entry script). Add order is the request
 * order, the same for every visitor (see viewLoader.tsx): Pay first, because an invoice link opens it, then the rest
 * in CORE_ORDER.
 */
export const SHELL_VIEWS = createViewGroup();

export const PayView = SHELL_VIEWS.add(() => import('./views/Pay').then((m) => m.Pay));
export const SellerKeysView = SHELL_VIEWS.add(() => import('./views/SellerKeys').then((m) => m.SellerKeys));

interface GatedCreateInvoiceProps { readonly heading: string; readonly supportedOnly: boolean }
/** Create invoice behind the backup gate, as before; both modules arrive before it renders. */
export const GatedCreateInvoiceView = SHELL_VIEWS.add(() =>
  Promise.all([import('./views/SellerKeys'), import('./views/CreateInvoice')]).then(([keys, create]) => {
    function GatedCreateInvoice(props: GatedCreateInvoiceProps): ReactNode {
      return <keys.BackupGate heading={props.heading}><create.CreateInvoice supportedOnly={props.supportedOnly} /></keys.BackupGate>;
    }
    return GatedCreateInvoice;
  }));

export const ScanView = SHELL_VIEWS.add(() => import('./views/Scan').then((m) => m.Scan));
export const SweepView = SHELL_VIEWS.add(() => import('./views/Sweep').then((m) => m.Sweep));
export const RegistryViewLazy = SHELL_VIEWS.add(() => import('./features/registry/RegistryView').then((m) => m.RegistryView));
export const SettingsView = SHELL_VIEWS.add(() => import('./views/Settings').then((m) => m.Settings));
export const AboutView = SHELL_VIEWS.add(() => import('./views/About').then((m) => m.About));
