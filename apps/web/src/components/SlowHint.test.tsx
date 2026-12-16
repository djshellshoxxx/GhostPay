// @vitest-environment jsdom
// W4 / B4.3: the slow-operation hint appears only after the wait is really long, and leaves with the operation.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SlowHint, SLOW_HINT_AFTER_MS } from './SlowHint';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const STILL = /Still working\. Requests can take longer on slow connections, including Tor\. Keep this tab open\./;

describe('SlowHint', () => {
  it('stays silent until the operation has been running for the threshold', () => {
    render(<p role="status"><SlowHint active /></p>);
    expect(screen.queryByText(STILL)).toBeNull();
    act(() => { vi.advanceTimersByTime(SLOW_HINT_AFTER_MS - 1); });
    expect(screen.queryByText(STILL)).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('status').textContent).toMatch(STILL);
  });

  it('shows nothing when the operation is not running, and goes away when it ends', () => {
    const view = render(<p role="status"><SlowHint active={false} /></p>);
    act(() => { vi.advanceTimersByTime(SLOW_HINT_AFTER_MS * 3); });
    expect(screen.queryByText(STILL)).toBeNull();
    view.rerender(<p role="status"><SlowHint active /></p>);
    act(() => { vi.advanceTimersByTime(SLOW_HINT_AFTER_MS); });
    expect(screen.getByRole('status').textContent).toMatch(STILL);
    view.rerender(<p role="status"><SlowHint active={false} /></p>);
    expect(screen.queryByText(STILL)).toBeNull();
  });

  it('starts counting again for the next operation', () => {
    const view = render(<p role="status"><SlowHint active /></p>);
    act(() => { vi.advanceTimersByTime(SLOW_HINT_AFTER_MS); });
    view.rerender(<p role="status"><SlowHint active={false} /></p>);
    view.rerender(<p role="status"><SlowHint active /></p>);
    expect(screen.queryByText(STILL)).toBeNull();
    act(() => { vi.advanceTimersByTime(SLOW_HINT_AFTER_MS); });
    expect(screen.getByRole('status').textContent).toMatch(STILL);
  });

  it('leaves no timer behind when it unmounts mid-wait', () => {
    const view = render(<p><SlowHint active /></p>);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can be given a different threshold', () => {
    render(<p role="status"><SlowHint active afterMs={50} /></p>);
    act(() => { vi.advanceTimersByTime(50); });
    expect(screen.getByRole('status').textContent).toMatch(STILL);
  });
});
