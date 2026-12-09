# Lane D negative controls (mutation verification of the security-qual tests)

Source: `1366f40c` (`packages/qr-exchange/src` unchanged at the lane HEAD). Each mutation was applied on its own to a
throwaway copy, `packages/_mut-D`, made with `tar` and excluding `node_modules`, `dist` and `coverage`. The copy's
package name was renamed to avoid a workspace-name clash. Only the two Lane D test files ran, at the fast tier. The
copy was deleted after every run. Production files were never edited.

Command (repo root):

```
python3 docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/mutate-d.py            # all 23
python3 docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/mutate-d.py M03 M11    # selected
# per mutation it runs, inside packages/_mut-D:
../../node_modules/.bin/vitest run src/security-qual.isolation.test.ts src/security-qual.malformed.fuzz.test.ts --coverage=false
```

The raw per-mutation output is in `negative-controls.results.jsonl`: id, description, verdict, vitest summary,
failing tests and the first error lines.

**Result: 23 of 23 mutations killed, 0 survived.**

Two earlier drafts of the controls survived, and both were fixed in the test or in the mutation:

- The first M09 (`\p{Nd}` without the `u` flag) was an equivalent mutant: the regex matched a literal `p{Nd}`. It was
  replaced by the `u`-flag form below.
- M20 (skipping the equal-length rule) originally survived. A targeted test was added:
  `documented canonical chunking`, where a genuine payload split 60/80/60 must fail with INTEGRITY_FAILED.

