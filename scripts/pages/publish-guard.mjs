// Deployment control only. This module does not build, publish, or decide release policy.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseApprovedOrigin } from './approved-origin.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const EMPTY_MANIFESTS = createHash('sha256').update('{}').digest('hex');
const MAIN = 'refs/heads/main';
const ADR = 'docs/adr/ADR-0029-github-pages-static-beta.md';
const skip = (reason) => ({ publish: false, reason });
const messages = {
  validation: 'Validation only; this run cannot publish.',
  'owner-hold': 'Publishing stays held until ADR-0029 is accepted in a reviewed owner change.',
  'schedule-hold': 'The owner has not separately accepted scheduled demo publishing in ADR-0029.',
  stale: 'The run SHA is no longer the current main tip. Start a fresh run.',
  ci: 'Latest push CI for the exact main SHA is missing, unfinished, or not successful.',
  unchanged: 'The live site already reports the same commit; no deployment needed.',
  'live-payments': 'Scheduled demo cannot replace a site that has deployment manifests.',
  'initial-manual': 'No live build metadata; initialize Pages with an authorized manual publish.',
  rollback: 'The served commit is not an ancestor of the candidate; refusing a possible rollback.',
  eligible: 'Eligible for build and release gates; nothing has been published.',
};

function ownerAccepted(adr, field) {
  const lines = adr.split(/\r?\n/).filter((line) => line.startsWith(field + ':'));
  // Match the documented owner-reviewed status, not arbitrary mentions of acceptance.
  return lines.length === 1 && /^(?:Accepted \(\d{4}-\d{2}-\d{2}, [^*()\r\n]+\)\.?|\*\*Accepted \(\d{4}-\d{2}-\d{2}, [^*()\r\n]+\)\.?\*\*)$/.test(lines[0].slice(field.length + 1).trim());
}

function validateSite(pages, approvedOrigin) {
  if (pages?.build_type !== 'workflow' || typeof pages.html_url !== 'string' || /\s/.test(pages.html_url)) {
    throw Error('Pages site is not configured for GitHub Actions.');
  }
  const url = new URL(pages.html_url);
  if (url.origin !== approvedOrigin || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/')) {
    throw Error('Pages site URL does not match the approved hosting origin and directory format.');
  }
  return url.href;
}

function validateBuildInfo(info, approvedOrigin) {
  if (info?.app !== 'ghostpay-web' || typeof info.commit !== 'string' || !SHA.test(info.commit) ||
      info.pagesOrigin !== approvedOrigin || typeof info.manifestsSha256 !== 'string' || !HASH.test(info.manifestsSha256)) {
    throw Error('The served build-info is not valid GhostPay metadata for the approved origin.');
  }
}

export async function assessPublish({ event, ref, deploy, sha, adr, approvedOrigin }, services) {
  const scheduled = event === 'schedule';
  if (ref !== MAIN || !(scheduled || (event === 'workflow_dispatch' && deploy === 'true'))) return skip('validation');
  if (!ownerAccepted(adr, 'Status')) return skip('owner-hold');
  if (scheduled && !ownerAccepted(adr, 'Scheduled demos')) return skip('schedule-hold');
  if (!SHA.test(sha)) throw Error('Expected a full source commit SHA.');
  if (await services.latestMain() !== sha) return skip('stale');

  const [run] = await services.latestCi(sha);
  if (run?.head_sha !== sha || run.event !== 'push' || run.head_branch !== 'main' ||
      run.status !== 'completed' || run.conclusion !== 'success') return skip('ci');

  const origin = parseApprovedOrigin(approvedOrigin);
  const siteUrl = validateSite(await services.pagesSite(), origin);
  const live = await services.readLive(siteUrl);
  if (live === null) {
    if (scheduled) return skip('initial-manual');
  } else {
    validateBuildInfo(live, origin);
    if (live.commit === sha) return skip('unchanged');
    if (scheduled && live.manifestsSha256 !== EMPTY_MANIFESTS) return skip('live-payments');
    if (!(await services.isAncestor(live.commit, sha))) return skip('rollback');
  }
  // Recheck last so another push during CI, live metadata or ancestry reads cannot make this decision stale.
  if (await services.latestMain() !== sha) return skip('stale');
  return { publish: true, reason: 'eligible', siteUrl };
}

export function assertServedDemo(info, sha, origin) {
  validateBuildInfo(info, origin);
  if (!SHA.test(sha) || info.commit !== sha || info.manifestsSha256 !== EMPTY_MANIFESTS) {
    throw Error('The served scheduled demo does not match the expected SHA and no-payment manifest digest.');
  }
}

