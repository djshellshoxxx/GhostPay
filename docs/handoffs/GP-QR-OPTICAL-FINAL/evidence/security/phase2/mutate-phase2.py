#!/usr/bin/env python3
"""Lane D phase 2: independent mutation re-check of lane A and lane B tests.
One mutation at a time on a throwaway copy packages/_mut-D (tar, no node_modules/dist/coverage, renamed package),
run the owning lane's fast-tier test files, record KILLED/SURVIVED, delete the copy.
Usage (repo root): python3 docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/phase2/mutate-phase2.py [ID ...]"""
import sys, subprocess, re, json, os
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../../../..'))
A = ['src/optical-corpus.test.ts', 'src/optical-boundary.test.ts']
B = ['src/protocol-model.test.ts', 'src/protocol-model.fuzz.test.ts', 'src/protocol-resilience.test.ts', 'src/protocol-stress.test.ts']
MUT = [
 # ---- lane A (readers.ts / vendor) ----
 ('PA01', A, 'readers.ts', 'jsQR wrapper alters text (first "0" -> "1")', "      return r === null ? null : r.data;", "      return r === null ? null : r.data.replace('0', '1');"),
 ('PA02', A, 'readers.ts', 'post-decode pixel cap removed', "    if (width * height > MAX_IMAGE_PIXELS) throw new QrExchangeError('TOO_LARGE');\n", ""),
 ('PA03', A, 'readers.ts', 'header (pre-decode) pixel cap disabled', "declared !== undefined && declared.width * declared.height > MAX_IMAGE_PIXELS", "false"),
 ('PA04', A, 'readers.ts', 'maxDim downscale removed (scale fixed at 1)', "    const scale = Math.min(1, (options.maxDim ?? MAX_IMAGE_DIM) / Math.max(width, height));", "    const scale = 1;"),
 ('PA05', A, 'readers.ts', 'abort ignored (throwIfAborted no-op)', "  if (signal?.aborted === true) throw new QrExchangeError('ABORTED');\n}", "  void signal;\n}"),
 ('PA06', A, 'readers.ts', 'bitmap never closed', "      bitmap.close();\n", ""),
 ('PA07', A, 'readers.ts', 'canvas not emptied in finally', "      canvas.width = 0;\n      canvas.height = 0;\n", ""),
 ('PA08', A, 'readers.ts', 'decoded text length cap removed', "text.length > 0 && text.length <= MAX_SCAN_TEXT_LEN ? text : null", "text.length > 0 ? text : null"),
 ('PA09', A, 'readers.ts', 'JPEG SOF width/height swapped', "return dims(be16(i + 7), be16(i + 5), i + 9);", "return dims(be16(i + 5), be16(i + 7), i + 9);"),
 ('PA10', A, 'readers.ts', 'SVG MIME allowed', " || type === 'image/svg+xml')", ")"),
 ('PA11', A, 'vendor/jsqr-1.4.0.mjs', 'vendor v23 alignment center reverted 78 -> 74', "        alignmentPatternCenters: [6, 30, 54, 78, 102],", "        alignmentPatternCenters: [6, 30, 54, 74, 102],"),
 # ---- lane B (assembler.ts / multipart.ts) ----
 ('PB01', B, 'assembler.ts', 'deadline refreshed before conflict check (right after session check)', "    if (this.#done !== null) return this.#result();\n", "    this.#lastActivity = now;\n    if (this.#done !== null) return this.#result();\n"),
 ('PB02', B, 'multipart.ts', 'CRC skipped for index 0 only', "  if (crcHex(session, index, total, data) !== crc)", "  if (index !== 0 && crcHex(session, index, total, data) !== crc)"),
 ('PB03', B, 'assembler.ts', 'session compared on first 8 hex only', "c.session !== this.#session || c.total", "c.session.slice(0, 8) !== this.#session.slice(0, 8) || c.total"),
 ('PB04', B, 'assembler.ts', 'integrity compares 32-bit prefix only', "if (sessionIdOf(bytes) !== this.#session) return this.#fail();", "if (sessionIdOf(bytes).slice(0, 8) !== this.#session.slice(0, 8)) return this.#fail();"),
 ('PB05', B, 'assembler.ts', 'expiry boundary > -> >=', "now - this.#lastActivity > this.#maxAgeMs", "now - this.#lastActivity >= this.#maxAgeMs"),
 ('PB06', B, 'assembler.ts', 'missing() skips the last index', "for (let i = 0; i < this.#parts.length; i++) if", "for (let i = 0; i < this.#parts.length - 1; i++) if"),
 ('PB07', B, 'assembler.ts', 'missing() non-empty after completion', "    if (this.#session === null || this.#done !== null) return [];", "    if (this.#session === null) return [];"),
 ('PB08', B, 'assembler.ts', 'completed state: foreign session after completion not rejected (returns cached)', "    } else if (c.session !== this.#session || c.total !== this.#total) {", "    } else if (this.#done === null && (c.session !== this.#session || c.total !== this.#total)) {"),
 ('PB09', B, 'assembler.ts', 'reset() leaves #received', "    this.#parts = [];\n    this.#received = 0;\n", "    this.#parts = [];\n"),
 ('PB10', B, 'assembler.ts', 'duplicates counted as new parts', "    if (held === undefined) {\n      this.#parts[c.index] = c.data;\n      this.#received++;\n    } else if", "    if (held === undefined || held === c.data) {\n      this.#parts[c.index] = c.data;\n      this.#received++;\n    } else if"),
 ('PB11', B, 'assembler.ts', 'progress reports received/(total+1)', "this.#received / this.#total,", "this.#received / (this.#total + 1),"),
]
def mkmut():
    d = f'{ROOT}/packages/_mut-D'
    subprocess.run(['rm', '-rf', d], check=True); os.makedirs(d)
    subprocess.run(f"tar -C {ROOT}/packages/qr-exchange --exclude=./node_modules --exclude=./dist --exclude=./coverage -cf - . | tar -C {d} -xf -", shell=True, check=True)
    subprocess.run(['sed', '-i', 's#"@ghostpay/qr-exchange"#"@ghostpay/mut-d"#', f'{d}/package.json'], check=True)
    return d
