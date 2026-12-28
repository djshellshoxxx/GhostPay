#!/usr/bin/env node
// Signs an unsigned <chainId>.json manifest written by make-manifest.mjs, or attaches a signature made elsewhere, checks
// the result with the verification function the app uses, then writes the signature into that file.
//
// Usage (needs `npm run build:libs`; no network):
//   node scripts/testnet/sign-manifest.mjs <chainId>.json --digest
//   node scripts/testnet/sign-manifest.mjs <chainId>.json --signature <0x..> --public-key <hex>
//   node scripts/testnet/sign-manifest.mjs <chainId>.json --key-file <path>
//   node scripts/testnet/sign-manifest.mjs <chainId>.json        (key in GHOSTPAY_MANIFEST_SIGNING_KEY)
// The signing key is never taken from argv and never printed. Exit codes: 0 ok, 1 refused.
import {
  closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { canonicalAnnouncer, findChain, loadDeployment, manifestDigest, MAX_MANIFEST_BYTES, verifyObjectManifestSignature } from '@ghostpay/chain-adapters';
import { parseStrictJson } from '../release/verify-release-core.mjs';
import { PUBLIC_TEST_RELEASE_KEYS } from '../../apps/web/scripts/validate-deployments.mjs';

const USAGE = 'usage: sign-manifest.mjs <chainId>.json [--digest | --key-file <path> | --signature <0x..> --public-key <hex>]';
const KEY_ENV = 'GHOSTPAY_MANIFEST_SIGNING_KEY';

/** A refusal with a fixed message: it never quotes an argument, a file's content or a key. */
class Refusal extends Error {}
const refuse = (message) => {
  throw new Refusal(message);
};

const toHex = (bytes) => Buffer.from(bytes).toString('hex');

// Check the opened descriptor before reading. Limit reads even if the file grows after fstat.
function readText(path, secret = false) {
  const what = secret ? 'key file' : 'manifest';
  const limit = secret ? 256 : MAX_MANIFEST_BYTES;
  let fd;
  const buf = Buffer.alloc(limit + 1);
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) refuse('expected a regular file');
    if (secret && (process.platform === 'win32' || (stat.mode & 0o077) !== 0)) {
      refuse('key file requires private POSIX permissions (0600). Use an external signer on Windows');
    }
    if (stat.size > limit) refuse(what + ' too large');
    let size = 0;
    while (size <= limit) {
      const n = readSync(fd, buf, size, buf.length - size, null);
      if (n === 0) break;
      size += n;
    }
    if (size > limit) refuse(what + ' too large');
    if (size !== stat.size) refuse(what + ' changed during read');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, size));
  } catch (e) {
    if (e instanceof Refusal) throw e;
    return refuse('cannot read the ' + what);
  } finally {
    buf.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

// A single exclusive staging file serializes cooperating signers until the atomic rename.
// Never clear another signer's staging file or assume that it is stale.
function publish(path, raw, output) {
  const tmp = join(dirname(path), '.' + basename(path) + '.signing');
  let fd;
  try {
    fd = openSync(tmp, 'wx', 0o600);
  } catch (e) {
    if (e?.code === 'EEXIST') refuse('signing output already exists. Review the pending file before retrying');
    throw e;
  }
  let committed = false;
  try {
    try {
      writeFileSync(fd, output);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readText(path) !== raw) refuse('manifest changed during signing');
    renameSync(tmp, path);
    committed = true;
  } finally {
    if (!committed) unlinkSync(tmp);
  }
}

function signWithKey(text, digest) {
  const hex = text.trim().replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) refuse('the signing key must be 32 bytes of hex');
  const key = Buffer.from(hex, 'hex');
  try {
    if (!secp256k1.utils.isValidSecretKey(key)) refuse('the signing key is not a valid secp256k1 key');
    const publicKey = toHex(secp256k1.getPublicKey(key, true));
    const signature = `0x${toHex(secp256k1.sign(Buffer.from(digest.slice(2), 'hex'), key, { prehash: false, lowS: true }))}`;
    return { publicKey, signature };
  } finally {
    key.fill(0);
  }
}

