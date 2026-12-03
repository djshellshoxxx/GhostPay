# Threat model (encrypted-offline-invoices, P04)

Scope: the `@ghostpay/encrypted-offline-invoices` facade only. It is dormant, default off and not imported by any
app. Evidence is fixture-only. Nothing here is audited, and no independent review has happened. It does not make
an invoice or a payment anonymous. Testnets only.

## Assets

| Asset                                                                                    | Where it lives                                                                     |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Invoice-authentication signing key                                                       | Provider-owned copy of the 32 bytes. Zero-filled on dispose (best effort).         |
| Passphrase                                                                               | Provider-owned string behind a handle.                                             |
| Bearer link or file (the envelope)                                                       | Provider-owned fragment behind an artifact handle. Reaches only a registered sink. |
| Private text (`memo`)                                                                    | Provider-owned behind a private-fields handle. Released by `revealPrivateFields`.  |
| Payment terms (chain, asset, amount, recipient meta-address, expiry, fee term, currency) | Signed. Visible to whoever can open the link.                                      |
| Integrity of the payment intent                                                          | Signature plus authenticated encryption.                                           |
| Availability of the tab                                                                  | Bounded input sizes, one KDF at a time, 30 s budget.                               |

## Trust boundaries

Untrusted input:

- Links, QR text and `.gpr.json` files (`importArtifact`, `importArtifactFile`).
- Drafts (`prepare`). They are read through own data descriptors only. Getters, symbols and exotic prototypes
  are refused.
- The consumer-supplied `OperationContext`, `OpenOptions` and `CurrentPaymentChecks`. They are shape-checked.

Trusted configuration (the composition root):

- `linkBaseUrl`, the closed sink set (snapshotted at creation), the injected clock and `currentSessionEpoch`, and
  the optional `unsafeTestRng` (fixtures only) and `scryptN`.
- Bad configuration throws `TypeError` at creation.

Trusted code the facade relies on: `@ghostpay/invoice-schema` for all parsing, signing, encryption and
decryption, and `@noble/hashes` for sha256.

## Adversaries

| Adversary                                          | Can do                                                         | Treatment                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Link holder                                        | Read every field a link carries.                               | Disclosed with codes. Not preventable: the link is a bearer artifact.                                                                                                                                                                                                                                            |
| Network, host or referrer observer                 | See requests, paths, queries, `Referer`.                       | Envelope is only ever a fragment. Links with the marker in path or query are refused. The facade makes no requests. The consumer must still clear the fragment and set `Referrer-Policy`.                                                                                                                        |
| Wallet or RPC                                      | See payment fields when execution starts.                      | Disclosed (`wallet-and-rpc-see-payment`). Outside this package.                                                                                                                                                                                                                                                  |
| Malicious link author                              | Craft a link with bad terms, a swapped asset or a stale quote. | Strict parse, signature check, exact-digest review, `assessPaymentEligibility`. A valid signature does not make the seller trustworthy.                                                                                                                                                                          |
| Tampering party                                    | Edit a link or file in transit.                                | Signature and authenticated encryption detect edits to a signed invoice (`ARTIFACT_TAMPERED`, `WRONG_PASSPHRASE` or `INVALID_SIGNATURE`; nothing is installed). They do not detect a replacement invoice re-signed with the attacker's own key: only `requirePinnedSigner` with a known seller key catches that. |
| Resource-exhaustion attacker                       | Send huge text, files, drafts or KDF parameters.               | Size checks before decoding. Only allow-listed scrypt parameters. One KDF per provider. Handle and preview caps. 30 s budget.                                                                                                                                                                                    |
| Script on the same origin or a compromised browser | Read memory, handles, clipboard, DOM.                          | Out of scope. The facade cannot defend against code running in its own origin.                                                                                                                                                                                                                                   |

## Privacy and trust matrix (SPEC §7)

