import { describe, expect, it } from 'vitest';
import { makeIo } from './fixtures.testutil.js';
import { PipeGuard, stdinIsTerminal, withExtras } from './node-extras.js';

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