| id | mutation | verdict | vitest | failing test(s) | first error |
|---|---|---|---|---|---|
| M01 | regex `$` -> multiline (allows text after a newline) | KILLED | 3 failed, 31 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1); rejects leading LF with BAD_CHUNK and leaves the Assembler unchanged; rejects trailing LF with BAD_CHUNK and leaves the Assembler unchanged | AssertionError: expected [ …(10) ] to deeply equal [] |
| M02 | drop end anchor `$` | KILLED | 3 failed, 31 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1); rejects trailing LF with BAD_CHUNK and leaves the Assembler unchanged; rejects extra field with BAD_CHUNK and leaves the Assembler unchanged | AssertionError: expected [ { case: 2, …(4) }, …(9) ] to deeply equal [] |
| M03 | drop CRC check | KILLED | 1 failed, 33 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1) | AssertionError: expected [ { case: +0, …(4) }, …(9) ] to deeply equal [] |
| M04 | index range off-by-one (index > total) | KILLED | 2 failed, 32 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1); rejects index equal to total with BAD_CHUNK and leaves the Assembler unchanged | AssertionError: expected [ { case: 291, …(4) }, …(5) ] to deeply equal [] |
| M05 | accept uppercase session hex | KILLED | 2 failed, 32 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1); rejects uppercase session with BAD_CHUNK and leaves the Assembler unchanged | AssertionError: expected [ { case: 383, …(4) }, …(9) ] to deeply equal [] |
| M06 | drop total <= 64 cap | KILLED | 2 failed, 32 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1); rejects total 65 with BAD_CHUNK and leaves the Assembler unchanged | AssertionError: expected [ …(10) ] to deeply equal [] |
| M07 | drop data <= 700 cap | KILLED | 1 failed, 33 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1) | AssertionError: expected [ { case: 38, …(4) }, …(9) ] to deeply equal [] |
| M08 | error message leaks scanned text | KILLED | 21 failed, 13 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1); rejects trailing LF with CRC over data+LF with BAD_CHUNK and leaves the Assemble; rejects trailing CRLF with CRC over data+CRLF with BAD_CHUNK and leaves the Asse | AssertionError: expected [ { case: 1, …(4) }, …(9) ] to deeply equal [] |
| M09 | Unicode decimal digits (\p{Nd}, u flag) accepted as index | KILLED | 1 failed, 33 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1) | AssertionError: expected [ { case: 133, …(4) }, …(5) ] to deeply equal [] |
| M10 | skip session compare | KILLED | 2 failed, 32 passed (34) | never mixes transfers over 500 deterministic cases (seed 0x1501a7e); holds every invariant over 3000 deterministic cases (seed 0x5ec0d1) | AssertionError: expected [ 'SESSION_MISMATCH' ] to include 'CHUNK_CONFLICT' |
| M11 | return internal payload instead of slice() copy | KILLED | 1 failed, 33 passed (34) | never mixes transfers over 500 deterministic cases (seed 0x1501a7e) | AssertionError: expected false to be true // Object.is equality |
| M12 | skip final SHA-256 prefix integrity compare | KILLED | 2 failed, 32 passed (34) | never mixes transfers over 500 deterministic cases (seed 0x1501a7e); attacker bytes under the victim session id fail the 64-bit SHA-256 prefix check  | AssertionError: expected [ 'INTEGRITY_FAILED' ] to include 'CHUNK_CONFLICT' |
| M13 | skip CHUNK_CONFLICT (first body silently kept) | KILLED | 1 failed, 33 passed (34) | never mixes transfers over 500 deterministic cases (seed 0x1501a7e) | AssertionError: expected false to be true // Object.is equality |
| M14 | overwrite held part with conflicting body | KILLED | 1 failed, 33 passed (34) | never mixes transfers over 500 deterministic cases (seed 0x1501a7e) | AssertionError: expected false to be true // Object.is equality |
| M15 | reset() keeps completed payload | KILLED | 2 failed, 32 passed (34) | never mixes transfers over 500 deterministic cases (seed 0x1501a7e); holds every invariant over 3000 deterministic cases (seed 0x5ec0d1) | AssertionError: expected { progress: +0, received: +0, …(3) } to match object { complete:  |
| M16 | no idle expiry | KILLED | 2 failed, 32 passed (34) | an idle transfer past maxAgeMs is discarded and its old parts cannot complete it; rejected foreign frames do not refresh the idle deadline | AssertionError: expected undefined to be 'SESSION_EXPIRED' // Object.is equality |
| M17 | expiry boundary >= | KILLED | 1 failed, 33 passed (34) | exactly maxAgeMs idle is still accepted (strict greater-than) | QrExchangeError: qr-exchange: multipart transfer expired; scan all parts again |
| M18 | rejected (foreign) frames refresh idle deadline | KILLED | 1 failed, 33 passed (34) | rejected foreign frames do not refresh the idle deadline | AssertionError: expected function to throw an error, but it didn't |
| M19 | skip total compare | KILLED | 1 failed, 33 passed (34) | a forged first frame with the victim session but another total blocks the genuin | AssertionError: expected error to match asymmetric matcher |
| M20 | skip equal-length chunk rule | KILLED | 1 failed, 33 passed (34) | a genuine payload split into unequal non-last chunks is refused (INTEGRITY_FAILE | AssertionError: expected undefined to be 'INTEGRITY_FAILED' // Object.is equality |
| M21 | parseChunk beacons via fetch (errors swallowed) | KILLED | 1 failed, 33 passed (34) | parses, assembles, generates and decodes (jsQR and image path) with every egress | AssertionError: expected [ 'fetch', 'fetch', 'fetch', …(3) ] to deeply equal [] |
| M22 | jsQR decode opens a WebSocket (errors swallowed) | KILLED | 1 failed, 33 passed (34) | parses, assembles, generates and decodes (jsQR and image path) with every egress | AssertionError: expected [ 'WebSocket', 'WebSocket' ] to deeply equal [] |
| M23 | parseChunk coerces objects with String() | KILLED | 1 failed, 33 passed (34) | holds every invariant over 3000 deterministic cases (seed 0x5ec0d1) | Error: proxy trap touched |

Notes:

- M21 and M22 are caught only by the poisoned-global test (`no network activity at runtime`). Because the mutants
  swallow their own exceptions, only call recording can detect them. While the M21 mutant ran, the unpoisoned
  fuzz test also attempted a real `fetch` to `example.invalid` from the mutation copy and logged
  `TypeError: fetch failed`. That happened in the mutant only.
- M23 is caught by the hostile `Proxy` input, whose traps throw if the parser touches them, and by the
  `toString`/`valueOf`/`Symbol.toPrimitive` spies.
- Compatibility with PR #890: the Lane D tests were also run with #890's `assembler.ts`, `multipart.ts`,
  `base64url.ts`, `seller.ts`, `camera.ts` and `readers.ts` (`git show pr/890:...`, head `7b9ed534`) on a
  mutation copy. Result: 34/34 passed. The tests assert error
  codes, never message strings. After completion they accept either main's cached result or #890's
  `CHUNK_CONFLICT` for a conflicting same-session body.
