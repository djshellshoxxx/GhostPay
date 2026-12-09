// Pure and Node-side helpers for packages/qr-exchange/qualification/native-browser.mjs.
// Nothing here talks to a browser; native-browser.test.mjs covers the pure parts.
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export const STATUS = Object.freeze({ PASS: 'pass', FAIL: 'fail', UNAVAILABLE: 'unavailable', NA: 'not-applicable' });
export const STATUS_VALUES = Object.freeze(Object.values(STATUS));
export const ENGINE_IDS = Object.freeze(['chromium', 'firefox', 'webkit', 'chromium-shell']);
export const DEFAULT_ENGINES = Object.freeze(['chromium', 'firefox', 'webkit']);

const USAGE = `Usage: node packages/qr-exchange/qualification/native-browser.mjs [options]
  --engines a,b,c          chromium,firefox,webkit (default) or chromium-shell (headless shell, optional)
  --lifecycle N            start->scan->stop cycles on chromium (default 1000; 0 skips)
  --lifecycle-other N      cycles on firefox/webkit/chromium-shell (default 400; 0 skips)
  --lifecycle-variant V    library (default) | library-retain | raw (control loop with no @ghostpay/qr-exchange code)
  --out DIR                evidence directory (default docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/browser)
  --only id1,id2           run only checks whose id starts with one of these prefixes
  --skip-build             do not run \`npm run build -w @ghostpay/qr-exchange\` first
  --skip-multipart         skip the 55/64-frame virtual-screen transfers
  --dist DIR               serve this built dist/ instead of packages/qr-exchange/dist (negative controls)
  --chromium-executable P  full Chromium binary (else GHOSTPAY_CHROMIUM, /opt/pw-browsers/chromium, Playwright default)
  --help`;

function intOpt(name, raw, min, max) {
  if (!/^\d+$/.test(raw ?? '')) throw new Error(`${name} needs a non-negative integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${name} must be ${min}..${max}`);
  return n;
}

/** Parses argv (without node and script). Throws on any unknown or malformed option. */
export function parseArgs(argv) {
  const opts = {
    engines: [...DEFAULT_ENGINES],
    lifecycle: 1000,
    lifecycleOther: 400,
    lifecycleVariant: 'library',
    out: undefined,
    only: undefined,
    skipBuild: false,
    skipMultipart: false,
    dist: undefined,
    chromiumExecutable: undefined,
    help: false,
    usage: USAGE,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--engines': {
        const list = value().split(',').map((s) => s.trim()).filter(Boolean);
        if (list.length === 0) throw new Error('--engines needs at least one engine');
        for (const e of list) if (!ENGINE_IDS.includes(e)) throw new Error(`unknown engine: ${e}`);
        opts.engines = [...new Set(list)];
        break;
      }
      case '--lifecycle': opts.lifecycle = intOpt(a, value(), 0, 100_000); break;
      case '--lifecycle-other': opts.lifecycleOther = intOpt(a, value(), 0, 100_000); break;
      case '--lifecycle-variant': {
        const v = value();
        if (!['library', 'library-retain', 'raw'].includes(v)) throw new Error(`unknown lifecycle variant: ${v}`);
        opts.lifecycleVariant = v;
        break;
      }
      case '--out': opts.out = value(); break;
      case '--only': opts.only = value().split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--chromium-executable': opts.chromiumExecutable = value(); break;
      case '--dist': opts.dist = value(); break;
      case '--skip-build': opts.skipBuild = true; break;
      case '--skip-multipart': opts.skipMultipart = true; break;
      case '--help': case '-h': opts.help = true; break;
      default: throw new Error(`unknown option: ${a}`);
    }
  }
  return opts;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/** Content type by extension; unknown extensions are not served. */
export function contentType(path) {
  const m = /\.[a-z0-9]+$/i.exec(path);
  return m === null ? undefined : TYPES[m[0].toLowerCase()];
}

/**
 * Maps a request pathname to a file under exactly one mount, or null. Mounts: [{ prefix: '/dist/', dir }].
 * Rejects traversal, backslashes, NUL, encoded separators and anything resolving outside the mount directory.
 */
export function mapStaticPath(pathname, mounts) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\') || /%2f|%5c/i.test(pathname)) return null;
  if (decoded.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  const sorted = [...mounts].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const m of sorted) {
    if (!decoded.startsWith(m.prefix)) continue;
    const rel = decoded.slice(m.prefix.length);
    if (rel === '') return null;
    const root = resolve(m.dir);
    const file = resolve(root, rel);
    if (file !== root && !file.startsWith(root + sep)) return null;
    return file;
  }
  return null;
}

