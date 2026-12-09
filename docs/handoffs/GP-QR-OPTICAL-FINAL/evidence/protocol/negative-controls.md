# Negative controls (mutation copy) for the lane B model, fuzz and scenario tests

Source under mutation: `packages/qr-exchange/src/{assembler,multipart,base64url}.ts` at `1366f40c` (read-only in the working tree). Every mutant was applied to a throw-away copy `packages/_mut-B` (git-excluded, package name changed so npm workspaces do not clash), the original files were restored from `packages/qr-exchange/src` before each mutant, and the copy was removed at the end. No file under `packages/qr-exchange/src` was changed by this procedure.

Command per mutant (run in `packages/_mut-B`, fast tier, about 9 s each):

```
/home/user/GhostPay/node_modules/.bin/vitest run src/protocol-model.test.ts src/protocol-model.fuzz.test.ts --coverage=false --reporter=verbose
```

Baseline on the unmutated copy: `Tests 104 passed (104)` (96 scenario tests + 8 fuzz-file tests).

Result: 29 mutants, 25 killed, 4 survived. All survivors are equivalent or defense-in-depth (explained per row).

| id | mutation | result | failing tests |
|---|---|---|---|
| M01 | refresh idle deadline before the conflict check (the #294 defect class) (`assembler.ts`) | KILLED | 5 of 104 |
| M02 | drop the CRC check in parseChunk (`multipart.ts`) | KILLED | 12 of 104 |
| M03 | skip the session/total mismatch check entirely (`assembler.ts`) | KILLED | 17 of 104 |
| M04 | ignore a differing total (only compare session) (`assembler.ts`) | KILLED | 7 of 104 |
| M05 | skip the SHA-256 session integrity check (`assembler.ts`) | KILLED | 3 of 104 |
| M06 | expiry boundary off by one (exactly maxAgeMs expires) (`assembler.ts`) | KILLED | 65 of 104 |
| M07 | expiry boundary off by one (maxAgeMs + 1 still live) (`assembler.ts`) | KILLED | 71 of 104 |
| M08 | accepted duplicates do not refresh the idle deadline (`assembler.ts`) | KILLED | 2 of 104 |
| M09 | expired transfer is not discarded (`assembler.ts`) | KILLED | 71 of 104 |
| M10 | accept non-canonical index decimals (leading zeros) (`multipart.ts`) | KILLED | 1 of 104 |
| M11 | accept index >= total (`multipart.ts`) | KILLED | 9 of 104 |
| M12 | reset() does not clear the completed state (`assembler.ts`) | KILLED | 9 of 104 |
| M13 | skip the canonical base64url check at completion (`assembler.ts`) | survived | 0 of 104 |
| M14 | skip equal-length / last-not-longer chunk check (`assembler.ts`) | KILLED | 1 of 104 |
| M15 | silently accept a conflicting body (no CHUNK_CONFLICT) (`assembler.ts`) | KILLED | 9 of 104 |
| M16 | accept more than 64 chunks (`multipart.ts`) | KILLED | 3 of 104 |
| M17 | accept decoded payloads larger than 32768 bytes (`assembler.ts`) | KILLED | 1 of 104 |
| M18 | returned payload aliases internal state (no copy) (`assembler.ts`) | KILLED | 1 of 104 |
| M19 | a foreign chunk discards the transfer in progress (`assembler.ts`) | KILLED | 17 of 104 |
| M20 | encoder payload cap off by one (32769 accepted) (`multipart.ts`) | KILLED | 1 of 104 |
| M21 | missing() non-empty after completion (`assembler.ts`) | survived | 0 of 104 |
| M22 | CRC no longer covers the total (`multipart.ts`) | KILLED | 90 of 104 |
| M23 | harmless redundant refresh (EQUIVALENT mutant, must survive) (`assembler.ts`) | survived | 0 of 104 |
| M24 | decoder ignores spare bits after 2 leftover chars (assembler re-encode check still guards: defense in depth) (`base64url.ts`) | survived | 0 of 104 |
| M25 | BOTH canonical-base64url guards removed (decoder spare bits + assembler re-encode) (`assembler.ts + base64url.ts`) | KILLED | 2 of 104 |
| M27 | encoder grows chunk size with floor (65 chunks for 32 KiB) (`multipart.ts`) | KILLED | 3 of 104 |
| M28 | default chunk size 399 instead of 400 (`multipart.ts`) | KILLED | 3 of 104 |
| M31 | reject 700-char bodies (off by one) (`multipart.ts`) | KILLED | 6 of 104 |
| M32 | text length cap one short (737 -> 736) (`multipart.ts`) | KILLED | 4 of 104 |

## Failing excerpts

### M01: refresh idle deadline before the conflict check (the #294 defect class)

Edit: `"    const held = this.#parts[c.index];\n" => "    this.#lastActivity = now;\n    const held = this.#parts[c.index];\n"`

Outcome: `Tests  5 failed | 99 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > rejected input never changes state and never extends the idle deadline > held index 0 with another body`
- failing: `protocol-model.test.ts > rejected input never changes state and never extends the idle deadline > held index 2 with another body`

```
MISMATCH seed=2636928640 case=207 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=207)
maxAgeMs=100 originalOps=68 minimizedOps=5
op #4: add: real error SESSION_EXPIRED / model ok received=2/13 progress=0.15384615384615385 complete=false
  0: add[conflict]("GPQ1/208072b789af840d/5/13/b645f6d8/hcVQHW2kVFbXqEXcjRAipD3H3GGqLL_ye")
  1: tick(-84)
  2: add[valid]("GPQ1/208072b789af840d/5/13/eaa8b709/hcVQHW2kVFbXqEXcjRAipD3H3xGqLL_ye")
  3: boundary(maxAge-1)
  4: add[forgedShort]("GPQ1/208072b789af840d/2/13/53a7f663/iN_BeJvIK2aQvLE03wLBIro4jxzuuoIG")
```

### M02: drop the CRC check in parseChunk

Edit: `"  if (crcHex(session, index, total, data) !== crc) throw new QrExchangeError('BAD_CHUNK');\n" => ""`

Outcome: `Tests  12 failed | 92 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault missingDropsFirst`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`

```
MISMATCH seed=2636928640 case=0 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=0)
maxAgeMs=600000 originalOps=62 minimizedOps=1
op #0: add: real ok received=1/1 progress=1 complete=true payload=2B / model error BAD_CHUNK
  0: add[corrupt]("GPQ1/179aa3bfe56533ed/0/1/287cf808/OTs")
