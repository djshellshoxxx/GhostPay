// Globals that the browser packages of the SDK expect.
import { Buffer } from 'buffer';
import process from 'process/browser.js';

globalThis.Buffer ??= Buffer;
globalThis.process ??= process;
export { Buffer, process };