/** Finds `node_modules/<name>` walking up from `from`. */
export function findNodeModule(name, from) {
  let dir = resolve(from);
  for (;;) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Classifies a request URL for the network-isolation counter.
 * `local` = the qualification server (or its synthetic insecure-origin alias); `external` = anything else over a
 * network scheme; `non-network` = data:/blob:/about: (never leaves the page).
 */
export function classifyRequestUrl(url, { port, aliasHosts = [] }) {
  let u;
  try { u = new URL(url); } catch { return 'external'; }
  if (['data:', 'blob:', 'about:'].includes(u.protocol)) return 'non-network';
  if (u.protocol !== 'http:' && u.protocol !== 'ws:') return 'external';
  const p = u.port === '' ? '80' : u.port;
  if (p !== String(port)) return 'external';
  return u.hostname === '127.0.0.1' || aliasHosts.includes(u.hostname) ? 'local' : 'external';
}

/** Host-only form of a URL for evidence (never keeps path/query). */
export function redactUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '(unparseable)';
  }
}

// ---- Y4M fixture (approach copied from apps/web/e2e/qr-video.mjs; this package must not import across the workspace boundary) ----
export const Y4M_W = 640;
export const Y4M_H = 480;

/** Luma plane (Y_W*Y_H) of one centred QR with a 4-module quiet zone. `matrix` is {size, dark[]} from qrMatrix. */
export function qrLumaFrame(matrix, W = Y4M_W, H = Y4M_H) {
  const { size: n, dark } = matrix;
  const quiet = 4;
  const scale = Math.max(1, Math.floor((H - 40) / (n + quiet * 2)));
  const side = (n + quiet * 2) * scale;
  const ox = Math.floor((W - side) / 2);
  const oy = Math.floor((H - side) / 2);
  const y = new Uint8Array(W * H).fill(235);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!dark[r * n + c]) continue;
      const px = ox + (c + quiet) * scale;
      const py = oy + (r + quiet) * scale;
      for (let dy = 0; dy < scale; dy++) y.fill(16, (py + dy) * W + px, (py + dy) * W + px + scale);
    }
  }
  return y;
}