```

### M03: skip the session/total mismatch check entirely

Edit: `"} else if (c.session !== this.#session || c.total !== this.#total) {" => "} else if (false) {"`

Outcome: `Tests  17 failed | 87 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault missingDropsFirst`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`

```
MISMATCH seed=2636928640 case=0 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=0)
maxAgeMs=600000 originalOps=62 minimizedOps=2
op #1: add: real ok received=2/13 progress=0.15384615384615385 complete=false / model error SESSION_MISMATCH
  0: add[foreign]("GPQ1/b75b85f0adac51e3/3/13/cc8d027b/W5E3Q-AaMyA8iyB56qzQJWJY9wctItiIS")
  1: add[dup]("GPQ1/179aa3bfe56533ed/0/1/287cf848/OTs")
```

### M04: ignore a differing total (only compare session)

Edit: `"} else if (c.session !== this.#session || c.total !== this.#total) {" => "} else if (c.session !== this.#session) {"`

Outcome: `Tests  7 failed | 97 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > rejected input never changes state and never extends the idle deadline > same session, other total (re-chunked)`
- failing: `protocol-model.test.ts > rejected input never changes state and never extends the idle deadline > same session, forged total 5 (valid crc)`

```
MISMATCH seed=2636928640 case=10 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=10)
maxAgeMs=2 originalOps=70 minimizedOps=2
op #1: add: real ok received=2/20 progress=0.1 complete=false / model error SESSION_MISMATCH
  0: add[sibling]("GPQ1/874de16c2bec69f0/12/20/80d09b74/Qvwf478vD1U4Yr3l-03t4Fs...(237 chars)")
  1: add[dup]("GPQ1/874de16c2bec69f0/15/40/2b50c92a/bVtZsFS8xqWiksGBmx9X_RM...(137 chars)")
```

### M05: skip the SHA-256 session integrity check

Edit: `"    if (sessionIdOf(bytes) !== this.#session) return this.#fail();\n" => ""`

Outcome: `Tests  3 failed | 101 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > scenarios > conflicting frame for a NOT yet held index is accepted, then integrity fails at the end and everything is discarded`
- failing: `protocol-model.test.ts > scenarios > integrity failures with valid CRCs: wrong hash, spare bits, bad length shape; none ever completes with a payload`

