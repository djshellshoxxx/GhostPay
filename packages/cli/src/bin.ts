#!/usr/bin/env node
import process from 'node:process';
import { createNodeIo } from './node-io.js';
import { nodeOutputState, PipeGuard, withExtras } from './node-extras.js';
import { run } from './run.js';

// Keep raw bytes so the adapter can reject malformed UTF-8 and preserve body bytes.
// A closed pipe is an I/O failure, without an uncaught stack or echoed payload. The failure is remembered, so a
// run that reports success cannot overwrite it; a nonzero command code keeps its own meaning.
const pipes = new PipeGuard();
const onPipeError = (): void => {
  pipes.fail();
  process.exitCode = pipes.settle(typeof process.exitCode === 'number' ? process.exitCode : 0);
};
process.stdout.on('error', onPipeError);
process.stderr.on('error', onPipeError);
const io = withExtras(
  createNodeIo({
    env: process.env,
    version: process.versions.node,
    write: (stream, text) => {
      process[stream].write(text);
    },
    stdin: process.stdin,
  }),
  { stdinIsTerminal: process.stdin.isTTY === true, outputState: nodeOutputState },
);
// An error that arrives after this assignment goes through the same settle rule in the handler above.
process.exitCode = pipes.settle(await run(process.argv.slice(2), io));
