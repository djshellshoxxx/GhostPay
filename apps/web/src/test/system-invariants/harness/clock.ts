/**
 * Deterministic dual clock (wall Date.now + monotonic performance.now)
 * supporting forward steps, independent drift, and clock-regression fault injection.
 */

export interface FakeClockController {
  readonly wallMs: () => number;
  readonly nowSeconds: () => number;
  readonly monotonicMs: () => number;
  advance(deltaWallMs: number, deltaMonotonicMs?: number): void;
  setWallMs(value: number): void;
  setMonotonicMs(value: number): void;
  regressWall(deltaMs: number): void;
  regressMonotonic(deltaMs: number): void;
  restore(): void;
}

export function installDualClock(
  initialWallMs = 1_750_000_000_000,
  initialMonotonicMs = 10_000,
): FakeClockController {
  let wall = initialWallMs;
  let mono = initialMonotonicMs;
  const origDateNow = Date.now;
  const origPerfNow = performance.now.bind(performance);

  Date.now = () => wall;
  Object.defineProperty(performance, 'now', {
    configurable: true,
    writable: true,
    value: () => mono,
  });

  return {
    wallMs: () => wall,
    nowSeconds: () => Math.floor(wall / 1000),
    monotonicMs: () => mono,
    advance: (deltaWallMs: number, deltaMonotonicMs = deltaWallMs) => {
      wall += deltaWallMs;
      mono += deltaMonotonicMs;
    },
    setWallMs: (value: number) => {
      wall = value;
    },
    setMonotonicMs: (value: number) => {
      mono = value;
    },
    regressWall: (deltaMs: number) => {
      wall = Math.max(0, wall - Math.abs(deltaMs));
    },
    regressMonotonic: (deltaMs: number) => {
      mono = Math.max(0, mono - Math.abs(deltaMs));
    },
    restore: () => {
      Date.now = origDateNow;
      Object.defineProperty(performance, 'now', {
        configurable: true,
        writable: true,
        value: origPerfNow,
      });
    },
  };
}