```
MISMATCH seed=2636928640 case=17 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=17)
maxAgeMs=3 originalOps=52 minimizedOps=7
op #6: add: real ok received=7/7 progress=1 complete=true payload=2048B / model error INTEGRITY_FAILED
  0: add[conflict]("GPQ1/69b961090859a5a5/4/7/6ae9fc1a/55zyhstHbHMv0PIYz7Hxzhyml...(435 chars)")
  1: add[valid]("GPQ1/69b961090859a5a5/5/7/92c76b1f/gtcEUgvJ3xLUAQUHkpWSMWwX4...(435 chars)")
  2: add[valid]("GPQ1/69b961090859a5a5/3/7/9ed02d03/C1_iYs7OnKgXEFClewyNZxVfT...(435 chars)")
  3: add[valid]("GPQ1/69b961090859a5a5/6/7/513e9892/cIbNxdtdBW4zfvIu-_lxCezAO...(366 chars)")
  4: add[valid]("GPQ1/69b961090859a5a5/1/7/a13ae518/9Ayto0TjohQWUgi5V18GXDl6A...(435 chars)")
  5: add[valid]("GPQ1/69b961090859a5a5/2/7/fd9ccc0a/lCZemzVWqd2fh8MqCSr5Cgdkg...(435 chars)")
  6: add[valid]("GPQ1/69b961090859a5a5/0/7/f18372ae/R5uMQdiS7uy0LyjBy7KazRGdR...(435 chars)")
```

### M06: expiry boundary off by one (exactly maxAgeMs expires)

Edit: `"now - this.#lastActivity > this.#maxAgeMs" => "now - this.#lastActivity >= this.#maxAgeMs"`

Outcome: `Tests  65 failed | 39 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`
- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > rejected input never changes state and never extends the idle deadline > null`

```
MISMATCH seed=2636928640 case=8 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=8)
maxAgeMs=1 originalOps=29 minimizedOps=3
op #2: add: real error SESSION_EXPIRED / model ok received=2/10 progress=0.2 complete=false
  0: add[valid]("GPQ1/2bf0d833806c7c2b/8/10/f94edef6/EE7etTB-lwJWl5A68njtbATo...(436 chars)")
  1: boundary(maxAge+0)
  2: add[valid]("GPQ1/2bf0d833806c7c2b/3/10/a05722d4/embzY05Te-54KkwNF2zWYa5B...(436 chars)")
```

### M07: expiry boundary off by one (maxAgeMs + 1 still live)

Edit: `"now - this.#lastActivity > this.#maxAgeMs" => "now - this.#lastActivity > this.#maxAgeMs + 1"`

Outcome: `Tests  71 failed | 33 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault refreshOnReject`

```
MISMATCH seed=2636928640 case=1 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=1)
maxAgeMs=100 originalOps=47 minimizedOps=3
op #2: add: real error SESSION_MISMATCH / model error SESSION_EXPIRED
  0: add[foreign]("GPQ1/99d716bbae77dcf2/6/24/f6ac3353/h67S4txeBsY6_gAw4oC8BhHM7XcyzkMiMencNQOJ")
  1: boundary(maxAge+1)
  2: add[valid]("GPQ1/c3a08178aef92c17/0/1/b7322e06/h4EJsUZt5afujjmkb-ynMYqmm...(569 chars)")
```

### M08: accepted duplicates do not refresh the idle deadline

Edit: `"    this.#lastActivity = now;\n    if (this.#received === this.#total) this.#finish();" => "    if (held === undefined) this.#lastActivity = now;\n    if (this.#received === this.#total) this.#finish();"`

Outcome: `Tests  2 failed | 102 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > scenarios > expiry boundary: exactly maxAgeMs idle is live, maxAgeMs + 1 expires; accepted frames (new or duplicate) refresh`

```
MISMATCH seed=2636928640 case=131 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=131)
maxAgeMs=3 originalOps=68 minimizedOps=5
op #4: add: real error SESSION_EXPIRED / model ok received=2/7 progress=0.2857142857142857 complete=false
  0: add[valid]("GPQ1/b9839bc4321fa9cd/5/7/b120e5dc/TGBHA13ZmvtBiW4btvIYreSrY...(435 chars)")
  1: boundary(maxAge+0)
  2: add[dup]("GPQ1/b9839bc4321fa9cd/5/7/b120e5dc/TGBHA13ZmvtBiW4btvIYreSrY...(435 chars)")
  3: tick(+1)
  4: add[valid]("GPQ1/b9839bc4321fa9cd/4/7/423e6fbd/tM-F250LvebS2naq40h3iEZ-p...(435 chars)")