| Observer or failure | Exposure                             | Implemented treatment                                                                                                                                                                                                                           | Residual risk                                                                                                                                                                      |
| ------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bearer-link holder  | All decryptable invoice contents     | Disclosure codes `link-holder:all-fields` and `link-carries-key` on every summary, preview and opened result. `separate-secret` mode (A256GCM-PW) keeps the key out of the link. Retained private text is refused in `none` mode.               | A holder of a `bearer-key` link reads everything. In `separate-secret`, a holder of link and passphrase reads everything. A weak passphrase can be guessed offline against scrypt. |
| Host or referrer    | Path, query and navigation metadata  | Envelope is appended only as a fragment (`buildFragmentUrl`). Import and export refuse the marker in path or query (`SENSITIVE_URL_PART`). Generic file name `ghostpay-request.gpr.json`. The source has no network access (checked by a test). | The facade does not read, clear or control `location`, history or `Referer`. The consumer must clear the fragment and send `no-referrer`. Fragments can stay in history.           |
| Wallet or RPC       | Payment fields once execution begins | Code `wallet-and-rpc-see-payment` is always listed.                                                                                                                                                                                             | Fully exposed once the consumer pays. Not mitigated here.                                                                                                                          |
| Invoice signer      | Key control, not real-world identity | Code `signer-is-key-not-identity`. `signerPinned` reports a key match only. `requirePinnedSigner` gives `UNTRUSTED_SIGNER` for other keys.                                                                                                      | A pinned key is only as good as the channel the pin came from.                                                                                                                     |
| Browser, clipboard  | Displayed or copied content          | Bytes reach only a registered sink after preview, grant and digest checks. Private text is released only by `revealPrivateFields`. Lock disposes all handles. Code `browser-memory-not-zeroized`.                                               | What a sink does with the bytes (clipboard history, print, rendering) is the consumer's. JS strings are not erasable.                                                              |
| Tampered envelope   | Substitution or cost amplification   | Strict parsing by invoice-schema, authenticated decryption, signature verification, exact digests. Allow-listed KDF parameters, one KDF at a time, byte bounds before decode. Failures install nothing and echo nothing.                        | scrypt cannot be interrupted, so a hostile `separate-secret` link costs one KDF run before the late result is discarded.                                                           |

## Limitations

1. **Bearer links.** Anyone who gets a link can open it and can forward it. Expiry does not erase copies that
   recipients already hold.
2. **Key in link.** In `bearer-key` mode the AES key travels with the ciphertext. Encryption only protects against
   parties that never see the link.
3. **Clear header in passphrase mode.** Chain id, signer key and KDF parameters are readable without the
   passphrase. They are unauthenticated until the passphrase is used.
4. **Signer is not identity.** A valid signature shows that a key signed these bytes. Anyone can sign an invoice
   that names their own address.
5. **Settlement is public on chain.** Amount, token and timing are visible. This package does not change that.
6. **Wallet and RPC disclosure.** The wallet and its RPC endpoint see the payment fields.
7. **No zeroization guarantee.** Fragments, passphrases and decrypted notes are JavaScript strings. Key bytes are
   zero-filled on dispose, which is best effort.
8. **Clock trust.** Expiry checks use the injected clock. A wrong but plausible clock changes the answers. A reading
   that is not a safe integer between 2000-01-01 and 9999-12-31 fails closed. The signed expiry itself is never
   moved or rounded.
9. **No anti-replay at this layer.** An invoice can be paid more than once, or by different payers. Receipts and
   replay handling belong to the payment layer.
10. **Clipboard, history and print.** The facade hands bytes to a sink and stops. Clipboard managers, browser
    history, print and share sheets are the consumer's.
11. **Fragment clearing, referrer and link previews.** Not done here. The consumer owns `clearFragment`,
    `Referrer-Policy: no-referrer` and any link-preview handling.
12. **Open previews are capped.** At most 256 unexpired previews exist per provider. Expired ones are purged
    when a new preview is requested. A caller that opens 256 previews inside one 120 s window gets
    `HANDLE_LIMIT` until one expires, is authorized or is revoked. Previews whose operation was cancelled are purged
    too. This costs availability only.
13. **Passphrase strength.** The policy is a minimum length. Anyone holding a passphrase link can test guesses
    offline; scrypt slows guessing but does not stop it. Code `link-holder:offline-passphrase-guessing`.
    Encrypted links are not padded: their length reveals the approximate content size
    (`link-holder:content-size`).
14. **Public fields stay exact.** Expiry, quote timestamp and amounts are signed exactly. They are not coarsened.
15. **Offline checks only.** No chain, manifest or price check happens here. `assessPaymentEligibility` only
    compares what the consumer says it checked, accepts only live objects a provider `open` returned (a same-realm
    misuse guard, not isolation) and refuses fiat-quote, `v: 2` buffer and `payer_pays` terms it cannot evaluate.
16. **Not independently reviewed.** Only AI-assisted reviews have been done (listed in `HANDOFF.md`). They are not
    a professional audit. No independent human review of the secret flow or this threat model has been done.
17. **Invoices of one seller are linkable.** The signer key is in clear in every mode, passphrase links included,
    and the recipient meta-address is in clear in `none` and `bearer-key` links. Both are stable across invoices,
    so anyone holding several links can tell they come from the same seller key and pay the same recipient.
18. **Sinks must honour their signal.** `lock()`, a session change the provider observes, revocation, or
    cancelling the exporting, previewing or authorizing operation (only for a signal that supports
    `addEventListener`; DEVIATIONS 40) aborts the signal passed to `deliver`, and `export` then reports the failure. Passing the deadline does not abort it, and an epoch change
    no provider call samples cannot. A sink that ignores the signal, or finishes before it is aborted, may have
    written even when `export` reports a failure; the provider cannot undo a write that already happened.
19. **Epochs must not repeat.** An epoch change that no provider call observes and that later returns to an
    earlier value cannot be detected (DEVIATIONS 9).
