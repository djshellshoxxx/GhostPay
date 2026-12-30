// First import of the worker. Everything that is evaluated after this module runs behind the guards.
import { installGuards } from './guards.mjs';

export const guards = installGuards(globalThis);
