# GP-CS-ENGINEERING-01 • dormant review ledger

**NO-GO.** Source baseline `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`. Authority is [GP-CS-001 rev 3](https://github.com/djshellshoxxx/GhostPay/blob/0799da94a6fb0d4af85570ee7b616238bf2e48d3/docs/ai/GP-CS-001-OWNER-DECISIONS-REV3.md) with the ZK-first directive and retirement boundaries at that same #990 head. The future paths document is a roadmap. Conflicting priorities in proposed ADR-0030 and #866 are superseded. Their owners retain editorial control.

| Rev 3 | Baseline and evidence | Remaining work and dependency | Owner / gate |
| --- | --- | --- | --- |
| D1 | #875 RAILGUN exit adapter, #896 ZK01–20 and QA2 merged. Neither proves confidential internal settlement. | Verify curve, deployment, artifact, ceremony and audit scope. | A / blocked |
| D2 | Testnet guard and unverified manifests. No approved asset. | Isolate local fixtures. Ethereum first, Sepolia conditional. | B / owner pins |
| D3 | Legacy sidecars removable. #963 proposes signed envelope. | Check verified facts against explicit consent. Require envelope owner integration. | B / open |
| D4 | External pool planner and providers for exits. | Keep screening, provider disclosure and independent verification. | A/B / blocked for live use |
| D5 | Existing exit bps and ordinary fees are distinct. | Check ppm, liability and exact conservation. Basis, rounding, dust and enforcement unselected. | C / open |
| D6 | Encrypted note vault and seed recovery. | Reimport, interruption and reconciliation evidence. Independent journal and Tor remain gates. | D / open |
| D7 | Locked dependencies, no new SDK selected. | Record exact licences and gaps. | A / owner review |
| D8 | Historical QA2 in docs/agent-results/zk-p14. #945 is a separate draft. | Real proofs, browser, regression, independent review and CI. | E/F / NO-GO |
