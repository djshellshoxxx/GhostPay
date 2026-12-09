// Negative controls for native-browser.mjs: build deliberately broken copies of qr-exchange under packages/_mut-C
// (git-excluded), run the qualification against each, and require the targeted checks to FAIL.
//
//   node packages/qr-exchange/qualification/native-browser/negative-controls.mjs [--only M1,M3] [--keep]
//
// Writes docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/browser/negative-controls.{json,md}. Production sources are never edited:
// each mutation patches a COPY of src/ and compiles it with tsc into packages/_mut-C/<id>/dist, which the runner serves via --dist.
// The "FIX" control applies the proposed fix for DEF-C-1 and requires the previously failing check to pass.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, '../..');
const ROOT = resolve(PKG, '../..');
const MUT = join(ROOT, 'packages/_mut-C');
const OUT = join(ROOT, 'docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/browser');
const RUNNER = join(PKG, 'qualification/native-browser.mjs');
const TSC = join(ROOT, 'node_modules/.bin/tsc');

/** Each patch must match exactly once. `expectFail` lists check ids that must report status "fail" in Chromium; `expectPass` must stay pass. */
const MUTATIONS = [
  { id: 'M1', title: 'skip track.stop() in stream cleanup', file: 'camera.ts', from: '      track.stop();', to: '      /* MUTATION: track.stop() skipped */', only: 'f1,d1,l1,i1', expectFail: ['f1-track-cleanup', 'd1-startup-failures', 'l1-resource-cleanup', 'i1-cancel-scan-latency'] },
  { id: 'M1b', title: 'skip track.stop() (lifecycle loop leaks live tracks)', file: 'camera.ts', from: '      track.stop();', to: '      /* MUTATION: track.stop() skipped */', only: 'j1', lifecycle: 12, expectFail: ['j1-lifecycle-loop'] },
  { id: 'M2', title: 'stopVideo no longer detaches srcObject', file: 'camera.ts', from: '  stopStream(video.srcObject);\n  video.srcObject = null;\n}', to: '  stopStream(video.srcObject);\n}', only: 'f1', expectFail: ['f1-track-cleanup'] },
  { id: 'M3', title: 'no jsQR fallback after the native detector throws', file: 'readers.ts', from: '          fallback ??= createSoftwareReader(env.document);\n        }', to: '          return null;\n        }', only: 'b3', expectFail: ['b3-detector-throw-fallback'], runnerTimeoutMs: 150_000 },
  { id: 'M4', title: 'canvas grabber downscale cap removed', file: 'readers.ts', from: '      const scale = Math.min(1, maxDim / Math.max(vw, vh));', to: '      const scale = 1; void maxDim;', only: 'g1', expectFail: ['g1-canvas-grabber-video'] },
  { id: 'M5', title: 'image byte-size gate removed', file: 'readers.ts', from: "  if (size > (options.maxBytes ?? MAX_IMAGE_BYTES)) throw new QrExchangeError('TOO_LARGE');", to: '  void MAX_IMAGE_BYTES;', only: 'h2b', expectFail: ['h2b-oversize-bytes'] },
  { id: 'M6', title: 'NotAllowedError no longer maps to CAMERA_DENIED', file: 'camera.ts', from: "    case 'NotAllowedError':\n    case 'SecurityError':", to: "    case 'SecurityError':", only: 'c1,c4', expectFail: ['c1-permission-denied', 'c4-error-mapping-stub'] },
  { id: 'M7', title: 'scan wait timer never cleared on abort', file: 'camera.ts', from: '      clearTimeout(timer);\n      signal?.removeEventListener', to: '      signal?.removeEventListener', only: 'l1', expectFail: ['l1-resource-cleanup'] },
  { id: 'M8', title: 'decodeQrImage leaks the ImageBitmap (close() removed)', file: 'readers.ts', from: '      bitmap.close();', to: '      void bitmap;', only: 'i2', expectFail: ['i2-cancel-decode-image'] },
  { id: 'M9', title: 'jsQR decoder always returns null', file: 'readers.ts', from: '      return r === null ? null : r.data;', to: '      void r; return null;', only: 'b1,b2', expectFail: ['b1-jsqr-decode', 'b2-default-reader-fallback'], runnerTimeoutMs: 200_000 },
  { id: 'M10', title: 'scan loop ignores abort (never checks signal)', file: 'camera.ts', from: '    while (signal?.aborted !== true) {', to: '    while (true) {', only: 'i1', expectFail: ['i1-cancel-scan-latency'], runnerTimeoutMs: 200_000 },
  { id: 'M12', title: 'canvas grabber keeps every frame (ImageData) alive: native-memory leak with flat DOM', file: 'readers.ts', from: '      return ctx.getImageData(0, 0, w, h);', to: "      const kept = ctx.getImageData(0, 0, w, h);\n      ((globalThis as unknown as { __leak?: unknown[] }).__leak ??= []).push(kept);\n      return kept;", only: 'j1', lifecycle: 700, expectFail: ['j1-lifecycle-loop'], expectFailureMatching: /PSS still growing/, runnerTimeoutMs: 420_000 },
  { id: 'M13', title: 'canvas grabber keeps every canvas element alive (DOM-node leak)', file: 'readers.ts', from: '      canvas ??= makeCanvas();', to: "      canvas ??= makeCanvas();\n      ((globalThis as unknown as { __leak?: unknown[] }).__leak ??= []).push(canvas);", only: 'j1', lifecycle: 200, expectFail: ['j1-lifecycle-loop'], expectFailureMatching: /DOM nodes grew/, runnerTimeoutMs: 300_000 },
  { id: 'M11', title: 'vendored jsQR missing from dist (precondition)', file: undefined, only: 'b1', expectRunnerExit: 2, afterBuild: (dist) => rmSync(join(dist, 'vendor'), { recursive: true, force: true }) },
  {
    id: 'FIX1', title: 'DEF-C-1 proposed fix: scanFromVideo ends when every camera track has ended', kind: 'fix', only: 'e1,f1,i1,l1', expectPass: ['e1-camera-interruption', 'f1-track-cleanup', 'i1-cancel-scan-latency', 'l1-resource-cleanup'],
    patches: [
      { file: 'camera.ts', from: "  getSettings?(): { readonly deviceId?: string };\n}", to: "  getSettings?(): { readonly deviceId?: string };\n  /** MediaStreamTrack.readyState; 'ended' once the device is gone or the track was stopped. */\n  readonly readyState?: string;\n}" },
      { file: 'camera.ts', from: '      if (video.srcObject !== ownedStream) break;\n', to: "      if (video.srcObject !== ownedStream) break;\n      if (allTracksEnded(ownedStream)) throw new QrExchangeError('CAMERA_UNAVAILABLE');\n" },
      { file: 'camera.ts', from: '/** Stops tracks on a captured stream', to: "/** True when the stream has tracks and every one reports readyState 'ended' (device unplugged, revoked or stopped elsewhere). */\nfunction allTracksEnded(stream: unknown): boolean {\n  if (!isStream(stream)) return false;\n  try {\n    const tracks = stream.getTracks();\n    return tracks.length > 0 && tracks.every((t) => t.readyState === 'ended');\n  } catch {\n    return false;\n  }\n}\n\n/** Stops tracks on a captured stream" },
    ],
  },
];