/** Y4M stream (I420, 10 fps) showing each matrix for `framesPerCode` frames with blank frames between codes. */
export function buildY4m(matrices, { framesPerCode = 10, blankFrames = 2, W = Y4M_W, H = Y4M_H } = {}) {
  if (!Array.isArray(matrices) || matrices.length === 0 || matrices.length > 64) throw new Error('1..64 QR matrices expected');
  const chroma = new Uint8Array((W / 2) * (H / 2)).fill(128);
  const blank = new Uint8Array(W * H).fill(235);
  const parts = [Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`, 'ascii')];
  const frame = (luma) => parts.push(Buffer.from('FRAME\n', 'ascii'), luma, chroma, chroma);
  for (const m of matrices) {
    const luma = qrLumaFrame(m, W, H);
    for (let i = 0; i < framesPerCode; i++) frame(luma);
    for (let i = 0; i < blankFrames; i++) frame(blank);
  }
  return Buffer.concat(parts);
}

// ---- statistics ----
/** q in [0,1] on a numeric array (any order); linear interpolation; NaN for empty input. */
export function quantile(values, q) {
  if (!Array.isArray(values) || values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Least-squares slope of ys over xs; NaN if fewer than two points or zero variance in xs. */
export function slope(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return NaN;
  let sx = 0; let sy = 0;
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n; const my = sy / n;
  let num = 0; let den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return den === 0 ? NaN : num / den;
}

// ---- report ----
export function emptyCounts() {
  return { pass: 0, fail: 0, unavailable: 0, 'not-applicable': 0 };
}

/** Counts statuses per engine and overall from report.checks[].engines[engine].status. Throws on an invalid status. */
export function summarize(checks, engines) {
  const perEngine = Object.fromEntries(engines.map((e) => [e, emptyCounts()]));
  const overall = emptyCounts();
  for (const c of checks) {
    for (const e of engines) {
      const r = c.engines[e];
      if (r === undefined) continue;
      if (!STATUS_VALUES.includes(r.status)) throw new Error(`invalid status ${String(r.status)} for ${c.id}/${e}`);
      perEngine[e][r.status]++;
      overall[r.status]++;
    }
  }
  return { perEngine, overall };
}

const LABEL = { pass: 'PASS', fail: 'FAIL', unavailable: 'UNAVAILABLE', 'not-applicable': 'N/A' };

function cell(r) {
  if (r === undefined) return '-';
  const fid = r.fidelity === undefined || r.fidelity === 'real' ? '' : ` (${r.fidelity})`;
  return `${LABEL[r.status]}${fid}`;
}

// Backslashes first, so an input backslash cannot cancel the pipe escape that follows (CodeQL js/incomplete-sanitization).
const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** Markdown for the matrix: environment table, check x engine table, notes, lifecycle and network sections. */
export function renderMatrixMarkdown(report) {
  const engines = report.engineOrder;
  const out = [];
  out.push('# Native-browser qualification matrix (Lane C)', '');
  out.push(`Generated ${report.generatedAt}. Source SHA ${report.source.sha}. Command: \`${report.command}\``, '');
  out.push('Scope: **desktop Linux headless engines driven by Playwright. This is NOT iOS Safari, Android Chrome, Firefox Android, Samsung Internet or any physical camera.** See PHYSICAL_DEVICE_CHECKLIST.md for what remains UNVERIFIED.', '');
  out.push('## Environments', '');
  out.push('| Engine | Browser | Version | Playwright | OS | Headless | Camera source | Date |', '|---|---|---|---|---|---|---|---|');
  for (const e of engines) {
    const x = report.engines[e];
    out.push(`| ${e} | ${esc(x.browserName ?? 'n/a')} | ${esc(x.version ?? 'UNAVAILABLE')} | ${report.playwright} | ${esc(report.os)} | ${x.headless ?? 'n/a'} | ${esc(x.cameraSource ?? 'n/a')} | ${report.date} |`);
    if (x.unavailableReason) out.push(`|  | UNAVAILABLE: ${esc(x.unavailableReason)} | | | | | | |`);
  }
  out.push('', '## Totals', '', '| Engine | pass | fail | unavailable | not-applicable |', '|---|---|---|---|---|');
  for (const e of engines) {
    const c = report.totals.perEngine[e];
    out.push(`| ${e} | ${c.pass} | ${c.fail} | ${c.unavailable} | ${c['not-applicable']} |`);
  }
  const o = report.totals.overall;
  out.push(`| **all** | ${o.pass} | ${o.fail} | ${o.unavailable} | ${o['not-applicable']} |`, '');
  out.push('Status key: PASS = assertions held in that engine; FAIL = assertion violated; UNAVAILABLE = engine/environment cannot run the check (never counted as pass); N/A = check does not apply. Parenthesised label = fidelity other than a real engine path (stub, SUBSTITUTE, emulated).', '');
  out.push('## Matrix', '', `| Check | Req | ${engines.join(' | ')} |`, `|---|---|${engines.map(() => '---').join('|')}|`);
  for (const c of report.checks) out.push(`| \`${c.id}\` ${esc(c.title)} | ${c.req} | ${engines.map((e) => esc(cell(c.engines[e]))).join(' | ')} |`);
  out.push('', '## Notes per check', '');
  for (const c of report.checks) {
    out.push(`### \`${c.id}\` ${esc(c.title)}`, '');
    for (const e of engines) {
      const r = c.engines[e];
      if (r === undefined) continue;
      out.push(`- **${e}**: ${LABEL[r.status]}${r.fidelity && r.fidelity !== 'real' ? ` (${r.fidelity})` : ''}. ${esc(r.notes ?? '')}${r.failures?.length ? ` FAILURES: ${esc(r.failures.slice(0, 5).join('; '))}` : ''}`);
    }
    out.push('');
  }
  if (report.lifecycle !== undefined) {
    out.push('## Lifecycle loops (start -> scan -> stop)', '');
    out.push('| Engine | Iterations | Duration s | ms/iter p50 | p95 | max | Live tracks after | Failures | Heap/RSS trend |', '|---|---|---|---|---|---|---|---|---|');
    for (const e of engines) {
      const l = report.lifecycle[e];
      if (l === undefined) continue;
      out.push(`| ${e} | ${l.iterations} | ${(l.durationMs / 1000).toFixed(1)} | ${fmt(l.iterMs?.p50)} | ${fmt(l.iterMs?.p95)} | ${fmt(l.iterMs?.max)} | ${l.liveTracksAfter} | ${l.failures} | ${esc(l.trendSummary ?? 'n/a')} |`);
    }
    out.push('');
  }
  if (report.network !== undefined) {
    const n = report.network;
    out.push('## Network isolation', '');
    out.push(`- External (non-localhost) requests attempted by pages during checks: **${n.externalRequests}**`);
    out.push(`- Local requests served by the qualification server: ${n.localRequests}`);
    out.push(`- Positive control (deliberate external fetch, aborted and counted separately): ${n.controlBlocked} blocked of ${n.controlAttempted} attempted`, '');
  }
  if (report.limitations?.length) {
    out.push('## Limitations', '');
    for (const l of report.limitations) out.push(`- ${esc(l)}`);
    out.push('');
  }
  return out.join('\n');
}

function fmt(n) {
  return n === undefined || !Number.isFinite(n) ? 'n/a' : n.toFixed(1);
}
