/**
 * Deterministic asynchronous scheduler, deferred promises, execution barriers,
 * callback permutation/duplication queue, and seeded PRNG (no Math.random).
 */

/** Deterministic 32-bit SplitMix PRNG (zero Math.random usage). */
export class SeededRng {
  private state: number;

  public constructor(seed: number) {
    this.state = seed >>> 0;
  }

  public nextUint32(): number {
    this.state = (this.state + 0x9e3779b9) >>> 0;
    let z = this.state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  }

  /** Uniform integer in `[0, maxExclusive)`. */
  public nextInt(maxExclusive: number): number {
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
      throw new RangeError('maxExclusive must be a positive safe integer');
    }
    return this.nextUint32() % maxExclusive;
  }

  public shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.nextInt(i + 1);
      const tmp = out[i];
      out[i] = out[j] as T;
      out[j] = tmp as T;
    }
    return out;
  }
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: () => boolean;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

export function createDeferred<T>(): Deferred<T> {
  let done = false;
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    rejectFn = (err) => {
      if (done) return;
      done = true;
      reject(err instanceof Error ? err : new Error(typeof err === 'string' ? err : 'Deferred rejected'));
    };
  });
  return {
    promise,
    settled: () => done,
    resolve: resolveFn,
    reject: rejectFn,
  };
}

/**
 * Explicit multi-party execution barrier. Tasks call `arrive()` and block until
 * `parties` tasks have arrived (or `release()` is triggered manually).
 */
export interface ExecutionBarrier {
  readonly arrived: () => number;
  readonly allArrived: Promise<void>;
  arrive(): Promise<void>;
  release(): void;
  abort(reason: unknown): void;
}

export function createBarrier(parties: number): ExecutionBarrier {
  if (!Number.isSafeInteger(parties) || parties < 1) {
    throw new RangeError('Barrier requires at least 1 party');
  }
  let count = 0;
  const reached = createDeferred<void>();
  const gate = createDeferred<void>();
  return {
    arrived: () => count,
    allArrived: reached.promise,
    arrive: (): Promise<void> => {
      count++;
      if (count >= parties) reached.resolve();
      return gate.promise;
    },
    release: () => {
      gate.resolve();
    },
    abort: (reason: unknown) => {
      reached.reject(reason);
      gate.reject(reason);
    },
  };
}

export interface ScheduledCallback {
  readonly id: number;
  readonly label: string;
  readonly deliveredCount: number;
}

interface InternalTask {
  readonly id: number;
  readonly label: string;
  readonly fn: () => void | Promise<void>;
  deliveredCount: number;
}

/**
 * Controlled asynchronous task & callback scheduler supporting FIFO, LIFO,
 * seeded permutation, targeted out-of-order delivery, and duplicate delivery.
 */
export class DeterministicScheduler {
  private nextId = 1;
  private readonly pending: InternalTask[] = [];
  private readonly history: InternalTask[] = [];
  public readonly trace: string[] = [];

  public enqueue(label: string, fn: () => void | Promise<void>): number {
    const task: InternalTask = { id: this.nextId++, label, fn, deliveredCount: 0 };
    this.pending.push(task);
    this.history.push(task);
    return task.id;
  }

  public pendingCount(): number {
    return this.pending.length;
  }

  public listPending(): readonly ScheduledCallback[] {
    return this.pending.map((t) => ({ id: t.id, label: t.label, deliveredCount: t.deliveredCount }));
  }

  public async stepIndex(index: number): Promise<boolean> {
    if (index < 0 || index >= this.pending.length) return false;
    const [task] = this.pending.splice(index, 1);
    if (task === undefined) return false;
    task.deliveredCount++;
    this.trace.push(`deliver:${task.id}:${task.label}#${task.deliveredCount}`);
    await task.fn();
    return true;
  }

  public async stepById(id: number): Promise<boolean> {
    const idx = this.pending.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    return this.stepIndex(idx);
  }

  /** Re-deliver an already-enqueued callback to test idempotence / duplicate-callback safety. */
  public async deliverDuplicate(id: number): Promise<boolean> {
    const task = this.history.find((t) => t.id === id);
    if (task === undefined) return false;
    task.deliveredCount++;
    this.trace.push(`duplicate:${task.id}:${task.label}#${task.deliveredCount}`);
    await task.fn();
    return true;
  }

  public async drain(order: 'fifo' | 'lifo' | 'seeded' = 'fifo', seed = 1, maxSteps = 10_000): Promise<number> {
    const rng = new SeededRng(seed);
    let steps = 0;
    while (this.pending.length > 0) {
      if (steps >= maxSteps) throw new Error(`DeterministicScheduler exceeded maxSteps=${maxSteps}`);
      let idx = 0;
      if (order === 'lifo') idx = this.pending.length - 1;
      else if (order === 'seeded') idx = rng.nextInt(this.pending.length);
      await this.stepIndex(idx);
      steps++;
    }
    return steps;
  }
}

/** Flush queued microtasks deterministically (bounded). */
export async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}
