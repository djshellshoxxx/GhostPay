// esbuild `inject` shim: the globals the bundled CommonJS code expects. `process` is the browser shim from the
// `process` package (process.browser === true, process.versions.node undefined), so the RAILGUN engine's
// runtime.isNodejs is false and it takes its browser code paths (browserify-aes, getRandomBytesSync).
import { Buffer } from 'buffer';
import process from 'process/browser.js';

if (globalThis.Buffer === undefined) globalThis.Buffer = Buffer;
if (globalThis.process === undefined) globalThis.process = process;

export { Buffer, process };
