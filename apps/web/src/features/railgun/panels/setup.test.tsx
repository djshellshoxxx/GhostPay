// @vitest-environment jsdom
// RAILGUN view: start, create, unlock, restore, recovery words, delete, Sepolia.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LOCK_REASONS, UNAVAILABLE_REASONS, type ActionResult, type Phase, type RailgunController } from '../contract';
import { createRailgunDeps } from '../flow/deps';
import { FAKE_WORDS, createFakeController } from '../controller.testutil';
import { RailgunView } from '../RailgunView';
import { button, mount, tx, type Mounted } from './panels.testutil';
import type { VaultProblem } from './texts';

const WORDS = FAKE_WORDS.join(' ');
const PASS = 'fake passphrase 01';
const type = (label: string, value: string, root: HTMLElement = document.body): void => { fireEvent.change(within(root).getByLabelText(label), { target: { value } }); };
const valueOf = (label: string, root: HTMLElement = document.body): string => within(root).getByLabelText<HTMLInputElement>(label).value;
const region = (key: string): HTMLElement => screen.getByRole('region', { name: tx(key) });
const phase = (m: Mounted, p: Phase): void => { m.show({ ...m.controller.getSnapshot(), phase: p }); };
const never = (): Promise<never> => new Promise(() => undefined);
const last = (m: Mounted): unknown => m.actions.at(-1);

describe('RailgunView', () => {
  it('shows that it checks until the controller is there, then the panels', async () => {
    const { controller } = await createFakeController('locked');
    let given: RailgunController | null = null;
    const view = (): React.ReactNode => <RailgunView useController={() => given} />;
    const { rerender } = render(view());
    expect(screen.getByRole('status').textContent).toBe(tx('loading'));
    given = controller;
    rerender(view());
    expect(button(tx('unlock.button'))).toBeTruthy();
    expect(screen.queryByText(tx('loading'))).toBeNull();
  });

});

describe('SetupPanel', () => {
  it('names each reason why the view is closed, and can check again', async () => {
    const m = await mount('unavailable');
    const seen = new Set<string>();
    for (const why of UNAVAILABLE_REASONS) {
      phase(m, { k: 'unavailable', why });
      seen.add(m.container.textContent ?? '');
      expect(m.container.textContent).toContain(tx(`unavailable.${why.replace(/-(.)/g, (_, c: string) => c.toUpperCase())}`));
    }
    expect(seen.size).toBe(UNAVAILABLE_REASONS.length);
    await m.user.click(button(tx('again')));
    expect(last(m)).toMatchObject({ name: 'recheck', allowed: true });
  });

  it('shows the missing browser features and the reason for one tab only', async () => {
    const m = await mount('unsupported');
    const p = m.controller.getSnapshot().phase;
    if (p.k !== 'unsupported') throw new Error('fixture');
    expect(m.container.textContent).toContain(p.view.summary);
    m.show('elsewhere');
    expect(m.container.textContent).toContain(tx('setup.elsewhere'));
    await m.user.click(button(tx('again')));
    expect(last(m)).toMatchObject({ name: 'recheck' });
  });
});

describe('W4-KEYS-2: a wallet behind a closed start check', () => {
  it('can be deleted there, and only while there is one', async () => {
    const m = await mount('unavailable-with-wallet');
    await m.user.click(button(tx('danger.button')));
    await m.user.click(screen.getByRole('checkbox', { name: tx('danger.understood') }));
    await m.user.click(button(tx('danger.confirm')));
    expect(last(m)).toMatchObject({ name: 'wipeAll', args: [{ understood: true }], allowed: true });
    for (const k of ['unavailable', 'unsupported', 'elsewhere', 'checking'] as const) {
      m.show(k);
      expect(screen.queryByRole('region', { name: tx('h.danger') }), k).toBeNull();
    }
    m.show('unsupported');
    m.patch({ stored: true });
    expect(button(tx('danger.button'))).toBeTruthy();
    m.show('elsewhere');
    m.patch({ stored: true });
    expect(screen.queryByRole('region', { name: tx('h.danger') })).toBeNull();
  });
});

