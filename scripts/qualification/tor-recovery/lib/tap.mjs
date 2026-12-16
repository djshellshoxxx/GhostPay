// Reads the summary of `node --test --test-reporter=tap` output. A run with no summary line is reported incomplete.
const count = (text, name) => {
  const m = new RegExp(`^# ${name} (\\d+(?:\\.\\d+)?)$`, 'm').exec(text);
  return m === null ? undefined : Number(m[1]);
};

export function parseTap(text) {
  const top = (pattern) => [...text.matchAll(pattern)];
  const failures = top(/^not ok \d+ - (.*)$/gm).map((m) => m[1]).filter((name) => !/ # (?:TODO|SKIP)\b/.test(name));
  const todos = top(/^not ok \d+ - (.*?) # TODO ?(.*)$/gm).map((m) => ({ name: m[1], reason: m[2] }));
  // A todo test that passes is a gap that has been fixed but is still marked as known: reported so it cannot stay hidden.
  const staleTodos = top(/^ok \d+ - (.*?) # TODO ?(.*)$/gm).map((m) => ({ name: m[1], reason: m[2] }));
  const skips = top(/^ok \d+ - (.*?) # SKIP ?(.*)$/gm).map((m) => ({ name: m[1], reason: m[2] }));
  const tests = count(text, 'tests');
  return {
    complete: tests !== undefined, tests, pass: count(text, 'pass'), fail: count(text, 'fail'), cancelled: count(text, 'cancelled'),
    skipped: count(text, 'skipped'), todo: count(text, 'todo'), durationMs: count(text, 'duration_ms'), failures, todos, staleTodos, skips,
  };
}
