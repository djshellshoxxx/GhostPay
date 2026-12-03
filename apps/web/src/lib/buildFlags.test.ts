import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Pages build regression (PR #836): the whole Vite env object used as a value is inlined by Vite with every VITE_*
// value, the Pages origin included. The bundle egress scan rejects that second copy of the origin, and it ships build
// configuration to every visitor. Read build flags by name instead.
describe('AppShell reads build flags by name', () => {
  it('never uses the Vite env object as a whole value', () => {
    const source = readFileSync(fileURLToPath(new URL('../AppShell.tsx', import.meta.url)), 'utf8');
    expect(source).not.toMatch(/import\.meta\.env(?![.\w])/);
  });
});
