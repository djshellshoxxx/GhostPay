export function disableRetries(args) {
  const output = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--retries') {
      if (args[index + 1] && !args[index + 1].startsWith('--')) index += 1;
      continue;
    }
    if (argument.startsWith('--retries=')) continue;
    output.push(argument);
  }
  return [...output, '--retries=0'];
}

// RED-PHASE STUBS (D1): replaced by the implementations in the next commit.
export class ReplayArgsError extends Error {}
export function parseWorkerCount() { throw new Error('not implemented'); }
export function validateReplayArgs() { throw new Error('not implemented'); }
export function parseJournalTabsArgs() { throw new Error('not implemented'); }