describe('UnlockPanel', () => {
  it('makes a wallet only with two equal passphrases, and empties both fields before the answer', async () => {
    const m = await mount('no-vault');
    const form = region('h.create');
    m.answer('createWallet', never);
    type(tx('pass.new'), PASS, form);
    type(tx('pass.repeat'), 'other', form);
    await m.user.click(button(tx('create.button')));
    expect(within(form).getByRole('alert').textContent).toBe(tx('pass.mismatch'));
    expect(m.called()).not.toContain('createWallet');
    type(tx('pass.repeat'), PASS, form);
    expect(within(form).queryByRole('alert')).toBeNull();
    await m.user.click(button(tx('create.button')));
    expect(last(m)).toMatchObject({ name: 'createWallet', args: [PASS] });
    expect([valueOf(tx('pass.new'), form), valueOf(tx('pass.repeat'), form)]).toEqual(['', '']);
  });

  it('shows a refused passphrase next to the field', async () => {
    const m = await mount('no-vault');
    const form = region('h.create');
    m.answer('createWallet', { ok: false, why: 'vault', code: 'weak-passphrase' });
    type(tx('pass.new'), 'short', form);
    type(tx('pass.repeat'), 'short', form);
    await m.user.click(button(tx('create.button')));
    expect((await within(form).findByRole('alert')).textContent).toBe(tx('vault.weakPassphrase'));
  });

  it('V3-ASM-F1: before a restore, the first look at the words and a deletion, the view says that a restored wallet is for looking only', async () => {
    // The text and the switch belong together. When the owner allows the loss to be accepted, this test and the text have to change.
    const side = (): never => { throw new Error('not used'); };
    expect(createRailgunDeps(side).policy).toEqual({ allowAcceptedJournalLoss: false });
    expect(tx('restore.viewOnly')).toMatch(/In this version a restored wallet can only be viewed, with or without a backup file.*does not send payments from it.*another RAILGUN wallet app/);
    expect(tx('danger.understood')).toMatch(/this version cannot pay from a restored wallet/);
    expect(tx('backup.text')).toMatch(/does not bring back the ability to pay/);
    // V4-FIXAPP-4: these say it without a condition too.
    expect(tx('block.journalLost')).toMatch(/so this wallet can only be viewed/);
    expect(tx('backup.browser')).toMatch(/in this version a restored wallet can only be viewed/);
    expect(tx('backup.rollback')).toMatch(/That wallet can then only be viewed/);
    const m = await mount('no-vault');
    const form = region('h.restore');
    for (const how of ['restore.fromFile', 'restore.fromWords']) {
      await m.user.click(within(form).getByRole('radio', { name: tx(how) }));
      expect(form.textContent, how).toContain(tx('restore.viewOnly'));
    }
    m.show('seed-show');
    expect(m.container.textContent).toContain(tx('restore.viewOnly'));
    m.show('ready');
    expect(region('h.backupFile').textContent).toContain(tx('restore.viewOnly'));
    expect(region('h.danger').textContent).toContain(tx('restore.viewOnly'));
    await m.user.click(button(tx('danger.button')));
    const ask = screen.getByRole('alertdialog');
    expect(document.getElementById(ask.getAttribute('aria-describedby') ?? '')?.textContent).toContain(tx('restore.viewOnly'));
  });

  it('restores from the words alone and says what is lost', async () => {
    const m = await mount('no-vault');
    const form = region('h.restore');
    await m.user.click(within(form).getByRole('radio', { name: tx('restore.fromWords') }));
    expect(form.textContent).toContain(tx('restore.wordsOnly'));
    expect(within(form).queryByLabelText(tx('restore.file'))).toBeNull();
    m.answer('restore', never);
    type(tx('words.label'), ` ${WORDS} `, form);
    type(tx('pass.new'), PASS, form);
    type(tx('pass.repeat'), PASS, form);
    await m.user.click(button(tx('restore.button')));
    expect(last(m)).toMatchObject({ name: 'restore', args: [{ kind: 'words', words: ` ${WORDS} `, passphrase: PASS }] });
    expect([valueOf(tx('words.label'), form), valueOf(tx('pass.new'), form), valueOf(tx('pass.repeat'), form)]).toEqual(['', '', '']);
  });

  it('restores from a file with its own passphrase, and empties every field in the step that starts it', async () => {
    const m = await mount('no-vault');
    const form = region('h.restore');
    const file = new File(['{"synthetic":"backup"}'], 'x.json', { type: 'application/json' });
    let read: ((t: string) => void) | undefined;
    file.text = () => new Promise((r) => { read = r; });
    const fill = (): void => {
      type(tx('words.label'), WORDS, form);
      type(tx('pass.new'), PASS, form);
      type(tx('pass.repeat'), PASS, form);
      type(tx('restore.filePass'), 'file passphrase', form);
    };
    fill();
    await m.user.click(button(tx('restore.button')));
    expect(within(form).getByRole('alert').textContent).toBe(tx('restore.needFile'));
    expect(m.called()).not.toContain('restore');
    fill();
    // The file is read when it is chosen, not after the words were taken (V3-PANELS-3).
    await m.user.upload(within(form).getByLabelText(tx('restore.file')), file);
    await act(async () => { read?.('{"synthetic":"backup"}'); await Promise.resolve(); });
    m.answer('restore', () => new Promise(() => undefined));
    await m.user.click(button(tx('restore.button')));
    expect(['words.label', 'pass.new', 'pass.repeat', 'restore.filePass'].map((k) => valueOf(tx(k), form))).toEqual(['', '', '', '']);
    expect(last(m)).toMatchObject({ name: 'restore', args: [{ kind: 'file', words: WORDS, passphrase: PASS, file: { text: '{"synthetic":"backup"}', passphrase: 'file passphrase' } }] });
  });

  it('reads no file that is far too large, and says when a file cannot be read', async () => {
    const m = await mount('no-vault');
    const form = region('h.restore');
    const send = async (file: File): Promise<string | null> => {
      type(tx('words.label'), WORDS, form);
      type(tx('pass.new'), PASS, form);
      type(tx('pass.repeat'), PASS, form);
      type(tx('restore.filePass'), 'file passphrase', form);
      await m.user.upload(within(form).getByLabelText(tx('restore.file')), file);
      await m.user.click(button(tx('restore.button')));
      return (await within(form).findByRole('alert')).textContent;
    };
    const big = new File(['x'], 'big.json');
    Object.defineProperty(big, 'size', { value: 9 * 1024 * 1024 });
    big.text = () => Promise.reject(new Error('must not be read'));
    expect(await send(big)).toBe(tx('vault.corrupt'));
    const bad = new File(['x'], 'bad.json');
    bad.text = () => Promise.reject(new Error('gone'));
    expect(await send(bad)).toBe(tx('restore.fileUnread'));
    expect(m.called()).not.toContain('restore');
  });

  it('says why the last create or restore left nothing: a wrong passphrase means the file', async () => {
    const m = await mount('no-vault');
    phase(m, { k: 'no-vault', error: 'wrong-passphrase' });
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([tx('restore.wrongFile')]);
    phase(m, { k: 'no-vault', error: 'quota' });
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([tx('vault.quota')]);
  });

  it('unlocks, empties the field before the answer, and shows each reason once', async () => {
    const m = await mount('locked');
    let answer: ((r: ActionResult) => void) | undefined;
    m.answer('unlock', () => new Promise((r) => { answer = r; }));
    type(tx('pass.label'), PASS);
    await m.user.click(button(tx('unlock.button')));
    expect(last(m)).toMatchObject({ name: 'unlock', args: [PASS] });
    expect(valueOf(tx('pass.label'))).toBe('');
    m.show('locked-wrong-passphrase');
    await act(async () => { answer?.({ ok: false, why: 'vault', code: 'wrong-passphrase' }); await Promise.resolve(); });
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([tx('vault.wrongPassphrase')]);
    const codes: [VaultProblem | (typeof LOCK_REASONS)[number], string][] = [
      ['corrupt', 'vault.corrupt'], ['newer-version', 'vault.newerVersion'], ['unavailable', 'vault.unavailable'],
      ['too-many-word-attempts', 'lockReason.tooManyWords'], ['runtime-stopped', 'lockReason.runtimeStopped'], ['tab-lock-lost', 'lockReason.tabLockLost'],
    ];
    for (const [error, key] of codes) {
      phase(m, { k: 'locked', error });
      expect(m.container.textContent, error).toContain(tx(key));
    }
  });

  it('says what it is doing while it opens, and leads back after a stop', async () => {
    const m = await mount('unlocking');
    for (const doing of ['create', 'open', 'import'] as const) {
      phase(m, { k: 'unlocking', doing });
      expect(m.container.textContent).toContain(tx(`unlocking.${doing}`));
    }
    m.show('failed');
    const p = m.controller.getSnapshot().phase;
    expect(m.container.textContent).toContain(p.k === 'failed' ? p.view.summary : '-');
    await m.user.click(button(tx('failed.button')));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });
});

