// Minimal W3C WebDriver HTTP client (geckodriver). Every call has a timeout. Node global fetch only.
export class WebDriverError extends Error { constructor(m, code) { super(m); this.code = code; } }

export function createWebDriver(base, { defaultTimeoutMs = 30000 } = {}) {
  let sid = null;
  const call = async (method, p, body, timeoutMs = defaultTimeoutMs) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.value?.error) throw new WebDriverError(`${j.value?.error ?? r.status}: ${String(j.value?.message ?? '').slice(0, 300)}`, j.value?.error);
    return j.value;
  };
  const S = (p) => `/session/${sid}${p}`;
  const el = (v) => v['element-6066-11e4-a52e-4f735466cecf'];
  const api = {
    get sessionId() { return sid; },
    async status() { return call('GET', '/status', undefined, 5000); },
    async newSession(capabilities) { const v = await call('POST', '/session', { capabilities }, 120000); sid = v.sessionId; return v; },
    url: (u, t = 60000) => call('POST', S('/url'), { url: u }, t),
    currentUrl: () => call('GET', S('/url')),
    execute: (script, args = []) => call('POST', S('/execute/sync'), { script, args }),
    executeAsync: (script, args = [], t = 60000) => call('POST', S('/execute/async'), { script, args }, t),
    async find(using, value) { try { return el(await call('POST', S('/element'), { using, value })); } catch (e) { if (e.code === 'no such element') return null; throw e; } },
    async findAll(using, value) { return (await call('POST', S('/elements'), { using, value })).map(el); },
    click: (id) => call('POST', S(`/element/${id}/click`), {}),
    clear: (id) => call('POST', S(`/element/${id}/clear`), {}),
    sendKeys: (id, text) => call('POST', S(`/element/${id}/value`), { text }),
    text: (id) => call('GET', S(`/element/${id}/text`)),
    screenshot: () => call('GET', S('/screenshot'), undefined, 30000),
    setContext: (context) => call('POST', S('/moz/context'), { context }),
    async deleteSession() { if (!sid) return; const s = sid; sid = null; await call('DELETE', `/session/${s}`, undefined, 15000).catch(() => {}); },
  };
  return api;
}