ALL = '--all-tests' in sys.argv
only = [a for a in sys.argv[1:] if not a.startswith('--')]
for mid, tests, f, desc, old, new in MUT:
    if only and mid not in only: continue
    d = mkmut()
    p = f'{d}/src/{f}'
    s = open(p).read()
    if s.count(old) != 1:
        print(json.dumps([mid, f, desc, 'NOT APPLIED', '', [], []])); subprocess.run(['rm', '-rf', d]); continue
    open(p, 'w').write(s.replace(old, new))
    if ALL:
        import glob
        tests = sorted(os.path.relpath(x, d) for x in glob.glob(f'{d}/src/*.test.ts'))
    r = subprocess.run(['../../node_modules/.bin/vitest', 'run', *tests, '--coverage=false'], cwd=d, capture_output=True, text=True)
    out = r.stdout + r.stderr
    open(f'{os.path.dirname(os.path.abspath(__file__))}/logs/{mid}{"-all" if ALL else ""}.log', 'w').write(out[-20000:])
    t = re.findall(r'(?m)^\s*Tests\s+(.*)', out)
    fails = [l.strip() for l in out.splitlines() if l.strip().startswith('FAIL')]
    errs = [l.strip() for l in out.splitlines() if re.match(r'\s*(AssertionError|Error|TypeError|RangeError|QrExchangeError)', l)]
    print(json.dumps([mid, f, desc, 'KILLED' if r.returncode != 0 else 'SURVIVED', t[-1] if t else '?', fails[:3], errs[:2]]), flush=True)
    subprocess.run(['rm', '-rf', d])
