import { useId, useState, type ReactNode } from 'react';
import { Notice } from '../../../components/Common';

export type ShieldedMethod = 'SP-EXIT' | 'SP-PAY' | 'SP-RQ';

export interface ShieldedPoolDisclosureProps {
  readonly method: ShieldedMethod;
  readonly crowdDeposits: number;
  readonly minCrowd?: number;
  readonly onAcknowledge?: (method: ShieldedMethod) => void;
}

const TEST_POOL_LINE = 'Test pool: the set of possible sources is only other testnet users.';

const LIMITS: ReadonlyArray<{ readonly id: string; readonly text: string }> = [
  { id: 'N1', text: 'Crowd: the set of possible sources is only the deposits in this GhostPay test pool for this token. On a testnet with few users that is effectively no privacy.' },
  { id: 'N2', text: 'Your deposit into the pool is public: the pool address, value and your depositing address are visible on-chain.' },
  { id: 'N3', text: 'Amount and timing: withdrawing about the value you deposited soon after can be matched by anyone watching.' },
  { id: 'N4', text: 'Fingerprint: a router payment followed by a pool deposit from the same address marks a GhostPay seller exit. Pool, registry and relayer addresses are public labels.' },
  { id: 'N5', text: 'Relayer and network: the relayer sees the recipient, value, fee, proof and your network address; your RPC provider sees which addresses you query.' },
  { id: 'N6', text: 'Association set: a publisher can exclude anyone, lag behind, or be wrong. Choosing a publisher is disclosed on-chain.' },
  { id: 'N7', text: 'Ragequit and reuse: ragequit is public and names your depositing address. Ragequitting change left by an earlier withdrawal also links that withdrawal, its recipient and value, to your deposit. Withdrawing to an address linked to you, or combining several destinations, re-links them.' },
  { id: 'N8', text: 'Soundness: this test pool uses an insecure development setup. A circuit bug or leaked setup secret allows forged proofs and draining the pool.' },
  { id: 'N9', text: 'Testnet only: mainnet use is refused by the contracts and the client.' },
];

/**
 * Dormant UI disclosure component for future P14 shielded pool flows.
 * Not imported by App/AppLean or active routes; imports zero prover/SDK libraries.
 */
export function ShieldedPoolDisclosure({
  method,
  crowdDeposits,
  minCrowd = 50,
  onAcknowledge,
}: ShieldedPoolDisclosureProps): ReactNode {
  const headingId = useId();
  const limitCheckId = useId();
  const crowdCheckId = useId();
  const [prevScope, setPrevScope] = useState({ method, crowdDeposits, minCrowd });
  const [ackLimits, setAckLimits] = useState(false);
  const [ackSmallCrowd, setAckSmallCrowd] = useState(false);
  if (
    prevScope.method !== method ||
    !Object.is(prevScope.crowdDeposits, crowdDeposits) ||
    !Object.is(prevScope.minCrowd, minCrowd)
  ) {
    setPrevScope({ method, crowdDeposits, minCrowd });
    setAckLimits(false);
    setAckSmallCrowd(false);
  }
  const validCrowd = Number.isFinite(crowdDeposits) && crowdDeposits >= 0;
  const validMin = Number.isFinite(minCrowd) && minCrowd > 0;
  const crowdTooSmall = !validCrowd || !validMin || crowdDeposits < minCrowd;
  const ready = ackLimits && (!crowdTooSmall || ackSmallCrowd);

  return (
    <section aria-labelledby={headingId} className="shielded-disclosure">
      <h2 id={headingId}>Shielded Pool Limits Disclosure ({method})</h2>

      <Notice kind="warn" title="Dormant Testnet Module — Insecure Dev Setup">
        <p>
          P14 shielded transfers are disabled in this application build. Test artifacts use the INSECURE-LOCAL development ceremony (N8); contracts are not deployed for production use.
        </p>
      </Notice>

      <p>{TEST_POOL_LINE}</p>

      <Notice kind="info" title="Tor and CSP Artifact Boundary">
        <p>
          Proof artifacts load only from this site, without redirects or cookies, and are checked against pinned SHA-256 hashes before use. Proving in the browser needs a content security policy that allows WebAssembly compilation, which this app&apos;s current policy does not, so this mode stays off until that is approved. It has not been tested in Tor Browser. Hosting, RPC providers, and relayers still observe timing and network metadata.
        </p>
      </Notice>

      {crowdTooSmall && (
        <div role="alert" className="crowd-warning">
          {validCrowd && validMin ? (
            <>
              <strong>Small deposit crowd ({String(crowdDeposits)} &lt; {String(minCrowd)}):</strong>{' '}
              explicit confirmation is required before continuing.
            </>
          ) : (
            <>
              <strong>Crowd size unavailable or invalid ({String(crowdDeposits)} / min {String(minCrowd)}):</strong>{' '}
              explicit confirmation is required before continuing.
            </>
          )}
        </div>
      )}

      <ul aria-label="Protocol privacy limits N1 through N9">
        {LIMITS.map((entry) => (
          <li key={entry.id}>
            <strong>{entry.id}:</strong> {entry.text}
          </li>
        ))}
      </ul>

      <div className="field">
        <label htmlFor={limitCheckId}>
          <input
            id={limitCheckId}
            type="checkbox"
            checked={ackLimits}
            onChange={(e) => setAckLimits(e.currentTarget.checked)}
          />{' '}
          I understand limits N1–N9, including the insecure development setup and testnet-only restriction.
        </label>
      </div>

      {crowdTooSmall && (
        <div className="field">
          <label htmlFor={crowdCheckId}>
            <input
              id={crowdCheckId}
              type="checkbox"
              checked={ackSmallCrowd}
              onChange={(e) => setAckSmallCrowd(e.currentTarget.checked)}
            />{' '}
            {validCrowd && validMin
              ? `I confirm proceeding with a deposit crowd of ${String(crowdDeposits)} sources (below ${String(minCrowd)}).`
              : `I confirm proceeding despite an unverified deposit crowd (${String(crowdDeposits)} sources).`}
          </label>
        </div>
      )}

      <button
        type="button"
        disabled={!ready}
        onClick={() => onAcknowledge?.(method)}
      >
        Acknowledge Limits ({method})
      </button>
    </section>
  );
}