```

### M09: expired transfer is not discarded

Edit: `"      this.reset();\n      throw new QrExchangeError('SESSION_EXPIRED');" => "      throw new QrExchangeError('SESSION_EXPIRED');"`

Outcome: `Tests  71 failed | 33 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault refreshOnReject`

```
MISMATCH seed=2636928640 case=1 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=1)
maxAgeMs=100 originalOps=47 minimizedOps=3
op #2: session: real 99d716bbae77dcf2 / model null
  0: add[foreign]("GPQ1/99d716bbae77dcf2/6/24/f6ac3353/h67S4txeBsY6_gAw4oC8BhHM7XcyzkMiMencNQOJ")
  1: boundary(maxAge+1)
  2: add[valid]("GPQ1/c3a08178aef92c17/0/1/b7322e06/h4EJsUZt5afujjmkb-ynMYqmm...(569 chars)")
```

### M10: accept non-canonical index decimals (leading zeros)

Edit: `"(0|[1-9][0-9]?)\\/([1-9][0-9]?)" => "([0-9]{1,2})\\/([1-9][0-9]?)"`

Outcome: `Tests  1 failed | 103 passed (104)`, Test Files  1 failed | 1 passed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`

```
MISMATCH seed=2636928640 case=36 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=36)
maxAgeMs=50 originalOps=63 minimizedOps=1
op #0: add: real ok received=1/1 progress=1 complete=true payload=2B / model error BAD_CHUNK
  0: add[corrupt]("GPQ1/e2dbf5748636785d/00/1/55bddf7d/A8c")
```

### M11: accept index >= total

Edit: `"total > MAX_CHUNKS || index >= total || " => "total > MAX_CHUNKS || "`

Outcome: `Tests  9 failed | 95 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault missingDropsFirst`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`

```
MISMATCH seed=2636928640 case=2 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=2)
maxAgeMs=100 originalOps=39 minimizedOps=1
op #0: add: real error OTHER:TypeError / model error BAD_CHUNK
  0: add[forgedCount]("GPQ1/5cbba93cd3336791/18/1/4d06511d/nrDhk0k")
```

### M12: reset() does not clear the completed state

Edit: `"    this.#received = 0;\n    this.#done = null;\n  }" => "    this.#received = 0;\n  }"`

Outcome: `Tests  9 failed | 95 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault missingDropsFirst`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`

```
MISMATCH seed=2636928640 case=0 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=0)
maxAgeMs=600000 originalOps=62 minimizedOps=3
op #2: add: real ok received=0/1 progress=0 complete=true payload=2B / model ok received=1/1 progress=1 complete=true payload=2B
  0: add[valid]("GPQ1/179aa3bfe56533ed/0/1/287cf848/OTs")
  1: reset()
  2: add[valid]("GPQ1/179aa3bfe56533ed/0/1/287cf848/OTs")
```

### M13: skip the canonical base64url check at completion

Edit: `" || b64urlEncode(bytes) !== body" => ""`

Outcome: `Tests  104 passed (104)`, Test Files  2 passed (2)

EQUIVALENT given base64url.ts: b64urlDecode already rejects non-canonical input, so the assembler re-encode comparison is a redundant second guard (see M24/M25).

### M14: skip equal-length / last-not-longer chunk check

Edit: `"      if (last ? len > size : len !== size) return this.#fail();\n" => ""`

Outcome: `Tests  1 failed | 103 passed (104)`, Test Files  1 failed | 1 passed (2)

- failing: `protocol-model.test.ts > scenarios > integrity failures with valid CRCs: wrong hash, spare bits, bad length shape; none ever completes with a payload`

```
FAIL  src/protocol-model.test.ts > scenarios > integrity failures with valid CRCs: wrong hash, spare bits, bad length shape; none ever completes with a payload
AssertionError: expected true to be false // Object.is equality

- Expected
+ Received

- false
+ true

 ❯ src/protocol-model.test.ts:538:23
```

### M15: silently accept a conflicting body (no CHUNK_CONFLICT)

Edit: `"    } else if (held !== c.data) {\n      throw new QrExchangeError('CHUNK_CONFLICT');\n    }" => "    }"`

