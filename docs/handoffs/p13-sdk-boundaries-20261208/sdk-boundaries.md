# P13 SDK boundary qualification

**Verdict: BLOCKED. Settlement remains disabled.**

Source commit: `44ecb5b4c46809a4306d6775e4efe9ee595d3271`; Node v24.22.3.

| Boundary | Result | Evidence |
| --- | --- | --- |
| Strict raw-proof containment | passed | 8/8 malformed raw inputs refused; canonical proof verified/decrypted |
| Actual SDK raw parser | blocked | 6/8 noncanonical inputs accepted |
| Actual SDK local signature verification | passed | 3/3 positive controls; 14/14 negatives |
| GhostPay adapter, injected SDK outputs | blocked | 182/188 malformed outputs accepted |

6 recorded mutations reserialized to the original canonical TFHE object while producing a different SDK handle. 2 required mutation controls (one-zero-byte suffix and concatenated proof), plus the original proof, verified and decrypted. These are local encoding/identity observations, not proof forgery or live settlement acceptance.

The final attested inputProof is a different format with signed variable-length extraData. The local signature boundary result is passed; its controls include changed extraData with the old signature and correctly signed extraData. The 182 accepted synthetic malformed responses measure output-shape checks at the tested adapter; higher-level composition is not represented as bypassed.

The receipt binds the lockfile, installed packages, actual SDK source/WASM, qualification files, and freshly built adapter files. Its SHA-256 digest detects corruption; it is not an authenticated audit attestation.

No native browser, Tor, live relayer/coprocessor/KMS, network CRS, transaction or settlement was exercised. No production source, dependency pin, manifest or activation flag was changed.
