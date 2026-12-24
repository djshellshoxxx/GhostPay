import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { displayMessage, type DisplayMessage } from '../lib/errors';

/** Focus the rejected control after its explanation has rendered. Keep private endpoint drafts out of form serialization. */
export function useSettingsValidation() {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const controls = useRef(new Map<string, HTMLElement>());
  const [issue, setIssue] = useState<{ field: string; text: DisplayMessage }>();
  useLayoutEffect(() => {
    if (issue !== undefined) controls.current.get(issue.field)?.focus();
  }, [issue]);
  const clear = useCallback(() => setIssue(undefined), []);
  return {
    clear,
    reject: (field: string, text: DisplayMessage): boolean => {
      if (!controls.current.has(field)) return false;
      setIssue({ field, text });
      return true;
    },
    fieldError: (field: string) => issue?.field === field ? displayMessage(issue.text, t) : undefined,
    control: (field: string) => ({
      ref: (element: HTMLElement | null): void => {
        if (element === null) controls.current.delete(field);
        else controls.current.set(field, element);
      },
      'aria-invalid': issue?.field === field || undefined,
    }),
  };
}