Outcome: `Tests  9 failed | 95 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault sessionNeverMismatches`
- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`

```
MISMATCH seed=2636928640 case=3 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=3)
maxAgeMs=3 originalOps=55 minimizedOps=2
op #1: add: real ok received=1/7 progress=0.14285714285714285 complete=false / model error CHUNK_CONFLICT
  0: add[forgedShort]("GPQ1/69b961090859a5a5/5/7/1a8ff4c7/gtcEUgvJ3xLUAQUHkpWSMWwX4...(434 chars)")
  1: add[valid]("GPQ1/69b961090859a5a5/5/7/92c76b1f/gtcEUgvJ3xLUAQUHkpWSMWwX4...(435 chars)")
```

### M16: accept more than 64 chunks

Edit: `"total > MAX_CHUNKS || " => ""`

Outcome: `Tests  3 failed | 101 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > rejected input never changes state and never extends the idle deadline > total 65`
- failing: `protocol-model.test.ts > resource exhaustion and hostile strings > 64-chunk limit: 64 accepted, 65 rejected even with a valid crc; the 700-char body limit holds`

```
MISMATCH seed=2636928640 case=7 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=7)
maxAgeMs=1000 originalOps=27 minimizedOps=1
op #0: add: real ok received=1/65 progress=0.015384615384615385 complete=false / model error BAD_CHUNK
  0: add[forgedCount]("GPQ1/32ab186a77b8e098/0/65/8317fbce/JPo10hoGuw6wLg2_y_WSGlSIUnPo1P7QuQ")
```

### M17: accept decoded payloads larger than 32768 bytes

Edit: `"bytes.length > MAX_PAYLOAD_BYTES || " => ""`

Outcome: `Tests  1 failed | 103 passed (104)`, Test Files  1 failed | 1 passed (2)

- failing: `protocol-model.test.ts > scenarios > payload larger than 32768 bytes cannot be assembled: INTEGRITY_FAILED after 64 x 700 chars`

```
FAIL  src/protocol-model.test.ts > scenarios > payload larger than 32768 bytes cannot be assembled: INTEGRITY_FAILED after 64 x 700 chars
Error: add: real ok received=64/64 progress=1 complete=true payload=33600B / model error INTEGRITY_FAILED
 ❯ step src/protocol-model.test.ts:48:34
     46| function step(ls: LockStep, text: unknown): Observed {
     47|   const r = ls.add(text);
     48|   if (r.mismatch !== null) throw new Error(r.mismatch);
       |                                  ^
     49|   return r.outcome;
     50| }
 ❯ rejects src/protocol-model.test.ts:57:13
```

### M18: returned payload aliases internal state (no copy)

Edit: `"complete: true, payload: this.#done.slice()" => "complete: true, payload: this.#done"`

Outcome: `Tests  1 failed | 103 passed (104)`, Test Files  1 failed | 1 passed (2)

- failing: `protocol-model.test.ts > scenarios > completed state: repeated frames return the completed result (fresh payload copy), foreign frames mismatch, never expires`

```
FAIL  src/protocol-model.test.ts > scenarios > completed state: repeated frames return the completed result (fresh payload copy), foreign frames mismatch, never expires
Error: add: real ok received=6/6 progress=1 complete=true payload=900B / model ok received=6/6 progress=1 complete=true payload=900B
 ❯ step src/protocol-model.test.ts:48:34
     46| function step(ls: LockStep, text: unknown): Observed {
     47|   const r = ls.add(text);
     48|   if (r.mismatch !== null) throw new Error(r.mismatch);
       |                                  ^
     49|   return r.outcome;
     50| }
 ❯ ok src/protocol-model.test.ts:52:13
```

### M19: a foreign chunk discards the transfer in progress

Edit: `"      throw new QrExchangeError('SESSION_MISMATCH');" => "      this.reset();\n      throw new QrExchangeError('SESSION_MISMATCH');"`

Outcome: `Tests  17 failed | 87 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault missingDropsFirst`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`

```
MISMATCH seed=2636928640 case=0 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=0)
maxAgeMs=600000 originalOps=62 minimizedOps=2
op #1: session: real null / model b75b85f0adac51e3
  0: add[foreign]("GPQ1/b75b85f0adac51e3/3/13/cc8d027b/W5E3Q-AaMyA8iyB56qzQJWJY9wctItiIS")
  1: add[dup]("GPQ1/179aa3bfe56533ed/0/1/287cf848/OTs")
```

