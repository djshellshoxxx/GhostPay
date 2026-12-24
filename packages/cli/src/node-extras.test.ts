import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeIo } from './fixtures.testutil.js';
import { nodeOutputState, outputProbe, PipeGuard, stdinIsTerminal, withExtras, type OutputState } from './node-extras.js';

describe('stdin terminal capability', () => {
  it('is false unless the adapter positively reports a terminal', () => {
    const io = makeIo();
    expect(stdinIsTerminal(io)).toBe(false);
    expect(stdinIsTerminal(withExtras(io, {}))).toBe(false);
    expect(stdinIsTerminal(withExtras(io, { stdinIsTerminal: false }))).toBe(false);
    expect(stdinIsTerminal(withExtras(io, { stdinIsTerminal: true }))).toBe(true);
    expect(stdinIsTerminal(Object.assign(makeIo(), { stdinIsTerminal: 1 }) as never)).toBe(false);
  });

  it('adds the capability without changing the adapter or losing its methods', async () => {
    const io = makeIo();
    io.stdinText = 'piped';
    const extended = withExtras(io, { stdinIsTerminal: true });
    expect(extended).not.toBe(io);
    expect('stdinIsTerminal' in io).toBe(false);
    expect(await extended.readStdin()).toBe('piped');
    expect(io.stdinReads).toBe(1);
    expect(extended.nowSeconds()).toBe(io.nowSeconds());
  });

  it('returns the adapter itself when there is nothing to add', () => {
    const io = makeIo();
    expect(withExtras(io, {})).toBe(io);
  });
});

describe('closed output pipe guard', () => {
  it('keeps success when no stream failed', () => {
    expect(new PipeGuard().settle(0)).toBe(0);
  });

  it('turns a successful run into an I/O failure once a stream failed', () => {
    const pipes = new PipeGuard();
    pipes.fail();
    expect(pipes.settle(0)).toBe(3);
    pipes.fail();
    expect(pipes.settle(0)).toBe(3);
  });

  it.each([1, 2, 3, 4, 5, 6])('never changes a nonzero command code %i', (code) => {
    const pipes = new PipeGuard();
    expect(pipes.settle(code)).toBe(code);
    pipes.fail();
    expect(pipes.settle(code)).toBe(code);
  });
});

describe('output probe capability', () => {
  it('is absent unless the adapter provides one', () => {
    const io = makeIo();
    expect(outputProbe(io)).toBeUndefined();
    expect(outputProbe(withExtras(io, { stdinIsTerminal: true }))).toBeUndefined();
  });

  it('is carried by the extended adapter alongside the terminal fact', async () => {
    const state: OutputState = { target: 'absent', parentWritable: true };
    const extended = withExtras(makeIo(), { stdinIsTerminal: false, outputState: () => Promise.resolve(state) });
    expect(stdinIsTerminal(extended)).toBe(false);
    expect(await outputProbe(extended)?.('anything')).toBe(state);
  });
});

describe('real output state', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ghostpay output state '));
    await writeFile(join(dir, 'file.json'), 'x');
    await mkdir(join(dir, 'folder'));
    await symlink(join(dir, 'file.json'), join(dir, 'link.json'));
    await symlink(join(dir, 'nowhere'), join(dir, 'dangling.json'));
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it('reports an absent path in a writable directory', async () => {
    expect(await nodeOutputState(join(dir, 'new.json'))).toEqual({ target: 'absent', parentWritable: true });
  });

  it('reports a regular file, which only --force may replace', async () => {
    expect(await nodeOutputState(join(dir, 'file.json'))).toEqual({ target: 'file', parentWritable: true });
  });

  it('does not follow the final component: directories and symlinks are not replaceable files', async () => {
    expect(await nodeOutputState(join(dir, 'folder'))).toEqual({ target: 'other', parentWritable: true });
    expect(await nodeOutputState(join(dir, 'link.json'))).toEqual({ target: 'other', parentWritable: true });
    expect(await nodeOutputState(join(dir, 'dangling.json'))).toEqual({ target: 'other', parentWritable: true });
  });

  it('reports a missing parent and a parent that is not a directory as not writable', async () => {
    expect(await nodeOutputState(join(dir, 'missing', 'report.json'))).toEqual({ target: 'absent', parentWritable: false });
    expect(await nodeOutputState(join(dir, 'file.json', 'report.json'))).toEqual({ target: 'absent', parentWritable: false });
  });

  it('resolves a relative path against the working directory', async () => {
    const state = await nodeOutputState('ghostpay-output-state-no-such-file.json');
    expect(state).toMatchObject({ target: 'absent' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a read-only parent as not writable', async () => {
    const locked = join(dir, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o500);
    try { expect(await nodeOutputState(join(locked, 'report.json'))).toEqual({ target: 'absent', parentWritable: false }); }
    finally { await chmod(locked, 0o700); }
  });

  it('propagates an unexpected inspection failure instead of guessing', async () => {
    await expect(nodeOutputState(join(dir, 'bad\0name.json'))).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
  });
});
