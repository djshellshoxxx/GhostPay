// The attribution and licence notice staged next to the circuit files.
import { ARTIFACT_NAMES } from './manifest-pins.mjs';
import { PINS } from './sepolia-pins.mjs';

export function artifactNotices(digests) {
  const { repo, commit } = PINS.upstream;
  return `Privacy Pools V1 circuit files (testnet only, experimental and unaudited)

DO NOT PUBLISH. These files are for an opt-in local build. Do not commit them, host them, upload them as a CI
artifact or add them to a release. Publishing needs an owner licence decision
(docs/qualification/privacy-pools-v1/LICENCES.md).

Origin: https://github.com/${repo} at commit ${commit}.
The upstream repository is licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0), copyright its contributors.

Third-party origin of the compiled files:
- The circuits include circomlib 2.0.5 sources (GPL-3.0), and these .wasm, .zkey and .vkey files are compiled or
  derived from them. Upstream states no separate licence for the compiled files, so their status is unverified.
- The files were produced with, and are consumed by, snarkjs (GPL-3.0). The proving code in the browser build
  is a separate GPL-3.0 obligation: https://www.gnu.org/licenses/gpl-3.0.txt, sources at
  https://github.com/iden3/snarkjs and https://github.com/iden3/circomlib.

SHA-256:
${ARTIFACT_NAMES.map((name) => `${digests[name]}  ${name}`).join('\n')}
`;
}