### M20: encoder payload cap off by one (32769 accepted)

Edit: `"export const MAX_PAYLOAD_BYTES = 32 * 1024;" => "export const MAX_PAYLOAD_BYTES = 32 * 1024 + 1;"`

Outcome: `Tests  1 failed | 103 passed (104)`, Test Files  1 failed | 1 passed (2)

- failing: `protocol-model.test.ts > encoder equals the model for the full size x chunkChars matrix > boundaries: 1 byte -> 1 chunk, 32768 bytes -> exactly 64 chunks of 683 chars, 32769 TOO_LARGE, empty BAD_INPUT`

```
FAIL  src/protocol-model.test.ts > encoder equals the model for the full size x chunkChars matrix > boundaries: 1 byte -> 1 chunk, 32768 bytes -> exactly 64 chunks of 683 chars, 32769 TOO_LARGE, empty BAD_INPUT
AssertionError: expected function to throw an error, but it didn't
 ❯ src/protocol-model.test.ts:174:58
    172|     expect(parsed(max[0]).data).toHaveLength(683);
    173|     expect(Math.max(...max.map((f) => f.length))).toBe(720); // README…
    174|     expect(() => encodeMultipart(new Uint8Array(32769))).toThrowError(…
       |                                                          ^
    175|     expect(modelEncode(new Uint8Array(32769))).toEqual({ ok: false, co…
    176|     expect(() => encodeMultipart(new Uint8Array(0))).toThrowError(expe…
```

### M21: missing() non-empty after completion

Edit: `"if (this.#session === null || this.#done !== null) return [];" => "if (this.#session === null) return [];"`

Outcome: `Tests  104 passed (104)`, Test Files  2 passed (2)

EQUIVALENT: after completion every part is held, so the loop already returns an empty list.

### M22: CRC no longer covers the total

Edit: `"return crc32Ascii('${session}/${String(index)}/${String(total)}/${data}')" => "return crc32Ascii('${session}/${String(index)}/${data}')"`

Outcome: `Tests  90 failed | 14 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault missingDropsFirst`
- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne`

```
FAIL  src/protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault swallowConflict
 FAIL  src/protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault missingDropsFirst
 FAIL  src/protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault boundaryPlusOne
 FAIL  src/protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault refreshOnReject
 FAIL  src/protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault sessionNeverMismatches
AssertionError: expected { opIndex: +0, …(1) } to be null

- Expected:
null
```

### M23: harmless redundant refresh (EQUIVALENT mutant, must survive)

Edit: `"      this.#parts[c.index] = c.data;\n      this.#received++;" => "      this.#parts[c.index] = c.data;\n      this.#received++;\n      this.#lastActivity = now;"`

Outcome: `Tests  104 passed (104)`, Test Files  2 passed (2)

EQUIVALENT by construction (a redundant refresh on an accepted new part; the code refreshes again two lines later). Included to prove the suite is not trivially red.

### M24: decoder ignores spare bits after 2 leftover chars (assembler re-encode check still guards: defense in depth)

Edit: `"    if ((vals[i + 1]! & 15) !== 0) throw new QrExchangeError('BAD_CHUNK');\n" => ""`

Outcome: `Tests  104 passed (104)`, Test Files  2 passed (2)

SURVIVES BY DESIGN: defense in depth, the assembler re-encode check still rejects non-canonical text. M25 removes both guards and is killed.

### M25: BOTH canonical-base64url guards removed (decoder spare bits + assembler re-encode)

Edit: `base64url.ts: "    if ((vals[i + 1]! & 15) !== 0) throw new QrExchangeError('BAD_CHUNK');\n" => "" ; assembler.ts: " || b64urlEncode(bytes) !== body" => ""`

Outcome: `Tests  2 failed | 102 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > scenarios > integrity failures with valid CRCs: wrong hash, spare bits, bad length shape; none ever completes with a payload`

```
MISMATCH seed=2636928640 case=387 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=387)
maxAgeMs=50 originalOps=66 minimizedOps=2
op #1: add: real ok received=2/2 progress=1 complete=true payload=25B / model error INTEGRITY_FAILED
  0: add[conflict]("GPQ1/c71f1b937027a97a/1/2/d22553e5/Pm")
  1: add[valid]("GPQ1/c71f1b937027a97a/0/2/7418b5ac/J4la1kfqa3b0A6AMclB1qEUpWipHQE4P")
