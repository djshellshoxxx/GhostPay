import { Fragment, useState, type FormEvent, type ReactNode } from 'react';
import { Field, Notice } from '../../../components/Common';
import { PrivacyProfileEditor } from './PrivacyProfileEditor';
import {
  cancelDraft, createReviewState, fixtureReviewBinding, restoreDraft, type ReviewBinding, type ReviewState,
} from './profileReview';

type Role = ReviewBinding['role'];

/** Synthetic Settings fixture. Preferences are local to this mount and carry no execution authority. */
export default function PrivacyProfilesFixture(): ReactNode {
  const [role, setRole] = useState<Role>('payer');
  const [states, setStates] = useState<Record<Role, ReviewState>>(() => ({
    payer: createReviewState(),
    seller: createReviewState(),
  }));
  const binding = fixtureReviewBinding(role);
  const active = states[role];

  function changeRole(next: Role): void {
    if (next === role) return;
    setStates(current => ({ ...current, [role]: cancelDraft(current[role]) }));
    setRole(next);
  }

  function update(updateState: (current: ReviewState) => ReviewState): void {
    setStates(current => ({ ...current, [role]: updateState(current[role]) }));
  }

  function importText(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const text = new FormData(event.currentTarget).get('privacy-profile');
    if (typeof text === 'string') update(current => restoreDraft(current, text, binding));
  }

  return <>
    <Field label="Fixture role">
      {(id, description) => <select id={id} aria-describedby={description} value={role}
        onChange={event => changeRole(event.currentTarget.value === 'seller' ? 'seller' : 'payer')}>
        <option value="payer">Payer</option>
        <option value="seller">Seller</option>
      </select>}
    </Field>
    <Fragment key={role}>
      <PrivacyProfileEditor state={active} binding={binding} onStateChange={update} />
      <form onSubmit={importText}>
        <Field label="Import fixture preferences" hint="Use a synthetic version 1 or version 2 preference record.">
          {(id, description) => <textarea id={id} name="privacy-profile" aria-describedby={description} rows={3} required
            defaultValue={active.rejected?.original} spellCheck={false} autoComplete="off" />}
        </Field>
        <button className="btn" type="submit">Review imported preferences</button>
        {active.rejected !== null && <Notice kind="error">
          <p>Import rejected. Your entered text remains available and your reviewed preferences are unchanged.</p>
          <ul>{[...new Set(active.rejected.errors.map(error => error.code))].map(code => <li key={code}>{code}</li>)}</ul>
        </Notice>}
      </form>
    </Fragment>
  </>;
}
