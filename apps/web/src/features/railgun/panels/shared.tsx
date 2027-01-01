import { createContext, useContext, useDeferredValue, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { CopyButton } from '../../../components/Common';
import { RichText } from '../../../components/RichText';
import type { MessageKey } from '../../../i18n/catalog';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../../../i18n/context';
import { directionOf } from '../../../i18n/languages';
import type { MessageValues } from '../../../i18n/message';
import type { ActionResult, InputProblem, InvoiceInput, RailgunController, Refusal, ViewSnapshot } from '../contract';
import { SettlementErrorNotice } from '../ui/SettlementErrorNotice';
import { INPUT_TEXT, REFUSAL_TEXT, VAULT_TEXT } from './texts';

export interface PanelProps {
  readonly controller: RailgunController;
  readonly view: ViewSnapshot;
}

/** Text of a catalog key as a node. An English fallback carries its own `lang` and `dir`. */
export function t(id: MessageKey, values?: MessageValues): ReactNode {
  return values === undefined ? <RichText id={id} /> : <RichText id={id} values={values} />;
}

/** Text from the settlement packages. It is English in every language of the app. */
export function English({ children }: { readonly children: ReactNode }): ReactNode {
  return <div lang="en" dir="ltr">{children}</div>;
}

/** Text or fields of the app inside an {@link English} block: the language and direction of the app again. */
export function Local({ children }: { readonly children: ReactNode }): ReactNode {
  const { locale } = useI18nOptional() ?? SOURCE_TRANSLATOR;
  return <div lang={locale} dir={directionOf(locale)}>{children}</div>;
}

/** Address, hash, amount or time: left to right in every language. */
export function Ltr({ children }: { readonly children: ReactNode }): ReactNode {
  return <bdi dir="ltr">{children}</bdi>;
}

/** Date and time in English, like the texts around it. */
export const timeText = (unixSeconds: number): string => SOURCE_TRANSLATOR.date(unixSeconds * 1000, { dateStyle: 'medium', timeStyle: 'short' });

// ---------------------------------------------------------------- panels and focus

/** The heading of the main panel. `RailgunPanels` moves the focus to it when the phase changes. */
export const MainHeading = createContext<RefObject<HTMLHeadingElement | null> | null>(null);

/**
 * Where an answer belongs. `key` names the phase on screen and `now` the phase of the controller. `late` is a refusal whose form is gone,
 * because the phase changed while its action ran; the main panel shows it.
 *
 * `error` is the error of the snapshot. While `placed` is the same object, a {@link Refused} shows it next to the control that was used,
 * and the main panel does not repeat it. In every other case the main panel shows it, so an error is never on the page zero times.
 */
export interface Answers {
  readonly key: string; readonly now: () => string; readonly late: Refusal | null; readonly setLate: (r: Refusal | null) => void;
  readonly error: ViewSnapshot['error']; readonly placed: ViewSnapshot['error'];
  /** Says that this error is shown somewhere below, until the returned function is called. */
  readonly place: (e: NonNullable<ViewSnapshot['error']>) => () => void;
}
export const AnswersContext = createContext<Answers>({ key: '', now: () => '', late: null, setLate: () => undefined, error: null, placed: null, place: () => () => undefined });

/**
 * A button of an action after which the same page is still there. A button that gets `disabled` loses the focus, and the keyboard then starts
 * at the top of the page. So while an action runs it is only marked as disabled, and it ignores the press (W4-PEOPLE-04). `disabled` is for a
 * reason that is not over in a moment. In a form the ignored press also stops Enter in a field.
 */
export function BusyButton({ busy, disabled = false, type = 'button', className = 'btn', describedBy, onClick, children }: {
  readonly busy: boolean; readonly disabled?: boolean; readonly type?: 'button' | 'submit'; readonly className?: string; readonly describedBy?: string | undefined; readonly onClick?: () => void; readonly children: ReactNode;
}): ReactNode {
  return (
    <button
      type={type} className={className} disabled={disabled} aria-disabled={busy || undefined} aria-describedby={describedBy}
      onClick={(e) => { if (busy) e.preventDefault(); else onClick?.(); }}
    >
      {children}
    </button>
  );
}

/** Only what the user can correct. A stop or a lock was the user's own step, and the phase shows it. */
const LATE: ReadonlySet<Refusal['why']> = new Set(['input', 'vault', 'stale']);

/** `focus`: for a panel that takes the focus when one of its own buttons goes away. The heading of the main panel is another one, see {@link MainPanel}. */
export function Panel({ title, focus, children }: { readonly title: ReactNode; readonly focus?: RefObject<HTMLSpanElement | null>; readonly children: ReactNode }): ReactNode {
  const id = useId();
  return (
    <section aria-labelledby={id} className="panel">
      <h3 id={id}>{focus === undefined ? title : <span ref={focus} tabIndex={-1}>{title}</span>}</h3>
      {children}
    </section>
  );
}

/** The panel of the phase: its heading takes the focus, and a problem that no control below shows is the first thing in it. */
export function MainPanel({ title, view, flat = false, id: given, children }: {
  readonly title: ReactNode; readonly view: ViewSnapshot; readonly flat?: boolean; readonly id?: string; readonly children: ReactNode;
}): ReactNode {
  const own = useId();
  const id = given ?? own;
  const heading = useContext(MainHeading);
  const { late, placed } = useContext(AnswersContext);
  // The answer of the action comes a moment after its error. Without the wait the error would first be announced here and then below.
  const settled = useDeferredValue(view.error);
  // The phase or the error can already say what went wrong. Then it is said once.
  const said = view.error !== null || ((view.phase.k === 'locked' || view.phase.k === 'no-vault') && view.phase.error !== null);
  return (
    <section aria-labelledby={id} className={flat ? 'rg-flat' : 'panel'}>
      <h3 id={id} ref={heading} tabIndex={-1}>{title}</h3>
      {view.error !== null && view.error === settled && view.error !== placed && <English><SettlementErrorNotice error={view.error} /></English>}
      <Alert>{said ? null : refusalText(late)}</Alert>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------- actions

export interface Action {
  readonly refusal: Refusal | null;
  /** Shows a problem that the panel found itself, or clears the last one. */
  readonly set: (r: Refusal | null) => void;
  /** Waits for the result and keeps a refusal for {@link Refused}. */
  readonly run: <T>(result: ActionResult<T> | Promise<ActionResult<T>>) => Promise<ActionResult<T>>;
}

/** A refusal is shown only in the phase it was given in. */
export function useAction(): Action {
  const { key, now, setLate } = useContext(AnswersContext);
  const [said, setSaid] = useState<{ readonly refusal: Refusal; readonly at: string } | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);
  if (said !== null && said.at !== key) setSaid(null);
  const set = (r: Refusal | null): void => { setSaid(r === null ? null : { refusal: r, at: now() }); };
  return {
    refusal: said !== null && said.at === key ? said.refusal : null, set,
    run: async (result) => {
      set(null);
      setLate(null);
      const r = await result;
      if (shown.current) set(r.ok ? null : r);
      else if (!r.ok && LATE.has(r.why)) setLate(r);
      return r;
    },
  };
}

/** Text of a refusal, or null when it has none here: a closed view, or an error view, which {@link Refused} shows as a whole. */
export function refusalText(r: Refusal | null): ReactNode {
  if (r === null || r.why === 'disposed' || r.why === 'error') return null;
  return r.why === 'input' ? t(INPUT_TEXT[r.code]) : r.why === 'vault' ? t(VAULT_TEXT[r.code]) : t(REFUSAL_TEXT[r.why]);
}

export function Alert({ id, children }: { readonly id?: string; readonly children: ReactNode }): ReactNode {
  return children === null ? null : <p className="notice notice-error" role="alert" id={id}>{children}</p>;
}

/** The error of the snapshot when it is the answer of this action, or null. The controller gives both as the same object, and clears its own when the next action starts. */
export function useOwnError({ refusal }: Pick<Action, 'refusal'>): ViewSnapshot['error'] {
  const { error } = useContext(AnswersContext);
  return error !== null && refusal?.why === 'error' && refusal.view === error ? error : null;
}

/** Answer of an action. It stands next to the control that was used and is brought into the visible area. */
export function Refused({ of }: { readonly of: Pick<Action, 'refusal'> }): ReactNode {
  const { place } = useContext(AnswersContext);
  const box = useRef<HTMLDivElement>(null);
  const { refusal } = of;
  const error = useOwnError(of);
  const text = refusalText(refusal);
  const shown = error !== null || text !== null;
  useLayoutEffect(() => (error === null ? undefined : place(error)), [error, place]);
  useEffect(() => {
    const at = document.activeElement;
    // Not while the user already works in another panel.
    if (shown && box.current !== null && (at === null || at === document.body || at.closest('section')?.contains(box.current) === true || box.current.closest('section')?.contains(at) === true)) box.current.scrollIntoView?.({ block: 'nearest' });
  }, [refusal, shown]);
  return shown ? <div ref={box} className="rg-answer">{error === null ? <Alert>{text}</Alert> : <English><SettlementErrorNotice error={error} /></English>}</div> : null;
}

export const onSubmit = (run: () => void) => (e: FormEvent): void => {
  e.preventDefault();
  run();
};

// ---------------------------------------------------------------- fields

/** An address is one line, so Enter sends the form as in every other field of it. */
function submitOnEnter(e: KeyboardEvent<HTMLTextAreaElement>): void {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  e.currentTarget.form?.requestSubmit();
}

type FieldKind = 'text' | 'amount' | 'address' | 'long' | 'words' | 'pass' | 'new-pass';

/** One labelled field. Nothing typed here is remembered or spell-checked by the browser. */
export function TextField({ id: given, label, kind, value, onChange, onBlur, hint, error = null, readOnly = false }: {
  /** The id of the label is this id with `-l`. */
  readonly id?: string; readonly label: ReactNode; readonly kind: FieldKind; readonly value: string; readonly onChange?: (v: string) => void; readonly onBlur?: () => void;
  readonly hint?: ReactNode; readonly error?: ReactNode; readonly readOnly?: boolean;
}): ReactNode {
  const own = useId();
  const id = given ?? own;
  const described = [error === null ? '' : `${id}-e`, hint === undefined ? '' : `${id}-h`].filter((x) => x !== '').join(' ');
  const pass = kind === 'pass' || kind === 'new-pass';
  const attrs = {
    id, value, readOnly, onBlur, spellCheck: false, autoCapitalize: 'none', autoCorrect: 'off', autoComplete: kind === 'new-pass' ? 'new-password' : 'off',
    'aria-describedby': described === '' ? undefined : described, 'aria-invalid': error === null ? undefined : true,
    onChange: (e: { readonly currentTarget: { readonly value: string } }) => { onChange?.(e.currentTarget.value); },
    ...(pass || kind === 'text' ? {} : { dir: 'ltr' }),
  } as const;
  return (
    <div className="field">
      <label id={`${id}-l`} htmlFor={id}>{label}</label>
      {kind === 'words' || kind === 'long' || kind === 'address'
        ? <textarea {...attrs} rows={kind === 'long' ? 5 : 3} className="mono" onKeyDown={kind === 'address' ? submitOnEnter : undefined} />
        : <input {...attrs} type={pass ? 'password' : 'text'} {...(kind === 'amount' ? { inputMode: 'decimal' as const } : {})} />}
      <Alert id={`${id}-e`}>{error}</Alert>
      {hint !== undefined && <p className="hint" id={`${id}-h`}>{hint}</p>}
    </div>
  );
}

/** A value that must not stay in the page: `take` returns it and empties the field in the same step. */
export interface Secret { readonly value: string; readonly set: (v: string) => void; readonly take: () => string }
export function useSecret(): Secret {
  const [value, set] = useState('');
  return { value, set, take: () => { set(''); return value; } };
}

/** A new passphrase typed twice. `take` gives null, and says why, when the two are not the same. */
export interface NewPassphrase { readonly fields: ReactNode; readonly take: () => string | null; readonly clear: () => void }
export function useNewPassphrase(hint: ReactNode): NewPassphrase {
  const first = useSecret();
  const second = useSecret();
  const [differ, setDiffer] = useState(false);
  const typed = (s: Secret) => (v: string): void => { s.set(v); setDiffer(false); };
  const clear = (): void => { first.take(); second.take(); };
  return {
    clear,
    take: () => {
      if (first.value !== second.value) { setDiffer(true); return null; }
      clear();
      return first.value;
    },
    fields: (
      <>
        <TextField kind="new-pass" label={t('railgun.pass.new')} hint={hint} value={first.value} onChange={typed(first)} />
        <TextField kind="new-pass" label={t('railgun.pass.repeat')} error={differ ? t('railgun.pass.mismatch') : null} value={second.value} onChange={typed(second)} />
      </>
    ),
  };
}

export const WordsField = ({ words }: { readonly words: Secret }): ReactNode => (
  <TextField kind="words" label={t('railgun.words.label')} hint={t('railgun.words.hint')} value={words.value} onChange={words.set} />
);
export const NO_WORDS: Refusal = { ok: false, why: 'input', code: 'words-malformed' };

/**
 * Invoice of a request: the open one of the app, or a pasted link. The passphrase field comes only after the link asked for it, and it
 * belongs to that link: another text empties it, so a passphrase is never sent with a link it was not typed for.
 */
export interface InvoiceFields {
  readonly fields: ReactNode; readonly take: () => InvoiceInput;
  /** The refusal of the form, without a problem of a link that is no longer in the field. */
  readonly refusal: Refusal | null;
}
export function useInvoice({ refusal }: Action): InvoiceFields {
  const [text, setText] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const [lockedLink, setLockedLink] = useState<string | null>(null);
  const pass = useSecret();
  const code = refusal?.why === 'input' ? refusal.code : null;
  if (code === 'invoice-passphrase-needed' && lockedLink !== sent) setLockedLink(sent);
  return {
    refusal: sent !== text && code !== null && ABOUT_LINK.has(code) ? null : refusal,
    take: () => {
      const passphrase = pass.take();
      setSent(text);
      return { text: text.trim() === '' ? null : text, passphrase: passphrase === '' ? null : passphrase };
    },
    fields: (
      <>
        <TextField kind="long" label={t('railgun.invoice.label')} hint={t('railgun.invoice.hint')} value={text} onChange={(v) => { setText(v); pass.set(''); }} />
        {lockedLink === text && <TextField kind="pass" label={t('railgun.invoice.pass')} value={pass.value} onChange={pass.set} />}
      </>
    ),
  };
}
const ABOUT_LINK: ReadonlySet<InputProblem> = new Set(['invoice-missing', 'invoice-invalid', 'invoice-passphrase-needed', 'invoice-passphrase-wrong', 'invoice-unavailable', 'invoice-wrong-chain', 'invoice-wrong-token', 'invoice-already-used']);

/** One tick. The button next to it stays disabled without it. */
export function Tick({ checked, onChange, children }: { readonly checked: boolean; readonly onChange: (v: boolean) => void; readonly children: ReactNode }): ReactNode {
  const id = useId();
  return (
    <label className="check" htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => { onChange(e.currentTarget.checked); }} />
      <span>{children}</span>
    </label>
  );
}

/** "Copy" with the name of what is copied: `of` is the id of the element that names it. */
export function Copy({ text, of }: { readonly text: string; readonly of: string }): ReactNode {
  const id = useId();
  const tr = useI18nOptional() ?? SOURCE_TRANSLATOR;
  return <CopyButton text={text} label={tr.t('railgun.copy')} id={id} ariaLabelledBy={`${id} ${of}`} />;
}

/** Moves the focus to the heading of the main panel when `key` changes, but never out of something outside the view. */
export function useMainFocus(key: string, root: RefObject<HTMLElement | null>, heading: RefObject<HTMLHeadingElement | null>): void {
  const before = useRef(key);
  useEffect(() => {
    if (before.current === key) return;
    before.current = key;
    const at = document.activeElement;
    // Nothing focused, something in the view, or a region around the view. A wallet dialog of the app keeps its focus.
    if (at === null || root.current?.contains(at) === true || at.contains(root.current)) heading.current?.focus();
  }, [key, root, heading]);
}
