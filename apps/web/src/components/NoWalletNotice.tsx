import type { ReactNode } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { Notice } from './Common';

/**
 * Shown by the payer view when no browser wallet announced itself. Some browsers (Tor Browser among them) ship no wallet,
 * and the shipped payment path needs one: the app has no payment link, QR or WalletConnect route for this invoice, so
 * the text names none. It asks for no install and no change to a browser protection, and says plainly that GhostPay
 * cannot control how another browser or wallet reaches the network.
 */
// i18n-use: torNetwork.noWallet.body torNetwork.noWallet.title
export function NoWalletNotice(): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  return <Notice kind="info" title={t('torNetwork.noWallet.title')}>{t('torNetwork.noWallet.body')}</Notice>;
}
