// What happened in a run: named steps with their timing and observations, every fork transaction and every proof.

export const toJson = (value) =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

export function createRecorder(log = console.error) {
  const steps = [];
  const transactions = [];
  const proofs = [];
  const since = (start) => Math.round(performance.now() - start);

  return {
    steps,
    transactions,
    proofs,
    tx: (entry) => transactions.push(entry),
    async step(name, fn) {
      const start = performance.now();
      try {
        const observed = await fn();
        steps.push({ name, ok: true, ms: since(start), observed });
        log(`ok   ${name} (${String(since(start))} ms)`);
      } catch (error) {
        steps.push({
          name,
          ok: false,
          ms: since(start),
          error: String(error?.stack ?? error).slice(0, 1500),
        });
        log(`FAIL ${name}: ${String(error?.message ?? error)}`);
        throw error;
      }
    },
    /** Wraps a proving function so its wall time is recorded. */
    timed(name, fn) {
      return async (...args) => {
        const start = performance.now();
        const out = await fn(...args);
        proofs.push({ name, ms: since(start) });
        return out;
      };
    },
  };
}
