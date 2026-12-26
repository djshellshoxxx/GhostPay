import { intIn, isRecord, normZero, readOwn } from './common.js';
import { containsSensitive, maskAddress } from './redact.js';
import {
  MAX_COUNT, MAX_TS, isNotificationKey, isPriority, validateParams,
  type NotificationKind, type NotificationRecord, type Priority,
} from './notification-record.js';

export type Surface = 'inapp' | 'lockscreen';

export interface NotificationView {
  id: string;
  kind: NotificationKind;
  priority: Priority;
  count: number;
  read: boolean;
  createdAt: number;
  updatedAt: number;
  title: string;
  body: string;
  titleKey: string;
  bodyKey: string;
  /** i18n arguments. Empty whenever the surface is discreet/lock-screen. */
  args: Record<string, string>;
  surface: Surface;
  redacted: boolean;
}

interface Template {
  titleKey: string;
  bodyKey: string;
  title: string;
  /** Static, digit-free, address-free body for discreet mode. */
  discreetBody: string;
  multiTitle: string;
}

const TEMPLATES: Record<NotificationKind, Template> = {
  payment_received: {
    titleKey: 'notify.paymentReceived.title',
    bodyKey: 'notify.paymentReceived.body',
    title: 'Payment received',
    discreetBody: 'A payment arrived. Open the app to view it.',
    multiTitle: 'Payments received',
  },
  payment_sent: {
    titleKey: 'notify.paymentSent.title',
    bodyKey: 'notify.paymentSent.body',
    title: 'Payment sent',
    discreetBody: 'A payment was sent.',
    multiTitle: 'Payments sent',
  },
  payment_failed: {
    titleKey: 'notify.paymentFailed.title',
    bodyKey: 'notify.paymentFailed.body',
    title: 'Payment failed',
    discreetBody: 'A payment needs your attention.',
    multiTitle: 'Payments failed',
  },
  reminder_due: {
    titleKey: 'notify.reminderDue.title',
    bodyKey: 'notify.reminderDue.body',
    title: 'Reminder due',
    discreetBody: 'You have a reminder due.',
    multiTitle: 'Reminders due',
  },
  sync_issue: {
    titleKey: 'notify.syncIssue.title',
    bodyKey: 'notify.syncIssue.body',
    title: 'Sync problem',
    discreetBody: 'Some data could not be refreshed.',
    multiTitle: 'Sync problems',
  },
  security_alert: {
    titleKey: 'notify.securityAlert.title',
    bodyKey: 'notify.securityAlert.body',
    title: 'Security alert',
    discreetBody: 'Open the app to review a security notice.',
    multiTitle: 'Security alerts',
  },
  update_available: {
    titleKey: 'notify.updateAvailable.title',
    bodyKey: 'notify.updateAvailable.body',
    title: 'Update available',
    discreetBody: 'A new version is ready.',
    multiTitle: 'Updates available',
  },
};

const LOCK_BODY = 'Open the app to see more.';
export const GENERIC_TITLE = 'Notification';

function lockText(title: 'Inbox' | typeof GENERIC_TITLE) {
  return {
    title,
    body: LOCK_BODY,
    titleKey: 'notify.lockscreen.title',
    bodyKey: 'notify.lockscreen.body',
    args: {},
  };
}

function genericLockView(): NotificationView {
  return {
    id: '',
    kind: 'security_alert',
    priority: 'normal',
    count: 1,
    read: true,
    createdAt: 0,
    updatedAt: 0,
    ...lockText(GENERIC_TITLE),
    surface: 'lockscreen',
    redacted: true,
  };
}

/**
 * Render a record for a surface.
 *
 * @security `lockscreen` and discreet `inapp` output come from static
 * templates only: no amounts, addresses, labels or counts. Non-discreet in-app
 * output masks addresses (first6…last4) and never prints a full address. A
 * final {@link containsSensitive} guard falls back to the generic text.
 */
export function renderRecord(
  r: NotificationRecord,
  surface: Surface,
  discreet: boolean,
  lockLabel: string,
): NotificationView {
  try {
    if (!isRecord(r)) return genericLockView();
    const id = readOwn(r, 'id');
    const kind = readOwn(r, 'kind');
    const priority = readOwn(r, 'priority');
    const count = readOwn(r, 'count');
    const read = readOwn(r, 'read');
    const createdAt = readOwn(r, 'createdAt');
    const updatedAt = readOwn(r, 'updatedAt');
    const rawParams = readOwn(r, 'params');

    if (
      !isNotificationKey(id) ||
      typeof kind !== 'string' ||
      !Object.hasOwn(TEMPLATES, kind) ||
      !isPriority(priority) ||
      !intIn(count, 1, MAX_COUNT) ||
      typeof read !== 'boolean' ||
      !intIn(createdAt, 0, MAX_TS) ||
      !intIn(updatedAt, 0, MAX_TS)
    ) {
      return genericLockView();
    }

    const validKind = kind as NotificationKind;
    const t = TEMPLATES[validKind];
    const safeSurface: Surface = surface === 'inapp' ? 'inapp' : 'lockscreen';
    const safeDiscreet = discreet !== false;
    const safeCount = normZero(count);
    const base = {
      id,
      kind: validKind,
      priority,
      count: safeCount,
      read,
      createdAt: normZero(createdAt),
      updatedAt: normZero(updatedAt),
      surface: safeSurface,
    };
    if (safeSurface === 'lockscreen') {
      return {
        ...base,
        ...lockText(typeof lockLabel === 'string' && lockLabel.trim() === 'Inbox' ? 'Inbox' : GENERIC_TITLE),
        redacted: true,
      };
    }
    if (safeDiscreet) {
      const title = safeCount > 1 ? t.multiTitle : t.title;
      const body = t.discreetBody;
      if (containsSensitive(title) || containsSensitive(body)) {
        /* c8 ignore next 2 -- templates are static; guard is defence in depth */
        return {
          ...base,
          ...lockText(GENERIC_TITLE),
          redacted: true,
        };
      }
      return {
        ...base,
        title,
        body,
        titleKey: t.titleKey,
        bodyKey: t.bodyKey + 'Discreet',
        args: {},
        redacted: true,
      };
    }
    const args: Record<string, string> = {};
    if (safeCount > 1) {
      args['count'] = String(safeCount);
      return {
        ...base,
        title: `${safeCount} ${t.multiTitle.toLowerCase()}`,
        body: 'Open the app for details.',
        titleKey: t.titleKey + 'Multi',
        bodyKey: 'notify.multi.body',
        args,
        redacted: false,
      };
    }
    const safeParams = validateParams(rawParams);
    const p = safeParams.ok ? safeParams.value : {};
    const parts: string[] = [];
    if (p.amount !== undefined) {
      const a = p.asset !== undefined ? `${p.amount} ${p.asset}` : p.amount;
      args['amount'] = a;
      parts.push(a);
    }
    if (p.label !== undefined) {
      args['label'] = p.label;
      parts.push(p.label);
    }
    if (p.address !== undefined) {
      args['address'] = maskAddress(p.address);
      parts.push(args['address']);
    }
    const body = parts.length > 0 ? parts.join(' · ') : 'Open the app for details.';
    return { ...base, title: t.title, body, titleKey: t.titleKey, bodyKey: t.bodyKey, args, redacted: false };
  } catch {
    return genericLockView();
  }
}