describe('SeedPanel', () => {
  it('T4 shows the words only on request, as an English list, with no copy, print or download', async () => {
    const m = await mount('seed-show');
    expect(m.called()).not.toContain('revealSeed');
    expect(button(tx('seed.written')).disabled).toBe(true);
    await m.user.click(button(tx('seed.show')));
    const list = m.container.querySelector('ol.rg-seed');
    expect([list?.getAttribute('lang'), list?.getAttribute('dir')]).toEqual(['en', 'ltr']);
    expect([...(list?.querySelectorAll('li') ?? [])].map((li) => li.textContent)).toEqual([...FAKE_WORDS]);
    expect(screen.queryByRole('button', { name: /copy|print|download|save/i })).toBeNull();
    for (const k of ['seed.why', 'seed.once', 'seed.noCopy']) expect(m.container.textContent).toContain(tx(k));
    expect(m.container.textContent).not.toMatch(/wiped|erased from memory/i);
    await m.user.click(button(tx('seed.hide')));
    expect(m.container.querySelector('ol.rg-seed')).toBeNull();
    // Hidden again, but seen once: the user can go on.
    await m.user.click(button(tx('seed.written')));
    expect(last(m)).toMatchObject({ name: 'seedWritten', allowed: true });
  });

  it.each([
    ['the window loses the focus', () => { fireEvent.blur(window); }],
    ['the page is hidden', () => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); fireEvent(document, new Event('visibilitychange')); }],
  ])('T4 hides the words when %s', async (_name, leave) => {
    try {
      const m = await mount('seed-show');
      await m.user.click(button(tx('seed.show')));
      act(leave);
      expect(m.container.innerHTML).not.toContain(FAKE_WORDS[0]);
      expect(button(tx('seed.show'))).toBeTruthy();
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  it('takes the typed words, empties the field before the answer, and counts the attempts', async () => {
    const m = await mount('seed-confirm');
    phase(m, { k: 'seed-confirm', purpose: 'first', attemptsLeft: 5, canShowAgain: true });
    expect(m.container.textContent).toContain(tx('seed.attempts', { count: 5 }));
    m.answer('confirmSeed', { ok: false, why: 'input', code: 'words-wrong' });
    type(tx('words.label'), WORDS);
    fireEvent.click(button(tx('seed.confirm')));
    expect(last(m)).toMatchObject({ name: 'confirmSeed', args: [WORDS] });
    expect(valueOf(tx('words.label'))).toBe('');
    expect((await screen.findByRole('alert')).textContent).toBe(tx('input.wordsWrong'));
    phase(m, { k: 'seed-confirm', purpose: 'first', attemptsLeft: 1, canShowAgain: true });
    expect(m.container.textContent).toContain('1 attempt left.');
    await m.user.click(button(tx('seed.again')));
    expect(last(m)).toMatchObject({ name: 'showSeedAgain', allowed: true });
  });

  it('says what is left when the words cannot be shown again, and offers the way back only for a repeated check', async () => {
    const m = await mount('seed-confirm-lost');
    expect(screen.queryByRole('button', { name: tx('seed.again') })).toBeNull();
    expect(screen.queryByRole('button', { name: tx('back') })).toBeNull();
    expect(m.container.textContent).toContain(tx('seed.lostFirst'));
    expect(button(tx('danger.button'))).toBeTruthy();
    m.show('seed-recheck');
    expect(m.container.textContent).toContain(tx('seed.recheck'));
    expect(m.container.textContent).toContain(tx('seed.lostRecheck'));
    expect(m.container.textContent).not.toContain(tx('seed.lostFirst'));
    await m.user.click(button(tx('back')));
    expect(last(m)).toMatchObject({ name: 'back', allowed: true });
  });
});

describe('DangerPanel', () => {
  it('deletes only after a tick in a dialog that starts on Cancel and closes with Escape', async () => {
    const m = await mount('ready');
    const open = button(tx('danger.button'));
    await m.user.click(open);
    const dialog = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: tx('cancel') }));
    const go = within(dialog).getByRole<HTMLButtonElement>('button', { name: tx('danger.confirm') });
    expect(go.disabled).toBe(true);
    await m.user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(button(tx('danger.button')));
    await m.user.click(button(tx('danger.button')));
    expect(within(screen.getByRole('alertdialog')).getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
    await m.user.click(screen.getByRole('checkbox', { name: tx('danger.understood') }));
    await m.user.click(button(tx('danger.confirm')));
    expect(last(m)).toMatchObject({ name: 'wipeAll', args: [{ understood: true }], allowed: true });
    expect(region('h.danger').textContent).toContain(tx('danger.text'));
  });

  it('is there in each phase that can delete, and nowhere else', async () => {
    const m = await mount('ready');
    for (const k of ['locked', 'seed-show', 'seed-confirm', 'needs-recovery', 'loss-review', 'ready'] as const) {
      m.show(k);
      expect(screen.queryByRole('button', { name: tx('danger.button') }), k).not.toBeNull();
    }
    for (const k of ['no-vault', 'compose', 'review', 'wallet', 'restoring', 'wiping', 'submitted'] as const) {
      m.show(k);
      expect(screen.queryByRole('button', { name: tx('danger.button') }), k).toBeNull();
    }
  });

  it('says that a failed deletion is not finished, and tries again', async () => {
    const m = await mount('wipe-failed');
    expect(m.container.textContent).toContain(tx('danger.failed'));
    await m.user.click(button(tx('danger.retry')));
    expect(last(m)).toMatchObject({ name: 'wipeAll', args: [{ understood: true }], allowed: true });
    m.show('wiping');
    expect(m.container.textContent).toContain(tx('danger.wiping'));
  });
});

