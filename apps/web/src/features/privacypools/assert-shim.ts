/**
 * The 0xbow SDK imports node's `assert`, which Vite would replace with an empty object ("(0, i.default) is not a
 * function" at runtime). vite.config.ts aliases `assert` here instead of adding a polyfill dependency.
 */
export default function assert(value: unknown, message?: string): asserts value {
   
  if (!value) throw new Error(message ?? 'assertion failed');
}