```

### M27: encoder grows chunk size with floor (65 chunks for 32 KiB)

Edit: `"size = Math.ceil(body.length / MAX_CHUNKS);" => "size = Math.floor(body.length / MAX_CHUNKS);"`

Outcome: `Tests  3 failed | 101 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > model primitives agree with external (Python) vectors > model and implementation encoders reproduce every external frame list (hash, count, sizes, samples)`
- failing: `protocol-model.test.ts > encoder equals the model for the full size x chunkChars matrix > byte-identical frames or identical error code; every frame <= 737 chars; n <= 64`

```
FAIL  src/protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation
AssertionError: expected [ …(65) ] to deeply equal [ …(64) ]

- Expected
+ Received

  [
-   "GPQ1/e49f756894b755e6/0/64/927a1deb/uPyPNb5NseOtqAMoqievYVnH1sOcJWrCUoAInUJd6dxo-PFGLrwEs-RhBKdPIMJARNdmNNILgDF8AaZYn5lKfHV7evDL_6zeIY8S7yoYJVCLYjoBI_BSuokaqWRNqSrw_puOVuhB7rmB4IlTZhLr1UFEIgsCT8tIoDsVQivbevM7254rKrEfxy8t9bpxEWV08XG_y498v1lAGd-wTtj_mHuOi8V3oAYFUMUBtoGSz13lMn8MBoDBm-XWbB6qR6Ja51F6-8lwOBabhs1e2fky2Nq0sn5wr_q75-n_XBJWYgP1CSyzIJe_NSTIjDQQAJqo1qKKJwlrxI-yMC1PRMqqs-0qtYQM3LlGAmAL8HrNOIiH0W6KPMjSXw7zfcyYWet2blgj2gui9fJljGR0zGWPkoao-NeGPAlkpRhH2jeKlZ5_YUn8oWyTtVtaPwMeoJURICfiywyClzw0dD53yNCM7liF9LOpbB91b2ciQ892ouB1C3kQ63imEnufcVVaEh8dcvFv1ThXGuNKvJ-XywvaZM23LP90EtpvzzaUWv-UX0LgkO-axTohXUwO5IL2xz_NFY0TO_ms0Po8HT-AEomwFvJ4-MuohReX7VGPzvWjdnAfL11nUlU8mwyMhjN2Zj5CZWVc6jjJtHCltKvnUofRdUNsScEg5hz-btq7ORkdCXl",
-   "GPQ1/e49f756894b755e6/1/64/6924faa5/Pns4LCxhn6J7cI7firWYgjlMgLadcgGMzI0scoZDtbCYthMlfgpCS34FcDTvGE3nY02xWOPer3hL2S_WjF2myS2bq6Na5xVyaFI1FFjFf4HFgy5gXSIYIZlNX8p9i9XxuRvLgdGQGycU-VFtKUKQAH02tFsRi5ON8
```

### M28: default chunk size 399 instead of 400

Edit: `"export const DEFAULT_CHUNK_CHARS = 400;" => "export const DEFAULT_CHUNK_CHARS = 399;"`

Outcome: `Tests  3 failed | 101 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > model primitives agree with external (Python) vectors > model and implementation encoders reproduce every external frame list (hash, count, sizes, samples)`
- failing: `protocol-model.test.ts > encoder equals the model for the full size x chunkChars matrix > byte-identical frames or identical error code; every frame <= 737 chars; n <= 64`

```
FAIL  src/protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation
AssertionError: expected [ …(17) ] to deeply equal [ …(16) ]

- Expected
+ Received

  [
-   "GPQ1/3fba39f9ed2468df/0/16/463052bf/--pqeRpqvpL7RMnOzvV3C_bzJ6Z13i2bENk383r8K2Ua0vu689DljE2e8B5Ertt26dqWj9BiB3h2KWpceD1jxBbQ6w2Loz8EL4mmsxnodeBwDA1CsMn4MZzE00q1tt1WcV5yEHA0Cxn0PCuRnv0LwoN7j4tG7TdsJPl36QqTs7sNIWVeAh3eORGQ3yyjbDv2fzCAsAwNlG420ULkGfvD0kHvfqU5EIreaQfbKsDY3Z4GVaCUrhX4VXW4P0V0K6q2cY7W0yfEduPT98hU5SdOln0CvEGf4kB9wZUvzQLLadzvSkDRswr-zzF_EfW1x-j1_Fh_XPMuYO3IwCtGaCzcMaiLvG6OVWoX7rFQXcEz9avDafPu7UdfCRI7Yv_h_CAzbpLuByW6CnLa_9j5",
-   "GPQ1/3fba39f9ed2468df/1/16/e3cd69b7/2FHNbyv1OKbqN-8h6_TBDwXCob5DhasYl38ex1WbQ-iAPeva07meJlg92hE_hGjIk6Md2jASzOfoxSSCT1vGNBZSkLU5Q-DF7ZJFfwwA1UAKzqmYMiFUg5mngsmJ66XvSimtHWoRSRz9JRMrJ-Wky1WMSi70MQGiKMblTW3CFRC_xlfiVI1fiZA4ryIiKzMv0ly-90ELmMxEGt2m6ujx07uwLtISyUfuA8fW73u2hIeWP0GBs3S_f3apHlMfE_jnVC7AdY2-EhwHKH7_SAvxUFO4Jsv0UYq-y8y-Zl03c9dFSnz98GNkbABy-o7nc-GvZyQjEr0xJG_ps0tQWPYEk37FGUdofNes7L6n3raf-OGfbVk0Cz8awVd_5q_uLpwC0C61zurBLICdMJNI",
-   "GPQ1/3fba39f9ed2468df/2/16/de8d0e1f/
```

### M31: reject 700-char bodies (off by one)

Edit: `"data.length > MAX_CHUNK_CHARS)" => "data.length >= MAX_CHUNK_CHARS)"`

Outcome: `Tests  6 failed | 98 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > fuzz harness self-check (negative controls at the API boundary) > detects and minimizes the injected fault sessionNeverMismatches`
- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > correct reconstruction (sizes x chunk sizes x orders) > payload bytes, progress, received, total and exact missing() after every frame`

```
MISMATCH seed=2636928640 case=34 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=34)
maxAgeMs=600000 originalOps=34 minimizedOps=1
op #0: add: real error BAD_CHUNK / model ok received=1/39 progress=0.02564102564102564 complete=false
  0: add[foreign]("GPQ1/3599432d7f86ccc9/31/39/2797cc1e/dketuzgt63lNF2Ii6YqJZei...(737 chars)")
```

### M32: text length cap one short (737 -> 736)

Edit: `"+ 1 + MAX_CHUNK_CHARS;" => "+ 1 + MAX_CHUNK_CHARS - 1;"`

Outcome: `Tests  4 failed | 100 passed (104)`, Test Files  2 failed (2)

- failing: `protocol-model.fuzz.test.ts > state-transition fuzz: real Assembler vs reference model (fast tier) > 2000 seeded random operation sequences, compared after every operation`
- failing: `protocol-model.test.ts > correct reconstruction (sizes x chunk sizes x orders) > payload bytes, progress, received, total and exact missing() after every frame`
- failing: `protocol-model.test.ts > scenarios > payload larger than 32768 bytes cannot be assembled: INTEGRITY_FAILED after 64 x 700 chars`

```
MISMATCH seed=2636928640 case=34 (replay: QR_PROTO_SEED=2636928640 QR_PROTO_CASE=34)
maxAgeMs=600000 originalOps=34 minimizedOps=1
op #0: add: real error BAD_CHUNK / model ok received=1/39 progress=0.02564102564102564 complete=false
  0: add[foreign]("GPQ1/3599432d7f86ccc9/31/39/2797cc1e/dketuzgt63lNF2Ii6YqJZei...(737 chars)")
```

## Harness-level negative controls (no source mutation)

`protocol-model.fuzz.test.ts` also injects five API-boundary faults into wrappers around the real `Assembler` (swallow `CHUNK_CONFLICT`, `missing()` drops its first index, expiry boundary +1, refresh the idle deadline on every rejection, never report `SESSION_MISMATCH`). Each must be detected by the same fuzz generator within 5,000 cases, the delta-debugging minimizer must reduce it to <= 10 operations that are 1-minimal (removing any single operation makes it pass), and that minimized sequence must pass against the real, unmutated `Assembler`. These run on every fast-tier execution (5 tests).

Fuzz mismatch report format (from M01 above): `seed`, `case`, replay command `QR_PROTO_SEED=<seed> QR_PROTO_CASE=<case>`, `maxAgeMs`, original and minimized operation counts, the first diverging operation with real vs model result, then the minimized operation list.