describe('SepoliaPanel', () => {
  it('asks only after a press, on a button that names who sees it', async () => {
    const m = await mount('locked');
    expect(m.called()).not.toContain('checkSepolia');
    expect(tx('sepolia.button')).toMatch(/RPC provider sees/);
    m.answer('checkSepolia', { ok: false, why: 'input', code: 'no-sepolia-rpc' });
    await m.user.click(button(tx('sepolia.button')));
    expect(last(m)).toMatchObject({ name: 'checkSepolia', allowed: true });
    expect((await within(region('h.sepolia')).findByRole('alert')).textContent).toBe(tx('input.noSepoliaRpc'));
  });

  it('shows the result with block, fees and hashes, or the problem', async () => {
    const m = await mount('sepolia-matches');
    const s = m.controller.getSnapshot().sepolia;
    const panel = region('h.sepolia');
    expect(panel.textContent).toContain(tx('sepolia.matches', { block: '7000000' }));
    expect(panel.textContent).toContain(tx('sepolia.fees', { shield: 25, unshield: 25 }));
    for (const x of [s.proxy, s.proxyCodeHash, s.implementation, s.implementationCodeHash]) expect(panel.textContent).toContain(x);
    m.show('sepolia-failed');
    expect(region('h.sepolia').textContent).toContain(tx('sepolia.failed'));
    expect(region('h.sepolia').textContent).toContain(m.controller.getSnapshot().sepolia.error?.nextAction);
    m.patch({ sepolia: { ...s, status: 'checking' } });
    expect(region('h.sepolia').textContent).toContain(tx('sepolia.checking'));
    expect(button(tx('sepolia.button')).getAttribute('aria-disabled')).toBe('true'); // W4-PEOPLE-04: it keeps the focus
  });
});