/** Accepts what common signers print: a 65-byte r||s||v signature and an uncompressed public key. */
function external(signature, publicKey) {
  const sig = /^0x([0-9a-fA-F]{128})(?:00|01|1[bBcC])?$/.exec(signature);
  if (sig === null) refuse('--signature must be 0x followed by 128 hex digits (or 130 with a recovery byte)');
  let hex = publicKey.replace(/^0x/, '');
  if (hex.length === 128) hex = `04${hex}`;
  try {
    return { publicKey: toHex(secp256k1.Point.fromHex(hex).toBytes(true)), signature: `0x${sig[1]}` };
  } catch {
    return refuse('--public-key is not a secp256k1 public key');
  }
}

function main(argv, env) {
  // A key pasted here is already in shell history and visible in `ps`: refuse it without echoing it.
  if (argv.some((a) => /(^|=)(0x)?[0-9a-fA-F]{64}$/.test(a))) {
    refuse('an argument looks like a private key. Keys are never read from the command line; treat that one as exposed');
  }
  let args;
  try {
    const string = { type: 'string' };
    args = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: { digest: { type: 'boolean' }, 'key-file': string, signature: string, 'public-key': string } });
  } catch {
    return refuse(USAGE);
  }
  const { values, positionals, tokens } = args;
  const flags = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(flags).size !== flags.length) refuse('give each option only once');
  const keyFile = values['key-file'];
  const envKey = env[KEY_ENV] || undefined;
  if (values.digest && (flags.length !== 1 || envKey !== undefined)) refuse('--digest cannot be combined with signing inputs');
  const [path] = positionals;
  const name = /^([1-9][0-9]{0,15})\.json$/.exec(basename(path ?? ''));
  if (positionals.length !== 1 || name === null) refuse(`the manifest file must be named <chainId>.json\n${USAGE}`);
  const chainId = Number(name[1]);

  const chain = findChain(chainId);
  if (!chain?.enabled || !chain.testnet) refuse('expected an enabled testnet chain');
  const raw = readText(path);
  let wire;
  try {
    wire = parseStrictJson(raw, { maxBytes: MAX_MANIFEST_BYTES });
  } catch {
    refuse('ambiguous or invalid JSON in the manifest');
  }
  const manifest = loadDeployment(raw, chainId);
  if (manifest.signature !== undefined) refuse('the manifest is already signed; remove its "signature" field to sign it again');
  const announcer = canonicalAnnouncer(chainId);
  if (announcer === undefined || manifest.announcer !== announcer) refuse('announcer is not the canonical ERC-5564 announcer, so the app would reject this manifest');
  const digest = manifestDigest(manifest);
  if (values.digest) {
    console.log(digest);
    return;
  }

  if ([keyFile, envKey, values.signature].filter((v) => v !== undefined).length !== 1) {
    refuse(`give exactly one of --key-file, ${KEY_ENV} or --signature`);
  }
  if ((values.signature === undefined) !== (values['public-key'] === undefined)) refuse('--signature and --public-key go together');

  let signed;
  if (values.signature !== undefined) signed = external(values.signature, values['public-key']);
  else if (envKey !== undefined) signed = signWithKey(envKey, digest);
  else signed = signWithKey(readText(keyFile, true), digest);
  const { publicKey, signature } = signed;
  if (PUBLIC_TEST_RELEASE_KEYS.includes(publicKey)) refuse('this is a published test key: anyone can sign with it');

  const output = `${JSON.stringify({ ...wire, signature }, null, 2)}\n`;
  // The same load and verify calls as apps/web/src/lib/manifest.ts, on the exact text about to be written.
  if (verifyObjectManifestSignature(loadDeployment(output, chainId), [publicKey]).status !== 'valid') {
    refuse('the signature does not verify for this manifest and public key (it must be low-s, over the digest itself, with no message prefix)');
  }
  publish(path, raw, output);
  // A broken output pipe cannot turn a completed replacement into a failed signing attempt.
  const receipt = `signed ${name[0]}\nmanifestDigest: ${digest}\nrelease public key (compressed): ${publicKey}\n`;
  try {
    if (writeSync(1, receipt) === receipt.length) return;
  } catch { /* report the committed outcome below */ }
  console.error('sign-manifest: signed successfully, receipt unavailable. Verify the file with the approved public key');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (e) {
    // Refusals and ChainAdapterError carry fixed messages; anything else is reported by code only.
    const known = e instanceof Refusal || e?.name === 'ChainAdapterError';
    console.error(`sign-manifest: ${known ? e.message : `failed (${e?.code ?? 'unexpected error'})`}`);
    process.exit(1);
  }
}
