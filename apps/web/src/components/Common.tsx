import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useClipboardPreference } from '../state';
import { subscribeAppLock } from '../lib/appLock';
import { copyClipboardText } from '../lib/clipboardPrivacy';
import { sanitizeDisplayText } from '../lib/sanitize';
import { neutralDownloadName } from '../lib/downloadNames';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { ContextHelp } from './ContextHelp';

// i18n-use: common.notice.info common.notice.warn common.notice.error common.notice.ok
export function Notice(props: { readonly kind: 'info' | 'warn' | 'error' | 'ok'; readonly title?: string; readonly children: ReactNode }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const label = t(`common.notice.${props.kind}`);
  return (
    <div className={`notice notice-${props.kind}`} role={props.kind === 'error' ? 'alert' : 'note'}>
      <strong className="notice-title">
        <span aria-hidden="true">{{ info: 'ℹ', warn: '⚠', error: '✖', ok: '✔' }[props.kind]} </span>
        {props.title ?? label}
        <span className="sr-only">:</span>
      </strong>
      <div>{props.children}</div>
    </div>
  );
}

export function Field(props: {
  readonly label: string;
  readonly error?: string | undefined;
  readonly hint?: string;
  readonly help?: { readonly label: string; readonly text: string };
  readonly children: (id: string, describedBy: string | undefined) => ReactNode;
}): ReactNode {
  const id = useId();
  const hintId = props.hint === undefined ? undefined : `${id}-hint`;
  const helpId = props.help === undefined ? undefined : `${id}-help`;
  const errorId = props.error === undefined ? undefined : `${id}-error`;
  const describedBy = [errorId, hintId, helpId].filter((value) => value !== undefined).join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{props.label}</label>
      {props.children(id, describedBy)}
      {props.error !== undefined && <p className="notice notice-error" id={errorId} role="alert">{props.error}</p>}
      {props.help !== undefined && <ContextHelp id={`${id}-help`} label={props.help.label}>{props.help.text}</ContextHelp>}
      {props.hint !== undefined && (
        <p className="hint" id={hintId}>
          {props.hint}
        </p>
      )}
    </div>
  );
}

export function CopyButton(props: {
  readonly text: string;
  readonly label: string;
  readonly autoClearAfterMs?: number;
  readonly id?: string | undefined;
  readonly ariaLabelledBy?: string | undefined;
}): ReactNode {
  const { delayMs, expectedSavedDelay } = useClipboardPreference();
  const [result, setResult] = useState<{ readonly text: string; readonly state: 'copied' | 'failed' } | undefined>();
  const attempt = useRef(0);
  const currentText = useRef(props.text);
  currentText.current = props.text;
  const state = result?.text === props.text ? result.state : 'idle';
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  useEffect(() => {
    setResult(undefined);
    return () => { attempt.current += 1; };
  }, [props.text]);
  const feedback = state === 'copied' ? t('common.copy.copied') : state === 'failed' ? t('common.copy.failed') : '';
  return (
    <>
      <button
        type="button"
        id={props.id}
        aria-labelledby={props.ariaLabelledBy}
        className="btn"
        onClick={() => {
          const text = props.text;
          const request = ++attempt.current;
          const finish = (state: 'copied' | 'failed'): void => {
            if (request === attempt.current && currentText.current === text) setResult({ text, state });
          };
          void (async () => {
            try {
              await copyClipboardText(text, navigator.clipboard, props.autoClearAfterMs ?? delayMs,
                () => request === attempt.current && currentText.current === text, { expectedSavedDelay });
              finish('copied');
            } catch {
              finish('failed');
            }
          })();
        }}
      >
        {feedback || props.label}
      </button>
      <span className="sr-only" aria-live="polite" aria-atomic="true">{feedback}</span>
    </>
  );
}

export function Mono(props: { readonly children: ReactNode }): ReactNode {
  return <code className="mono" dir="ltr">{props.children}</code>;
}

/** Triggers a local file download of text content (Blob URL, no network). */
export function downloadText(filename: string, text: string, type: string): void {
  downloadBlob(filename, new Blob([text], { type }));
}

/**
 * Triggers a local file download of a Blob (Blob URL, no network). A browser failure is reported with fixed text
 * after the anchor is removed and the URL revoked, so a blocked download leaves neither behind.
 */
export function downloadBlob(filename: string, blob: Blob): void {
  const a = document.createElement('a');
  let url: string | undefined;
  try {
    url = URL.createObjectURL(blob);
    a.href = url;
    // Only a fixed, value-free name can cross into the browser's download history (#286 item 5).
    a.download = neutralDownloadName(filename);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
  } catch {
    if (url !== undefined) URL.revokeObjectURL(url);
    throw new Error('The local download could not be started.');
  } finally {
    a.remove();
  }
  // Allow the browser to consume a successfully initiated download before revocation, or revoke immediately on app lock.
  const downloadUrl = url;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopLockWatch: (() => void) | undefined;
  const revoke = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (stopLockWatch !== undefined) {
      const unsubscribe = stopLockWatch;
      stopLockWatch = undefined;
      unsubscribe();
    }
    URL.revokeObjectURL(downloadUrl);
  };
  stopLockWatch = subscribeAppLock(revoke);
  timer = setTimeout(revoke, 1000);
}

/**
 * Renders untrusted text with bidi, zero-width and tag characters made visible (S3-12). `notice` adds an inline explanation
 * once, next to the first use, so the reader knows why markers appear.
 *
 * The text sits alone in a `<bdi>`: strongly right-to-left or left-to-right letters in it cannot reorder the amounts, names
 * or localized notice next to it, and its own direction follows its content (`dir`, "auto" unless the caller fixes one).
 * The notice stays outside the isolate because it is catalog text in the page's direction.
 */
export function SafeText(props: { readonly value: string; readonly notice?: boolean; readonly dir?: 'auto' | 'ltr' | 'rtl' }): ReactNode {
  const s = sanitizeDisplayText(props.value);
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  return (
    <>
      <bdi dir={props.dir ?? 'auto'}>{s.text}</bdi>
      {props.notice !== false && (s.replaced > 0 || s.mixedScript) && (
        <span className="hint">
          {' '}
          {s.replaced > 0 && <>{t('common.safeText.hidden', { count: s.replaced })}{' '}</>}
          {s.mixedScript && t('common.safeText.mixed')}
        </span>
      )}
    </>
  );
}
