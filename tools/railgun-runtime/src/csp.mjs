// The policy of the runtime page. index.html holds the same text and the server sends it. The self-check compares the
// policy that the browser enforces with it, because no probe can find one more allowed host.
export const RUNTIME_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'";

/** Directive name to its sorted sources. Null for text that names a directive twice. */
function directives(text) {
  const out = new Map();
  for (const part of text.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name === '') continue;
    if (out.has(name.toLowerCase())) return null;
    out.set(name.toLowerCase(), sources.sort().join(' '));
  }
  return out;
}
const WANTED = directives(RUNTIME_CSP);

/** True for exactly the policy above. `frame-ancestors` may follow: it only says who may show the page. */
export function isRuntimePolicy(text) {
  const have = typeof text === 'string' ? directives(text) : null;
  if (have === null) return false;
  have.delete('frame-ancestors');
  return have.size === WANTED.size && [...WANTED].every(([name, sources]) => have.get(name) === sources);
}
