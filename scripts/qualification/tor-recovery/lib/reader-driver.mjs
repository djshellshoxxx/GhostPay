// Parent side of reader-session.mjs: runs it in a sandbox (network denied, optionally traced) and parses the result.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromiumPath } from './browser.mjs';
import { runSandboxed } from './sandbox.mjs';

const SESSION = new URL('./reader-session.mjs', import.meta.url).pathname;

/**
 * @param {ReturnType<import('./sandbox.mjs').makeSandbox>} box
 * @param {{html: string, url?: string, actions?: object[], profile?: string, probe?: boolean, javaScriptEnabled?: boolean} & Record<string, unknown>} spec
 *   everything else (netDeny, strace, killOnOutput, killAfterMs, timeoutMs) goes to runSandboxed
 */
export async function runReader(box, spec) {
  const { html, url, actions = [], profile = 'profile', probe, javaScriptEnabled, ...sandbox } = spec;
  const profileDir = join(box.home, profile);
  const request = { profileDir, executablePath: chromiumPath(), url: url ?? pathToFileURL(html).href, actions, probe, javaScriptEnabled };
  const run = await runSandboxed({ sandbox: box, command: process.execPath, args: [SESSION], input: JSON.stringify(request), ...sandbox });
  const line = run.stdout.toString('utf8').split('\n').find((l) => l.startsWith('RESULT '));
  return { run, profileDir, result: line === undefined ? undefined : JSON.parse(line.slice('RESULT '.length)) };
}
