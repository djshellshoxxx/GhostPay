# @ghostpay/selective-disclosure (P12, experimental, dormant)

Typed selective-disclosure statements and a local verifier. **Dormant: not mounted by `apps/web` or any workspace, not
deployed, not audited, no fees. Experimental and testnet-only: no real funds, no mainnet.** It is not a working
end-to-end selective-disclosure feature, and nothing here makes a payment anonymous or unlinkable. Normative design, statement catalog, threat model and blocked capabilities:
[docs/DESIGN.md](docs/DESIGN.md).

| Statement | Method | Zero knowledge? |
|---|---|---|
| `ghostpay.sd.stealth-receipt` v1 | Chaum-Pedersen DLEQ (Fiat-Shamir) + EIP-191 control signature | Only the DLEQ part (hides the viewing key) |
| `ghostpay.sd.invoice-fields` v1 | Salted SHA-256 commitments + issuer/holder signatures | No |
| `ghostpay.sd.key-possession` v1 | EIP-191 signature | No |

A `valid` result establishes only the listed `established` claims; `notEstablished` lists what it never proves.
Chain facts are checked only through a verifier-supplied read-only evidence port; missing evidence is
`indeterminate`, never `valid`. No I/O, timers (except the evidence timeout), storage or logging inside the package.

**Issuer API rules (pre-mount hardening, DESIGN.md section 7).** Secrets are `SecretBox` only (raw `Uint8Array` is
`BAD_SECRET`; boxes are not consumed). `createStealthReceipt` is async, needs `acknowledgeSpendKeyExposureRisk: true`
and a `ReceiptIssuanceRegistry`, and marks issuance (per stealth address, all chains) before returning. Any export
of a per-payment stealth key must first call `reserveStealthKeyExport` with a durable, atomic registry; receipt and
export exclude each other in either order. There is no public `rng`/`aux` injection.

```bash
npm test -w @ghostpay/selective-disclosure
npm run typecheck -w @ghostpay/selective-disclosure
npm run lint -w @ghostpay/selective-disclosure
node packages/selective-disclosure/bench/bench.mjs   # after npm run build -w @ghostpay/selective-disclosure
```
