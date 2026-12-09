#!/usr/bin/env node
// Cooperative integration exclusion. Git's non-fast-forward rejection is the
// atomic compare-and-swap; never force this ref or infer ownership from a cache.
//
// COOPERATIVE ONLY: anyone with push access can write the lock ref. The token is a
// nonce that lets honest cooperating writers detect each other, not an
// authentication secret. This protocol gives no protection against a hostile
// or careless writer.
// Salvaged-from: 33262b92 (PRs #261/#296/#356), adapted to the live lock format.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LOCK_REF = 'refs/heads/automation/ghostpay-integration-lock';
const STATE_PATH = 'integration-lock.json';
const FORMAT = 'ghostpay-integration-lock/1';
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// Live lock tokens are 32 lowercase hex characters; the earlier UUID form stays readable.
const TOKEN = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const TRANSPORT = 'git-ref-nonforce-cas';

function ownerName(owner) {
  if (typeof owner !== 'string' || !owner.trim() || owner.length > 200 || /[\x00-\x1f\x7f]/.test(owner)) {
    throw new Error('A nonempty owner identifier of at most 200 characters is required.');
  }
  return owner;
}

function ttl(value = 3600) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 21600) {
    throw new Error('ttlSeconds must be an integer from 1 through 21600.');
  }
  return value * 1000;
}

// RFC 3339 UTC with or without milliseconds. Live locks contain both forms.
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function timestamp(value) {
  if (typeof value !== 'string' || !RFC3339_UTC.test(value)) return false;
  const ms = Date.parse(value);
  // Round-trip rejects impossible dates such as February 30.
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}
const ms = (value) => Date.parse(value);

function validateState(state) {
  if (!state || typeof state !== 'object' || state.format !== FORMAT
      || !['held', 'released'].includes(state.status)
      || !Number.isSafeInteger(state.generation) || state.generation < 1
      || typeof state.token !== 'string' || !TOKEN.test(state.token)
      || typeof state.base_sha !== 'string' || !SHA.test(state.base_sha)
      || !timestamp(state.acquired_at) || !timestamp(state.heartbeat_at) || !timestamp(state.expires_at)
      || ms(state.heartbeat_at) < ms(state.acquired_at)
      // A held lock must still have time left. A released lock may have been closed at or after its expiry.
      || (state.status === 'held' && ms(state.expires_at) <= ms(state.heartbeat_at))
      || (state.status === 'released' && (!timestamp(state.released_at) || ms(state.released_at) < ms(state.heartbeat_at)))) {
    throw new Error('Invalid integration lock state; stop and inspect the remote ref.');
  }
  ownerName(state.owner);
  return state;
}

