#!/usr/bin/env python3
"""Lane D negative controls: apply one mutation at a time to a throwaway copy (packages/_mut-D), run the two
security-qual test files (fast tier), record KILLED/SURVIVED, delete the copy. Never touches packages/qr-exchange.
Usage (repo root): python3 docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/mutate-d.py [M01 M02 ...]"""
import sys, subprocess, re, json, os
ROOT=os.path.abspath(os.path.join(os.path.dirname(__file__),'../../../../..'))
def mkmut():
    d=f'{ROOT}/packages/_mut-D'
    subprocess.run(['rm','-rf',d],check=True); os.makedirs(d)
    subprocess.run(f"tar -C {ROOT}/packages/qr-exchange --exclude=./node_modules --exclude=./dist --exclude=./coverage -cf - . | tar -C {d} -xf -",shell=True,check=True)
    subprocess.run(['sed','-i','s#"@ghostpay/qr-exchange"#"@ghostpay/mut-d"#',f'{d}/package.json'],check=True)
MUT=[
 ('M01','multipart.ts','regex `$` -> multiline (allows text after a newline)', "([A-Za-z0-9_-]+)$/;", "([A-Za-z0-9_-]+)$/m;"),
 ('M02','multipart.ts','drop end anchor `$`', "([A-Za-z0-9_-]+)$/;", "([A-Za-z0-9_-]+)/;"),
 ('M03','multipart.ts','drop CRC check', "  if (crcHex(session, index, total, data) !== crc) throw new QrExchangeError('BAD_CHUNK');\n", ""),
 ('M04','multipart.ts','index range off-by-one (index > total)', "index >= total", "index > total"),
 ('M05','multipart.ts','accept uppercase session hex', "^GPQ1\\/([0-9a-f]{16})", "^GPQ1\\/([0-9a-fA-F]{16})"),
 ('M06','multipart.ts','drop total <= 64 cap', "total > MAX_CHUNKS || ", ""),
 ('M07','multipart.ts','drop data <= 700 cap', " || data.length > MAX_CHUNK_CHARS)", ")"),
 ('M08','multipart.ts','error message leaks scanned text', "  if (m === null) throw new QrExchangeError('BAD_CHUNK');", "  if (m === null) { const e = new QrExchangeError('BAD_CHUNK'); e.message += ' ' + text; throw e; }"),
 ('M09','multipart.ts','Unicode decimal digits (\\p{Nd}, u flag) accepted as index', "\\/(0|[1-9][0-9]?)\\/([1-9][0-9]?)\\/([0-9a-f]{8})\\/([A-Za-z0-9_-]+)$/;", "\\/(0|[1-9][0-9]?|\\p{Nd})\\/([1-9][0-9]?)\\/([0-9a-f]{8})\\/([A-Za-z0-9_-]+)$/u;"),
 ('M10','assembler.ts','skip session compare', "c.session !== this.#session || ", ""),
 ('M11','assembler.ts','return internal payload instead of slice() copy', "payload: this.#done.slice()", "payload: this.#done"),
 ('M12','assembler.ts','skip final SHA-256 prefix integrity compare', "    if (sessionIdOf(bytes) !== this.#session) return this.#fail();\n", ""),
 ('M13','assembler.ts','skip CHUNK_CONFLICT (first body silently kept)', "    } else if (held !== c.data) {\n      throw new QrExchangeError('CHUNK_CONFLICT');\n    }", "    }"),
 ('M14','assembler.ts','overwrite held part with conflicting body', "    } else if (held !== c.data) {\n      throw new QrExchangeError('CHUNK_CONFLICT');\n    }", "    } else if (held !== c.data) {\n      this.#parts[c.index] = c.data;\n      throw new QrExchangeError('CHUNK_CONFLICT');\n    }"),
 ('M15','assembler.ts','reset() keeps completed payload', "    this.#received = 0;\n    this.#done = null;\n  }", "    this.#received = 0;\n  }"),
 ('M16','assembler.ts','no idle expiry', "now - this.#lastActivity > this.#maxAgeMs", "false"),
 ('M17','assembler.ts','expiry boundary >=', "now - this.#lastActivity > this.#maxAgeMs", "now - this.#lastActivity >= this.#maxAgeMs"),
 ('M18','assembler.ts','rejected (foreign) frames refresh idle deadline', "    if (this.#session === null) {\n      this.#session = c.session;", "    if (this.#session !== null) this.#lastActivity = now;\n    if (this.#session === null) {\n      this.#session = c.session;"),
 ('M19','assembler.ts','skip total compare', " || c.total !== this.#total", ""),
 ('M20','assembler.ts','skip equal-length chunk rule', "      if (last ? len > size : len !== size) return this.#fail();\n", ""),
 ('M21','multipart.ts','parseChunk beacons via fetch (errors swallowed)', "  const m = CHUNK_RE.exec(text);", "  try { void (globalThis as { fetch?: (u: string) => unknown }).fetch?.('https://example.invalid/'); } catch { /* hidden */ }\n  const m = CHUNK_RE.exec(text);"),
 ('M22','readers.ts','jsQR decode opens a WebSocket (errors swallowed)', "      const r = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });", "      try { const W = (globalThis as { WebSocket?: new (u: string) => unknown }).WebSocket; if (W) new W('wss://example.invalid/'); } catch { /* hidden */ }\n      const r = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });"),
 ('M23','multipart.ts','parseChunk coerces objects with String()', "  if (typeof text !== 'string' || text.length > MAX_CHUNK_TEXT_LEN) throw new QrExchangeError('BAD_CHUNK');", "  if (typeof text === 'object' && text !== null) text = String(text);\n  if (typeof text !== 'string' || text.length > MAX_CHUNK_TEXT_LEN) throw new QrExchangeError('BAD_CHUNK');"),
]
only = sys.argv[1:] 
res=[]
for mid,f,desc,old,new in MUT:
    if only and mid not in only: continue
    mkmut()
    p=f'{ROOT}/packages/_mut-D/src/{f}'
    s=open(p).read()
    if s.count(old)!=1:
        res.append((mid,desc,'NOT APPLIED',''));continue
    open(p,'w').write(s.replace(old,new))
    r=subprocess.run('../../node_modules/.bin/vitest run src/security-qual.isolation.test.ts src/security-qual.malformed.fuzz.test.ts --coverage=false 2>&1',shell=True,cwd=f'{ROOT}/packages/_mut-D',capture_output=True,text=True)
    out=r.stdout
    tests=re.findall(r'Tests\s+(.*)',out)
    fails=[l.strip() for l in out.splitlines() if l.strip().startswith('FAIL')]
    errs=[l.strip() for l in out.splitlines() if re.match(r'\s*(AssertionError|Error|TypeError|RangeError|QrExchangeError)',l)]
    res.append((mid,desc,'KILLED' if r.returncode!=0 else 'SURVIVED',(tests[-1] if tests else '?'), fails[:3], errs[:2]))
    subprocess.run(['rm','-rf',f'{ROOT}/packages/_mut-D'])
for x in res: print(json.dumps(x))