export function assertScheduledDemo(evidence, sha, origin) {
  if (!SHA.test(sha) || evidence?.format !== 'ghostpay-pages-site/1' || evidence.commit !== sha ||
      evidence.profile !== 'lean' || evidence.release !== true || evidence.origin !== origin ||
      !Array.isArray(evidence.paymentsEnabledChainIds) || evidence.paymentsEnabledChainIds.length !== 0 ||
      evidence.manifestsSha256 !== EMPTY_MANIFESTS) {
    throw Error('The scheduled demo requires verified lean evidence for this SHA and origin, with all payments disabled.');
  }
}

async function json(url, headers, { allow404 = false, limit = 262_144 } = {}) {
  const response = await fetch(url, { headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  if (allow404 && response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok || !response.body) throw Error(`Could not read ${url.origin}${url.pathname} (HTTP ${response.status}).`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw Error('Deployment metadata exceeds the allowed size.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Error('Deployment metadata is not valid JSON.'); }
}

function readLiveBuild(siteUrl, check) {
  const url = new URL('build-info.json', siteUrl);
  url.searchParams.set('check', check);
  return json(url, { 'cache-control': 'no-cache' }, { allow404: true, limit: 8192 });
}

function githubServices({ GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN }, phase) {
  // This workflow publishes to GitHub.com Pages only. Keep the token on the API origin.
  if (GITHUB_API_URL !== 'https://api.github.com' || !/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY) || !GH_TOKEN) {
    throw Error('Expected the GitHub.com API and a scoped workflow token.');
  }
  const api = (suffix) => json(new URL(`/repos/${GITHUB_REPOSITORY}/${suffix}`, GITHUB_API_URL), {
    authorization: `Bearer ${GH_TOKEN}`,
    accept: 'application/vnd.github+json',
  });
  return {
    latestMain: async () => (await api('branches/main')).commit?.sha,
    latestCi: async (sha) => (await api(`actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`)).workflow_runs,
    pagesSite: () => api('pages'),
    readLive: (siteUrl) => readLiveBuild(siteUrl, `${GITHUB_RUN_ID}-${phase}`),
    isAncestor: async (deployed, target) => {
      // Changed files appear only on page one. Request a bounded page of the comparison.
      const comparison = await api(`compare/${deployed}...${target}?per_page=1&page=2`);
      return comparison.status === 'ahead' && comparison.behind_by === 0 && comparison.merge_base_commit?.sha === deployed;
    },
  };
}

async function main([command, evidencePath, buildInfoPath], env) {
  if (command === 'demo') {
    const origin = parseApprovedOrigin(env.APPROVED_ORIGIN);
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    assertScheduledDemo(evidence, env.GITHUB_SHA, origin);
    const info = JSON.parse(readFileSync(buildInfoPath, 'utf8'));
    validateBuildInfo(info, origin);
    if (info.commit !== evidence.commit || info.manifestsSha256 !== evidence.manifestsSha256) {
      throw Error('The verified archive and scheduled demo evidence disagree.');
    }
    return;
  }
  if (command === 'verify-live-demo') {
    const origin = parseApprovedOrigin(env.APPROVED_ORIGIN);
    const siteUrl = validateSite({ build_type: 'workflow', html_url: env.PAGE_URL }, origin);
    assertServedDemo(await readLiveBuild(siteUrl, `${env.GITHUB_RUN_ID}-smoke`), env.GITHUB_SHA, origin);
    console.log('Public scheduled-demo metadata matches the expected SHA and empty manifest digest.');
    return;
  }
  if (command !== 'plan' && command !== 'final') throw Error('Expected publish-guard.mjs plan, final, demo, or verify-live-demo.');
  const result = await assessPublish({
    event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA, deploy: env.DEPLOY,
    adr: readFileSync(ADR, 'utf8'), approvedOrigin: env.APPROVED_ORIGIN,
  }, githubServices(env, command));
  if (command === 'final' && result.publish && result.siteUrl !== env.EXPECTED_PAGE_URL) {
    throw Error('The approved Pages URL changed while this deployment was waiting.');
  }
  console.log(`Pages preflight (${env.GITHUB_SHA}): ${messages[result.reason]}`);
  appendFileSync(env.GITHUB_OUTPUT, `publish=${result.publish}\nsite_url=${result.siteUrl ?? ''}\n`);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `### Pages publish preflight\n\nCommit: \`${env.GITHUB_SHA}\`\n\n${messages[result.reason]}\n`);
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.DEPLOY === 'true' &&
      !result.publish && result.reason !== 'unchanged') process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2), process.env).catch((error) => {
    console.error(`Pages publish guard: ${error.message}`);
    process.exitCode = 1;
  });
}