function patchOnce(text, from, to, label) {
  const first = text.indexOf(from);
  if (first < 0) throw new Error(`${label}: pattern not found`);
  if (text.indexOf(from, first + 1) >= 0) throw new Error(`${label}: pattern is not unique`);
  return text.slice(0, first) + to + text.slice(first + from.length);
}

function build(m, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(PKG, 'src'), join(dir, 'src'), { recursive: true, filter: (s) => !/\.(test|testutil)\.ts$/.test(s) });
  const patches = m.patches ?? (m.file === undefined ? [] : [{ file: m.file, from: m.from, to: m.to }]);
  for (const p of patches) {
    const f = join(dir, 'src', p.file);
    writeFileSync(f, patchOnce(readFileSync(f, 'utf8'), p.from, p.to, `${m.id} ${p.file}`));
  }
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    extends: '../../../tsconfig.base.json',
    compilerOptions: { noEmit: false, allowJs: true, rootDir: 'src', outDir: 'dist', declaration: false, sourceMap: false, types: [], paths: {}, noUnusedLocals: false },
    include: ['src/**/*.ts', 'src/**/*.mjs'],
    exclude: ['src/**/*.test.ts', 'src/**/*.testutil.ts'],
  }, null, 2));
  const r = spawnSync(TSC, ['-p', join(dir, 'tsconfig.json')], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${m.id}: tsc failed\n${(r.stdout + r.stderr).slice(0, 1500)}`);
  m.afterBuild?.(join(dir, 'dist'));
}

function runQualification(m, dir, scratch) {
  const args = [RUNNER, '--engines', m.engine ?? 'chromium', '--dist', join(dir, 'dist'), '--only', m.only, '--lifecycle', String(m.lifecycle ?? 0), '--lifecycle-other', '0', '--skip-multipart', '--out', scratch];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: m.runnerTimeoutMs ?? 120_000, env: process.env });
  const matrixFile = join(scratch, 'browser-matrix.json');
  const matrix = existsSync(matrixFile) ? JSON.parse(readFileSync(matrixFile, 'utf8')) : undefined;
  return { exit: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', matrix };
}

function main() {
  const argv = process.argv.slice(2);
  const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : undefined;
  const keep = argv.includes('--keep');
  const list = MUTATIONS.filter((m) => only === undefined || only.includes(m.id));
  mkdirSync(OUT, { recursive: true });
  const scratchRoot = mkdtempSync(join(tmpdir(), 'ghostpay-negctl-'));
  const results = [];
  try {
    for (const m of list) {
      const dir = join(MUT, m.id.toLowerCase());
      const scratch = join(scratchRoot, m.id);
      const started = Date.now();
      const entry = { id: m.id, title: m.title, kind: m.kind ?? 'mutation', targetChecks: m.expectFail ?? m.expectPass ?? [], verdict: 'ERROR', observed: {}, notes: '' };
      try {
        build(m, dir);
        const run = runQualification(m, dir, scratch);
        const checks = Object.fromEntries((run.matrix?.checks ?? []).map((c) => [c.id, c.engines[m.engine ?? 'chromium']]));
        for (const id of entry.targetChecks) entry.observed[id] = checks[id] === undefined ? 'not-run' : `${checks[id].status}${checks[id].failures?.length ? `: ${checks[id].failures.slice(0, 3).map((f) => f.slice(0, 200)).join(' / ')}` : ''}`;
        entry.runnerExit = run.exit;
        if (m.expectRunnerExit !== undefined) {
          entry.verdict = run.exit === m.expectRunnerExit ? 'DETECTED' : 'MISSED';
          entry.notes = `runner exit ${run.exit}: ${(run.stderr || run.stdout).split('\n').find((l) => /error/i.test(l)) ?? ''}`.trim();
        } else if (m.kind === 'fix') {
          const bad = (m.expectPass ?? []).filter((id) => checks[id]?.status !== 'pass');
          entry.verdict = bad.length === 0 ? 'FIX-VERIFIED' : 'FIX-NOT-VERIFIED';
          entry.notes = bad.length ? `not passing: ${bad.join(', ')}` : 'all target checks pass with the fix applied';
        } else {
          const missed = (m.expectFail ?? []).filter((id) => checks[id]?.status !== 'fail' || (m.expectFailureMatching !== undefined && !(checks[id].failures ?? []).some((f) => m.expectFailureMatching.test(f))));
          entry.verdict = missed.length === 0 ? 'DETECTED' : 'MISSED';
          entry.notes = missed.length ? `runner did not report the expected fail for: ${missed.join(', ')}` : `runner reported fail for every targeted check${m.expectFailureMatching ? ` (including ${m.expectFailureMatching})` : ''}`;
        }
      } catch (e) {
        entry.notes = String(e.message).slice(0, 600);
      } finally {
        entry.seconds = Math.round((Date.now() - started) / 1000);
        if (!keep) rmSync(dir, { recursive: true, force: true });
      }
      console.log(`${entry.id.padEnd(5)} ${entry.verdict.padEnd(16)} ${entry.title} (${entry.seconds}s) ${entry.notes}`);
      results.push(entry);
    }
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
    if (!keep) rmSync(MUT, { recursive: true, force: true });
  }
  const detected = results.filter((r) => r.verdict === 'DETECTED' || r.verdict === 'FIX-VERIFIED').length;
  const report = { generatedAt: new Date().toISOString(), runner: 'packages/qr-exchange/qualification/native-browser.mjs --dist <mutated copy>', engine: 'chromium', total: results.length, detectedOrVerified: detected, results };
  writeFileSync(join(OUT, 'negative-controls.json'), `${JSON.stringify(report, null, 2)}\n`);
  const md = ['# Negative controls (Lane C native-browser runner)', '',
    `Generated ${report.generatedAt}. Each row builds a copy of qr-exchange under \`packages/_mut-C/<id>\` with ONE deliberate defect (production sources untouched), serves it to the real Chromium page through \`native-browser.mjs --dist\`, and requires the targeted checks to report **fail** (DETECTED). The copies are deleted afterwards. FIX rows apply a proposed fix and require the targeted checks to pass.`, '',
    `Result: ${detected} of ${results.length} controls behaved as required.`, '',
    '| ID | Defect injected | Targeted checks | Observed in Chromium | Verdict |', '|---|---|---|---|---|'];
  for (const r of results) md.push(`| ${r.id} | ${r.title} | ${r.targetChecks.map((c) => `\`${c}\``).join('<br>') || 'runner precondition'} | ${Object.entries(r.observed).map(([k, v]) => `\`${k}\`: ${v.replace(/\|/g, '/')}`).join('<br>') || r.notes.replace(/\|/g, '/')} | **${r.verdict}** |`);
  md.push('', 'Reproduce: `node packages/qr-exchange/qualification/native-browser/negative-controls.mjs` (Chromium only; add `--only M1,M3` to select, `--keep` to keep the copies).', '');
  writeFileSync(join(OUT, 'negative-controls.md'), md.join('\n'));
  console.log(`negative controls: ${detected}/${results.length} as required`);
  return detected === results.length ? 0 : 1;
}

process.exit(main());