export function createIntegrationLock({ cwd = process.cwd(), remote = 'origin', now = Date.now, baseSha } = {}) {
  if (baseSha !== undefined && (typeof baseSha !== 'string' || !SHA.test(baseSha))) throw new Error('baseSha must be a full lowercase hex commit id.');
  if (typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) {
    throw new Error('Use a configured Git remote name, not a URL or Git option.');
  }

  function git(args, input) {
    return new Promise((accept, reject) => {
      const child = execFile('git', args, {
        cwd, encoding: 'utf8', maxBuffer: 65536, timeout: 60000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }, (error, stdout) => {
        if (error) reject(new Error(`Git operation failed (${error.code ?? 'unknown'}); inspect repository access and current lock state.`));
        else accept(stdout.trim());
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  async function checkRemote() {
    const names = (await git(['remote'])).split('\n');
    if (!names.includes(remote)) throw new Error('The configured Git remote does not exist.');
    const fetchUrls = (await git(['remote', 'get-url', '--all', remote])).split('\n');
    const pushUrls = (await git(['remote', 'get-url', '--push', '--all', remote])).split('\n');
    if (fetchUrls.length !== 1 || pushUrls.length !== 1 || fetchUrls[0] !== pushUrls[0]) {
      throw new Error('The lock remote must read and write the same single destination.');
    }
  }

  // The base is the remote main tip (or an explicit id), never the caller's checkout.
  async function resolveBase() {
    if (baseSha !== undefined) return baseSha;
    const out = await git(['ls-remote', '--refs', remote, 'refs/heads/main']);
    const [sha, ref, ...extra] = out.split(/\s+/);
    if (extra.length || ref !== 'refs/heads/main' || !SHA.test(sha)) throw new Error('Could not resolve remote main; pass --base-sha.');
    return sha;
  }

  function clock() {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0 || value > 8640000000000000 - 21600000) {
      throw new Error('Invalid clock; refuse to change integration ownership.');
    }
    return value;
  }

  async function status() {
    await checkRemote();
    const refs = await git(['ls-remote', '--refs', remote, LOCK_REF]);
    if (!refs) return null;
    const lines = refs.split('\n');
    const [sha, ref] = lines[0].split(/\s+/);
    if (lines.length !== 1 || ref !== LOCK_REF || !SHA.test(sha)) throw new Error('Unexpected integration lock ref response.');
    // Fetch the observed immutable commit, not whichever head exists later.
    await git(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', remote, sha]);
    let state;
    try { state = JSON.parse(await git(['show', `${sha}:${STATE_PATH}`])); }
    catch { throw new Error('Unreadable integration lock state; stop and inspect the remote ref.'); }
    return { sha, state: validateState(state) };
  }

  async function publish(previous, state) {
    validateState(state);
    const blob = await git(['hash-object', '-w', '--stdin'], `${JSON.stringify(state, null, 2)}\n`);
    const tree = await git(['mktree'], `100644 blob ${blob}\t${STATE_PATH}\n`);
    const parents = previous ? ['-p', previous.sha] : [];
    const sha = await git([
      '-c', 'user.name=GhostPay automation', '-c', 'user.email=ghostpay-automation@example.invalid',
      'commit-tree', tree, ...parents,
    ], `automation: ${state.status} integration lock for ${state.owner}\n`);
    // Every state transition has exactly the observed remote head as parent.
    // Concurrent writers create siblings, so Git accepts only one. Initial
    // acquisition uses unrelated root commits with the same one-winner rule.
    // push.followTags is a repository/user setting; explicitly prevent a lock
    // transition from publishing an annotated release tag as a side effect.
    try { await git(['push', '--porcelain', '--no-follow-tags', remote, `${sha}:${LOCK_REF}`]); }
    catch { throw new Error('Integration lock update rejected or unconfirmed; re-read remote state before proceeding.'); }
    return { sha, state };
  }

  async function owned(identity, allowExpired = false) {
    ownerName(identity?.owner);
    const current = await status();
    if (!current || current.state.status !== 'held' || current.state.owner !== identity.owner
        || current.state.token !== identity.token) {
      throw new Error('Integration lock ownership mismatch; do not write shared targets.');
    }
    const time = clock();
    if (time < Date.parse(current.state.heartbeat_at)) throw new Error('Clock moved backwards; refuse integration.');
    if (!allowExpired && time >= Date.parse(current.state.expires_at)) {
      throw new Error('Integration lock expired; verify the previous writer stopped before release and reacquisition.');
    }
    return current;
  }

  return {
    status,
    async acquire({ owner, ttlSeconds } = {}) {
      ownerName(owner);
      const duration = ttl(ttlSeconds);
      const previous = await status();
      if (previous?.state.status === 'held') {
        throw new Error('Integration lock already held; expiry alone never permits takeover.');
      }
      const time = clock();
      const at = new Date(time).toISOString();
      return publish(previous, {
        format: FORMAT, status: 'held', owner, token: randomBytes(16).toString('hex'),
        generation: (previous?.state.generation ?? 0) + 1,
        base_sha: await resolveBase(),
        acquired_at: at, heartbeat_at: at, expires_at: new Date(time + duration).toISOString(),
        transport: TRANSPORT,
      });
    },
    assertOwned: (identity) => owned(identity),
    async heartbeat(identity = {}) {
      const duration = ttl(identity.ttlSeconds);
      const previous = await owned(identity);
      const time = clock();
      if (time < Date.parse(previous.state.heartbeat_at)) throw new Error('Clock moved backwards; refuse lock renewal.');
      if (time >= Date.parse(previous.state.expires_at)) throw new Error('Integration lock expired before renewal.');
      return publish(previous, {
        ...previous.state, heartbeat_at: new Date(time).toISOString(), expires_at: new Date(time + duration).toISOString(),
      });
    },
    async release(identity) {
      const previous = await owned(identity, true);
      return publish(previous, { ...previous.state, status: 'released', released_at: new Date(clock()).toISOString(), released_by: identity.owner });
    },
  };
}

export async function cli(args, env = process.env) {
  const [command, ...rest] = args;
  if (!['status', 'acquire', 'assert', 'heartbeat', 'release'].includes(command)) {
    throw new Error('Usage: integration-lock.mjs status|acquire|assert|heartbeat|release [--owner ID] [--token TOKEN | --token-stdin | env GHOSTPAY_LOCK_TOKEN] [--ttl-seconds N] [--remote NAME] [--base-sha SHA]');
  }
  const options = rest.filter((a) => a !== '--token-stdin');
  const fromStdin = options.length !== rest.length;
  const parsed = {};
  for (let i = 0; i < options.length; i += 2) {
    const key = options[i];
    const value = options[i + 1];
    if (!['--owner', '--token', '--ttl-seconds', '--remote', '--base-sha'].includes(key) || value === undefined
        || value.startsWith('--') || Object.hasOwn(parsed, key)) throw new Error('Invalid or duplicate lock option.');
    parsed[key] = value;
  }
  if (fromStdin && Object.hasOwn(parsed, '--token')) throw new Error('Invalid or duplicate lock option.');
  // Prefer stdin or the environment so the token stays out of process listings and shell history.
  const token = fromStdin ? readFileSync(0, 'utf8').trim() : (parsed['--token'] ?? env.GHOSTPAY_LOCK_TOKEN);
  const lock = createIntegrationLock({ remote: parsed['--remote'], baseSha: parsed['--base-sha'] });
  const identity = {
    owner: parsed['--owner'], token,
    ttlSeconds: parsed['--ttl-seconds'] === undefined ? undefined : Number(parsed['--ttl-seconds']),
  };
  const result = await lock[command === 'assert' ? 'assertOwned' : command](identity);
  // The token is shown once, on acquire. Everything else redacts it.
  const shown = result && command !== 'acquire' ? { ...result, state: { ...result.state, token: '[redacted]' } } : result;
  process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  cli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
