// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextHelp } from './ContextHelp';
import { Field } from './Common';

afterEach(cleanup);

describe('contextual help', () => {
  // Other code (styles, e2e specs, container event handlers) relies on this DOM contract; do not rename without updating them.
  it('exposes the stable DOM and prop contract: .context-help root, role=tooltip text, label/children/id', () => {
    render(<ContextHelp label="About receipts" id="receipts-help">Keep the original digital receipt.</ContextHelp>);
    const roots = document.querySelectorAll('.context-help');
    expect(roots).toHaveLength(1);
    const root = roots[0] as HTMLElement;
    const button = within(root).getByRole('button', { name: 'About receipts' });
    expect(root.contains(button)).toBe(true);
    const tip = within(root).getByRole('tooltip', { hidden: true });
    expect(root.contains(tip)).toBe(true);
    expect(tip.id).toBe('receipts-help');
    expect(tip.textContent).toBe('Keep the original digital receipt.');
    expect(button.getAttribute('aria-describedby')).toBe('receipts-help');
    expect(button.getAttribute('aria-controls')).toBe('receipts-help');
    const events: string[] = [];
    const record = (event: Event): void => { events.push(`${event.type}:${(event.target as Element).closest('.context-help') === null ? 'outside' : 'inside'}`); };
    document.addEventListener('click', record);
    try { fireEvent.click(button); } finally { document.removeEventListener('click', record); }
    expect(events).toEqual(['click:inside']);
  });

  it('generates a distinct tooltip id when none is supplied', () => {
    render(<ContextHelp label="About RPC">The RPC provider sees your requests.</ContextHelp>);
    const tip = screen.getByRole('tooltip', { hidden: true });
    expect(tip.id).not.toBe('');
    expect(screen.getByRole('button', { name: 'About RPC' }).getAttribute('aria-describedby')).toBe(tip.id);
  });

  // Hover dismissal keeps the in-flow space until the next interaction so a control below cannot move under the pointer.
  describe('reserved hover space', () => {
    const hoverThenLeave = (): HTMLElement => {
      render(<ContextHelp label="About receipts">Keep the original digital receipt.</ContextHelp>);
      const root = document.querySelector('.context-help') as HTMLElement;
      fireEvent.pointerEnter(root);
      expect(screen.getByRole('tooltip').hasAttribute('hidden')).toBe(false);
      fireEvent.pointerLeave(root);
      return root;
    };
    const spacer = (): Element | null => document.querySelector('.context-help-space');

    it('keeps an aria-hidden spacer while the explanation is hidden after the pointer leaves', () => {
      hoverThenLeave();
      expect(screen.getByRole('tooltip', { hidden: true }).hasAttribute('hidden')).toBe(true);
      expect(spacer()?.getAttribute('aria-hidden')).toBe('true');
      expect(spacer()?.textContent).toBe('Keep the original digital receipt.');
    });

    it('removes the spacer after the press ends (task queued at mouseup)', () => {
      vi.useFakeTimers();
      try {
        hoverThenLeave();
        expect(spacer()).not.toBeNull();
        fireEvent.mouseUp(document.body);
        expect(spacer()).not.toBeNull();
        act(() => { vi.runAllTimers(); });
        expect(spacer()).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    it('removes the spacer on keydown, on resize and on re-entry', () => {
      const root = hoverThenLeave();
      fireEvent.keyDown(document.body, { key: 'a' });
      expect(spacer()).toBeNull();
      fireEvent.pointerEnter(root);
      fireEvent.pointerLeave(root);
      expect(spacer()).not.toBeNull();
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(spacer()).toBeNull();
      fireEvent.pointerEnter(root);
      fireEvent.pointerLeave(root);
      fireEvent.pointerEnter(root);
      expect(spacer()).toBeNull();
    });
  });

  it('opens on keyboard focus, dismisses with Escape without moving focus, and can be reopened', async () => {
    const user = userEvent.setup();
    render(<><ContextHelp label="About receipts">Keep the original digital receipt.</ContextHelp><button>Next control</button></>);
    const button = screen.getByRole('button', { name: 'About receipts' });
    const tip = screen.getByRole('tooltip', { hidden: true });
    expect(tip.hasAttribute('hidden')).toBe(true);
    expect(button.getAttribute('aria-describedby')).toBe(tip.id);
    await user.tab();
    expect(document.activeElement).toBe(button);
    expect(screen.getByRole('tooltip').textContent).toBe('Keep the original digital receipt.');
    await user.keyboard('{Escape}');
    expect(tip.hasAttribute('hidden')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    expect(tip.hasAttribute('hidden')).toBe(false);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Next control' }));
    expect(tip.hasAttribute('hidden')).toBe(true);
  });

  // The explanation is in the page flow above the next control, so closing it moves that control up, at high zoom off screen.
  it('keeps the control that keyboard focus moved to on screen when the explanation above it closes', async () => {
    await new Promise((resolve) => { requestAnimationFrame(resolve); }); // A frame an earlier test asked for.
    const scrolled = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    try {
      const user = userEvent.setup();
      render(<><ContextHelp label="About receipts">Keep the original digital receipt.</ContextHelp><button>Next control</button></>);
      await user.tab();
      await user.tab();
      await vi.waitFor(() => { expect(scrolled).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' }); });
      expect(scrolled.mock.contexts[0]).toBe(screen.getByRole('button', { name: 'Next control' }));
      scrolled.mockClear();
      await user.tab({ shift: true });
      await user.keyboard('{Escape}');
      await user.tab();
      await new Promise((resolve) => { requestAnimationFrame(resolve); });
      expect(scrolled).not.toHaveBeenCalled(); // Already closed: nothing moved.
    } finally { Reflect.deleteProperty(Element.prototype, 'scrollIntoView'); }
  });

  it('leaves the page alone when focus has already moved on by the next frame', async () => {
    const scrolled = vi.fn();
    const frames: FrameRequestCallback[] = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    try {
      const user = userEvent.setup();
      render(<><ContextHelp label="About receipts">Keep the original digital receipt.</ContextHelp><button>First</button><button>Second</button></>);
      await user.tab();
      await user.tab();
      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Second' }));
      expect(frames).toHaveLength(1);
      frames[0]?.(0);
      expect(scrolled).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('cancels a pending blur scroll frame on unmount and does not scroll', async () => {
    const scrolled = vi.fn();
    const cancelFrame = vi.fn();
    const frames: FrameRequestCallback[] = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    try {
      const user = userEvent.setup();
      const view = (showHelp: boolean) => <>{showHelp ? <ContextHelp label="About receipts">Keep the original digital receipt.</ContextHelp> : null}<button>Next control</button></>;
      const { rerender } = render(view(true));
      await user.tab();
      await user.tab();
      const next = screen.getByRole('button', { name: 'Next control' });
      expect(document.activeElement).toBe(next);
      expect(frames).toHaveLength(1);
      rerender(view(false));
      expect(document.querySelector('.context-help')).toBeNull();
      expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(1);
      expect(document.activeElement).toBe(next);
      frames[0]?.(0);
      expect(scrolled).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('cancels a prior pending blur scroll frame when a second blur schedules a new one', async () => {
    const scrolled = vi.fn();
    const cancelFrame = vi.fn();
    const frames: FrameRequestCallback[] = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    try {
      const user = userEvent.setup();
      render(<><ContextHelp label="About receipts">Keep the original digital receipt.</ContextHelp><button>First</button><button>Second</button></>);
      const second = screen.getByRole('button', { name: 'Second' });
      await user.tab();
      await user.tab();
      expect(frames).toHaveLength(1);
      await user.tab({ shift: true });
      act(() => { second.focus(); });
      expect(frames).toHaveLength(2);
      expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(1);
      expect(document.activeElement).toBe(second);
      frames[0]?.(0);
      expect(scrolled).not.toHaveBeenCalled();
      frames[1]?.(0);
      expect(scrolled).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' });
      expect(scrolled.mock.contexts[0]).toBe(second);
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('scrolls the newly focused control on the scheduled blur frame and clears the pending ref', async () => {
    const scrolled = vi.fn();
    const cancelFrame = vi.fn();
    const frames: FrameRequestCallback[] = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    try {
      const user = userEvent.setup();
      const { unmount } = render(<><ContextHelp label="About receipts">Keep the original digital receipt.</ContextHelp><button>Next control</button></>);
      await user.tab();
      await user.tab();
      const next = screen.getByRole('button', { name: 'Next control' });
      expect(document.activeElement).toBe(next);
      expect(frames).toHaveLength(1);
      frames[0]?.(0);
      expect(scrolled).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' });
      expect(scrolled.mock.contexts[0]).toBe(next);
      unmount();
      expect(cancelFrame).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('remains available while the pointer crosses from the trigger into its explanation', () => {
    render(<ContextHelp label="About RPC">The RPC provider sees your requests.</ContextHelp>);
    const root = screen.getByRole('button').parentElement!;
    fireEvent.pointerEnter(root, { pointerType: 'mouse' });
    const tip = screen.getByRole('tooltip');
    fireEvent.pointerEnter(tip, { pointerType: 'mouse' });
    expect(tip.hasAttribute('hidden')).toBe(false);
    fireEvent.pointerLeave(root, { pointerType: 'mouse' });
    expect(tip.hasAttribute('hidden')).toBe(true);
  });

  it('retains hovered help when keyboard focus leaves and closes it when the pointer leaves too', async () => {
    const user = userEvent.setup();
    render(<><ContextHelp label="About RPC">The RPC provider sees your requests.</ContextHelp><button>Next control</button></>);
    const button = screen.getByRole('button', { name: 'About RPC' });
    const root = button.parentElement!;
    const tip = screen.getByRole('tooltip', { hidden: true });
    fireEvent.pointerEnter(root, { pointerType: 'mouse' });
    await user.tab();
    await user.keyboard('{Enter}');
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Next control' }));
    expect(tip.hasAttribute('hidden')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.pointerLeave(root, { pointerType: 'mouse' });
    expect(tip.hasAttribute('hidden')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('supports tap toggling and outside dismissal without a hover prerequisite', () => {
    render(<><ContextHelp label="About public pairing">Public configuration does not contain private keys.</ContextHelp><button>Outside</button></>);
    const button = screen.getByRole('button', { name: 'About public pairing' });
    const tip = screen.getByRole('tooltip', { hidden: true });
    fireEvent.click(button);
    expect(tip.hasAttribute('hidden')).toBe(false);
    fireEvent.click(button);
    expect(tip.hasAttribute('hidden')).toBe(true);
    fireEvent.click(button);
    expect(tip.hasAttribute('hidden')).toBe(false);
    // A whole outside tap: dismissal happens at its click, after the tapped control was activated.
    const outside = screen.getByRole('button', { name: 'Outside' });
    fireEvent.pointerDown(outside, { pointerType: 'touch' });
    fireEvent.pointerUp(outside, { pointerType: 'touch' });
    fireEvent.click(outside);
    expect(tip.hasAttribute('hidden')).toBe(true);
  });

  it('keeps an open in-flow explanation in place while a control below it is pressed, so the click still lands', () => {
    // The explanation is in the page flow: hiding it at pointerdown moves the pressed control away before the release,
    // and the click then lands elsewhere or nowhere (a keystore "Decrypt and load" press did nothing).
    let submitted = 0;
    render(<><ContextHelp label="About keystore files">Choose the original encrypted keystore.</ContextHelp><button type="button" onClick={() => { submitted += 1; }}>Decrypt and load</button></>);
    const help = screen.getByRole('button', { name: 'About keystore files' });
    const tip = screen.getByRole('tooltip', { hidden: true });
    const below = screen.getByRole('button', { name: 'Decrypt and load' });
    for (const pointerType of ['mouse', 'touch'] as const) {
      fireEvent.click(help);
      expect(tip.hasAttribute('hidden')).toBe(false);
      fireEvent.pointerDown(below, { pointerType });
      expect(tip.hasAttribute('hidden')).toBe(false);
      fireEvent.pointerUp(below, { pointerType });
      expect(tip.hasAttribute('hidden')).toBe(false);
      fireEvent.click(below);
      expect(tip.hasAttribute('hidden')).toBe(true);
      expect(help.getAttribute('aria-expanded')).toBe('false');
    }
    expect(submitted).toBe(2);
  });

  it('keeps field hints and help attached to the control, including when it is disabled', () => {
    render(<Field label="Receipt file" hint="JSON file" help={{ label: 'About receipt files', text: 'A signature is not independent payment verification.' }}>{(id, describedBy) => <input id={id} disabled aria-describedby={describedBy} />}</Field>);
    const input = screen.getByLabelText('Receipt file');
    const ids = input.getAttribute('aria-describedby')!.split(' ');
    expect(ids).toHaveLength(2);
    expect(document.getElementById(ids[0]!)?.textContent).toBe('JSON file');
    expect(document.getElementById(ids[1]!)?.textContent).toBe('A signature is not independent payment verification.');
    expect(screen.getByRole('button', { name: 'About receipt files' }).hasAttribute('disabled')).toBe(false);
  });

  it('uses independent descriptions and renders supplied help as text through updates', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<><ContextHelp label="First">First explanation</ContextHelp><ContextHelp label="Second">Second explanation</ContextHelp></>);
    const buttons = screen.getAllByRole('button');
    expect(buttons[0]?.getAttribute('aria-describedby')).not.toBe(buttons[1]?.getAttribute('aria-describedby'));
    await user.click(buttons[0]!);
    expect(screen.getAllByRole('tooltip')).toHaveLength(1);
    rerender(<><ContextHelp label="Primero">{'<script>untrusted()</script>'}</ContextHelp><ContextHelp label="Second">Second explanation</ContextHelp></>);
    const first = screen.getByRole('button', { name: 'Primero' }).parentElement!;
    expect(within(first).getByRole('tooltip').textContent).toBe('<script>untrusted()</script>');
    expect(first.querySelector('script')).toBeNull();
  });
  it('keeps an explanation opened by focus in place until a press elsewhere has delivered its click', async () => {
    const user = userEvent.setup();
    let clicks = 0;
    render(<><ContextHelp label="About keystore">Choose the encrypted file.</ContextHelp><button onClick={() => { clicks++; }}>Decrypt</button></>);
    const tip = screen.getByRole('tooltip', { hidden: true });
    const next = screen.getByRole('button', { name: 'Decrypt' });
    await user.tab();
    expect(tip.hasAttribute('hidden')).toBe(false);
    // The press moves focus to the button, but the explanation must not collapse before the release.
    await user.pointer({ keys: '[MouseLeft>]', target: next });
    expect(document.activeElement).toBe(next);
    expect(tip.hasAttribute('hidden')).toBe(false);
    await user.pointer({ keys: '[/MouseLeft]', target: next });
    expect(clicks).toBe(1);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(tip.hasAttribute('hidden')).toBe(true);
    // Keyboard blur still closes at once.
    await user.tab({ shift: true });
    expect(tip.hasAttribute('hidden')).toBe(false);
    await user.tab();
    expect(tip.hasAttribute('hidden')).toBe(true);
  });
});
