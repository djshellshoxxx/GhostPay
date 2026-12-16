// Loaded before the SDK: records main-thread long tasks (PerformanceObserver 'longtask') for the whole page life.
const longtasks = [];
let observerError = null;
try {
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) longtasks.push({ startTime: e.startTime, duration: e.duration });
  }).observe({ type: 'longtask', buffered: true });
} catch (err) {
  observerError = String(err?.message ?? err);
}
globalThis.__pagePerf = { longtasks, observerError, loadedAt: performance.now() };
