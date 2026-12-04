import { useId, useRef, useState } from 'react';
import {
  OPTION_CATALOGUE, OPTION_GROUPS, OPTION_IDS, PRESETS,
  type AckKey, type ConsentKey, type GroupId, type Issue, type OptionId, type PresetId, type Selection,
} from '@ghostpay/privacy-profiles';
import { Field, Notice } from '../../../components/Common';
import {
  cancelDraft, commitDraft, editOption, isCurrentDraft, isCurrentOwner, proposeCurrent, proposePreset, reviewAlternative, reviewBindingKey,
  type ReviewBinding, type ReviewState,
} from './profileReview';

const PRESET_NAMES: Record<Selection['preset'], string> = {
  standard: 'Standard',
  enhanced: 'Enhanced',
  shielded: 'Shielded — pool track, unqualified',
  maximum: 'Maximum — unqualified',
  'confidential-amount': 'Confidential amount — unqualified',
  custom: 'Custom',
};

const GROUP_NAMES: Record<GroupId, string> = {
  sweep: 'Sweep', pay: 'Payment', invoice: 'Invoice and identity',
  network: 'Network and scanning', btc: 'Bitcoin fixture settings', operator: 'Operator',
};

const OPTION_NAMES: Partial<Record<OptionId, string>> = {
  'sweep.verification': 'Sweep verification',
  'sweep.destination': 'Sweep destination',
  'sweep.dust': 'Dust avoidance',
  'sweep.knownWalletGuard': 'Known-wallet guard',
  'sweep.exit': 'Sweep exit',
  'sweep.poolAsp': 'Pool association set provider',
  'sweep.poolSubmit': 'Pool submitter',
  'sweep.poolAmountPlan': 'Pool amount plan',
  'sweep.exitGas': 'Sweep exit gas',
  'pay.payerMode': 'Payer address mode',
  'pay.source': 'Payment source',
  'invoice.encrypt': 'Invoice encryption',
  'invoice.coarseTime': 'Coarse invoice time',
  'net.rpcProfile': 'RPC transport',
  'net.relayerProfile': 'Relayer transport',
  'net.scanAlign': 'Scan window alignment',
  'btc.ordering': 'Bitcoin transaction ordering',
};

const DISCLOSURES: Record<string, string> = {
  'amount-blur:amount-visible-on-chain': 'Payment amounts remain visible on-chain.',
  'btc:addresses-public': 'Bitcoin transaction addresses remain public.',
  'btc:amount': 'Bitcoin transaction amounts remain public.',
  'btc:timing': 'Bitcoin transaction timing remains public.',
  'common:amount': 'Payment amount remains visible.',
  'common:payer-address': 'Payer address remains visible.',
  'common:timing': 'Payment timing remains visible.',
  'common:token': 'Token identity remains visible.',
  'ct:decryptor-trust': 'Confidential amounts rely on the decryption operator.',
  'ct:edges-token-time-public': 'Token and timing remain public at the boundaries of a confidential transfer.',
  'ct:wrap-unwrap-amounts-public': 'Wrapping and unwrapping amounts remain public.',
  'hops:amounts-linkable': 'Amounts can link the hops.',
  'hops:every-hop-followable': 'An observer can follow every hop.',
  'network:N1': 'The RPC provider may see the client IP address on reads.',
  'network:N2': 'The relayer may see the client IP address on quotes and sweeps.',
  'network:content': 'Network request contents remain visible to the service processing them.',
  'network:rpc-sees-queries': 'The RPC provider can see the queries it processes.',
  'network:scan-window': 'The scan window can reveal which blocks were requested.',
  'network:timing': 'Timing of network requests remains observable.',
  'payer-hiding:native-gas-funding-link': 'Funding transaction gas can link payer addresses.',
  'payer-hiding:payer-address-public': 'The address sending the payment remains public.',
  'payer-hiding:token-funding-link': 'Token funding can link the funding and payment addresses.',
  'pools:amount-timing-match': 'Similar amounts and timing can link pool deposits and exits.',
  'pools:crowd-small': 'A small pool offers fewer deposits to distinguish an exit from.',
  'pools:deposit-public': 'Pool deposits are public.',
  'pools:exit-gas-funding-link': 'Funding pool exit gas can reveal which address paid for it.',
  'pools:payer-address-on-payment': 'The address used for payment can remain visible.',
  'pools:relayer-sees-destination': 'The pool relayer can see the exit destination.',
};

const WARNINGS: Record<string, string> = {
  testnetOnly: 'The settings are evaluated against test-network fixtures only.',
  noAnonymity: 'Multiple observers can still correlate activity.',
  payerStillPublic: 'The payer address remains public.',
  sponsorSees: 'The payer sponsor can see payment requests.',
  sponsorSeesAllParts: 'The payer sponsor can link all parts of a payment.',
  tokenFundingLink: 'Token funding can link the funding and payment addresses.',
  gasFundingLink: 'Gas funding can link the funding and payment addresses.',
  persistent7702Delegate: 'EIP-7702 delegation can persist after the transaction.',
  crowdTiny: 'A small pool can make deposits and exits easier to correlate.',
  depositPublic: 'A pool deposit is visible on-chain.',
  aspChoiceDisclosed: 'The choice of association set provider is disclosed.',
  ragequitRelinks: 'An emergency pool withdrawal can link the deposit and exit.',
  amountTimingMatch: 'Matching amounts or timing can link transactions.',
  thirdPartyUnaudited: 'This option relies on unaudited third-party code.',
  ownContractsUnaudited: 'This option relies on GhostPay’s unaudited contracts.',
  insecureCeremony: 'The development circuit ceremony provides fixture evidence only.',
  mockNoPrivacy: 'The mock value simulates behavior for tests only.',
  hopsWeak: 'An observer can trace every hop on the public chain.',
  singleRelayerSeesAllHops: 'A single relayer can see all hops.',
  hopsBeforePoolNoGain: 'Hops before a pool can remain correlated with the deposit.',
  fanOutLinkable: 'A common source or similar timing can link the split transfers.',
  roundUpCost: 'Rounding up can increase the amount sent.',
  tabMustStayOpen: 'The tab must stay open while a delayed action is pending.',
  timingNotHidden: 'Request timing remains observable.',
  wrapUnwrapPublic: 'Wrapping and unwrapping are public transactions.',
  fheOperatorTrust: 'Confidential amounts depend on the FHE operators.',
  teeTrust: 'Confidential amounts depend on the trusted execution environment.',
  decryptRelayerSees: 'The decryption relayer can see requests it handles.',
  zeroTransferAmbiguity: 'A confidential transfer can succeed with a zero amount.',
  directReadsRevealAddress: 'Direct RPC reads can disclose the queried address.',
  bufferFingerprint: 'A distinctive gas buffer can reveal the client or quote timing.',
  destinationReuse: 'Reusing a destination can link separate transfers.',
  externalDestinationUnverified: 'The external destination needs independent verification.',
  knownWalletGuardOff: 'With the known-wallet guard off, known addresses can be reused.',
  guardBlocksTopup: 'The known-wallet guard may block this top-up.',
  directNoFeeScanner: 'Scanning a direct payment requires looking at token transfers.',
  perInvoiceSignerUnpinned: 'Changing the signing key per invoice breaks signer pinning.',
  tagMaskInterop: 'Masking the view tag can break compatibility with other scanners.',
  schemeIdFingerprint: 'A nonstandard scheme ID can fingerprint client activity.',
  quoteSweepSameRelayer: 'The same relayer sees both the quote and the sweep.',
  networkDirectToParty: 'A service contacted directly may see the client IP address.',
  contentNotHidden: 'The service still sees the content of requests it handles.',
  walletRpcOutsideApp: 'Wallet network requests use the wallet’s own routing.',
  torExitSeesHost: 'A Tor exit can see the destination host.',
  outproxySeesDestination: 'An outproxy can see the destination.',
  nymDestinationGroups: 'Destination groups can help observers correlate traffic.',
  ohttpNonCollusion: 'Oblivious HTTP relies on the relay and gateway operating independently.',
  pirNonCollusion: 'Private information retrieval relies on both servers operating independently.',
  lightClientIntegrityOnly: 'Light-client verification checks integrity. Network disclosure remains possible.',
  payjoinNoSilentPayment: 'The Payjoin flow uses publicly visible Bitcoin transaction outputs.',
  payjoinFallbackBroadcast: 'The Payjoin fallback can broadcast the original transaction.',
  payjoinUtxoProbing: 'The Payjoin counterparty can learn information about proposed inputs.',
  payjoinDirectorySees: 'The Payjoin directory can see requests it handles.',
  nonDeterministicOrdering: 'Shuffled transaction ordering can change between attempts.',
  experimental: 'This option is experimental and unqualified.',
  mootCombination: 'A selected option has limited effect with the other settings.',
};

const ERRORS: Record<string, string> = {
  wrongChain: 'This option requires a supported test network.',
  wrongEnv: 'This option is unavailable in the fixture browser context.',
  wrongAsset: 'This option is unavailable for the fixture asset.',
  notAvailable: 'This option is still research or a placeholder.',
  testModeOnly: 'This option is limited to dedicated mock tests.',
  notSelectable: 'This option is controlled by the operator or build.',
  unknownValue: 'The option value is unknown.',
  invalidSelection: 'The selection is invalid.',
  invalidContext: 'The fixture context is invalid.',
  selfTestFailed: 'The transport requires current self-test evidence. This fixture has none.',
  hopsNoPermit: 'This hop setting requires a permit-enabled token.',
  'requires.sweepRelayer': 'This option requires a sweep relayer.',
  'requires.annMinimal': 'A direct payment requires minimal announcement metadata.',
  'requires.encrypt': 'Invoice padding requires invoice encryption.',
  'requires.multiEndpoint': 'This option requires multiple qualified endpoints.',
  'requires.torForIndexer': 'The indexer requires a Tor-compatible RPC transport.',
  'requires.poolExit': 'This option requires a supported pool exit.',
  'requires.payjoin': 'This option requires a Payjoin mode.',
  'requires.sellerCt': 'The seller must accept confidential tokens.',
  'conflict.ctNoPoolOrHops': 'A confidential asset cannot be combined with a pool exit or hops.',
  'conflict.ctPayerMode': 'Confidential amounts require direct payer mode.',
  'conflict.ctPoolPay': 'Confidential amounts cannot be combined with payment from a pool.',
  'conflict.ctSplit': 'Confidential amounts cannot be split or planned by denomination.',
  'conflict.ctDirectPay': 'Confidential amounts require a confidential-token router.',
  'conflict.poolPayPayerMode': 'Payment from a pool requires direct payer mode.',
  'conflict.poolPayBlur': 'Payment from a pool requires a single withdrawal without rounding or splitting.',
  'conflict.hopsPoolMax2': 'A pool exit permits at most two hops.',
  'conflict.poolReuseDestination': 'A pool exit requires a fresh destination.',
  'conflict.hopsDirectMulti': 'Direct hop submission permits at most one hop.',
  'conflict.directPaySponsored': 'A sponsored payer requires the payment router.',
  'conflict.amountNoiseRound': 'Choose either payment amount noise or rounded amounts.',
  'conflict.ppDepositorMustBeS1': 'Privacy Pools require the deposit to come directly from the stealth address.',
  'conflict.locktimePayjoin': 'This fixture cannot combine the selected locktime with Payjoin.',
};

const ACKNOWLEDGEMENTS: Record<string, string> = {
  hopsWeak: 'An observer can follow every hop on the public chain.',
  poolDisclosure: 'Pool deposits are public. Amounts, timing and the set of deposits can expose links to an exit.',
  shieldedPoolTestnet: 'The GhostPay pool uses test-network fixtures and unqualified contracts and circuits.',
  destinationReuse: 'Reusing a destination can link separate payments.',
  payerStillPublic: 'The payer address remains public and funding can link it to another address.',
  ctTrust: 'Confidential amounts depend on the selected decryption and compute operators.',
  ctUnwrapPublic: 'Unwrapping the confidential token publishes the amount.',
};

function words(value: string): string {
  const readable = value.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('-', ' ').replaceAll('.', ' ').replaceAll(':', ' ');
  return (readable.charAt(0).toUpperCase() + readable.slice(1))
    .replace(/\b(rpc|ohttp|psbt|asp|pir|rbf|socks|btc)\b/gi, (part) => part.toUpperCase());
}

function optionName(id: OptionId): string {
  return OPTION_NAMES[id] ?? words(id);
}

function valueName(value: string): string {
  if (value === 'bip69') return 'BIP69';
  if (value === 'eip7702') return 'EIP-7702';
  return words(value);
}

function errorText(key: string): string {
  const name = key.replace(/^privacy\.err\./, '');
  const prefix = 'requires.cap.';
  if (name.startsWith(prefix)) return `Missing fixture capability for ${words(name.slice(prefix.length))}.`;
  return ERRORS[name] ?? `${words(name)}.`;
}

function issueKey(issue: Issue): string {
  return `${issue.code}/${issue.key}/${issue.options.join('/')}`;
}

function issueOptions(issue: Issue): string {
  return issue.options.length === 0 ? '' : `${issue.options.map(optionName).join(', ')}. `;
}

function consentDisclosure(key: ConsentKey): string {
  if (key.startsWith('party:')) {
    const party = key.slice('party:'.length);
    const names: Record<string, string> = {
      rpc: 'the RPC provider',
      'own-circuits-dev-ceremony': 'GhostPay’s development circuit ceremony',
      'own-unaudited-contracts': 'GhostPay’s unaudited contracts',
    };
    return `This setting relies on ${names[party] ?? words(party)}.`;
  }
  const [option, value] = key.slice('experimental:'.length).split('=');
  return `${optionName(option as OptionId)} set to ${valueName(value ?? '')} is experimental.`;
}

function currentName(current: ReviewState['current']): string {
  if (current === null) return 'fixture defaults (no saved preferences)';
  if (current.preset === 'standard' && Object.keys(current.values).length === 0) return 'legacy settings';
  return PRESET_NAMES[current.preset];
}

type Draft = NonNullable<ReviewState['draft']>;
type Update = (update: (state: ReviewState) => ReviewState) => void;

export function PrivacyProfileEditor({ state, binding, onStateChange }: {
  readonly state: ReviewState;
  readonly binding: ReviewBinding;
  readonly onStateChange: Update;
}) {
  const headingId = useId();
  const previewButton = useRef<HTMLButtonElement>(null);
  const [preset, setPreset] = useState<PresetId>('standard');
  const draft = isCurrentDraft(state, binding) ? state.draft : null;
  const current = isCurrentOwner(state, binding) ? state.current : null;
  const stale = state.status === 'stale' || (state.draft !== null && draft === null);
  return (
    <section className="panel" lang="en" aria-labelledby={headingId}>
      <h3 id={headingId}>Privacy profiles</h3>
      <p>Unqualified offline fixture for the {binding.role} profile. Changes apply only to this role’s fixture preferences. Bitcoin settings apply to Bitcoin actions only.</p>
      <p role="status">
        {binding.locked ? 'The fixture is locked.' : `Current settings are ${currentName(current)}.`}
        {draft !== null && ` ${PRESET_NAMES[draft.requestedPreset]} proposal ready for review.`}
      </p>
      {stale && <Notice kind="error">The review expired or the fixture context changed. Open a new proposal.</Notice>}
      <Field label="Privacy preset">
        {(id) => (
          <select id={id} value={preset} disabled={binding.locked} onChange={(event) => setPreset(event.currentTarget.value as PresetId)}>
            {(Object.keys(PRESETS) as PresetId[]).map((id) => <option key={id} value={id}>{PRESET_NAMES[id]}</option>)}
          </select>
        )}
      </Field>
      <div className="actions">
        <button type="button" className="btn" disabled={binding.locked} ref={previewButton}
          onClick={() => onStateChange((active) => proposePreset(active, preset, binding))}>Preview preset</button>
        {current !== null && (
          <button type="button" className="btn" disabled={binding.locked}
            onClick={() => onStateChange((active) => proposeCurrent(active, binding))}>Edit current preferences</button>
        )}
      </div>
      {draft !== null && (
        <DraftEditor draft={draft} current={current} binding={binding} onStateChange={onStateChange}
          focusPresets={() => previewButton.current?.focus()} />
      )}
    </section>
  );
}

function DraftEditor({ draft, current, binding, onStateChange, focusPresets }: {
  readonly draft: Draft;
  readonly current: ReviewState['current'];
  readonly binding: ReviewBinding;
  readonly onStateChange: Update;
  readonly focusPresets: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const bindingKey = reviewBindingKey(binding);
  const [checks, setChecks] = useState({ draft, bindingKey, acks: [] as AckKey[], consents: [] as ConsentKey[] });
  // Checks belong to the exact displayed draft and context, never to a preset label or stored profile.
  const checksAreCurrent = checks.draft === draft && checks.bindingKey === bindingKey;
  if (!checksAreCurrent) setChecks({ draft, bindingKey, acks: [], consents: [] });
  const acks = checksAreCurrent ? checks.acks : [];
  const consents = checksAreCurrent ? checks.consents : [];
  const hardBlocks = draft.evaluation.blocking.filter((issue) => issue.code !== 'E_ACK_MISSING');
  const canSave = !draft.needsAlternative && hardBlocks.length === 0
    && draft.evaluation.requiredAcks.every((ack) => acks.includes(ack))
    && draft.requiredConsents.every((consent) => consents.includes(consent));
  const legacyStandard = draft.source === 'restore' && draft.requestedPreset === 'standard' && Object.keys(draft.config.values).length === 0;
  const effectiveSummary = draft.needsAlternative
    ? 'Custom alternative available for separate review'
    : legacyStandard ? 'Legacy settings' : PRESET_NAMES[draft.config.preset];
  return (
    <>
      <h4 ref={heading} tabIndex={-1}>Review proposed settings</h4>
      <dl className="details">
        <dt>Requested profile</dt><dd>{PRESET_NAMES[draft.requestedPreset]}</dd>
        <dt>Proposed profile</dt><dd>{effectiveSummary}</dd>
        <dt>Fixture review cost</dt><dd>Free</dd>
        <dt>Optional paid capabilities</dt><dd>Unavailable. Fee policy unconfigured.</dd>
      </dl>
      <Differences draft={draft} current={current} hardBlocks={hardBlocks} />
      {draft.downgrades.length > 0 && (
        <Notice kind="warn" title="Unavailable preset selections">
          <ul>
            {draft.downgrades.map(({ option, wanted, got, key }) => (
              <li key={option}><strong>{optionName(option)}</strong>. Requested {valueName(wanted)}. Alternative {valueName(got)}. {errorText(key)}</li>
            ))}
          </ul>
        </Notice>
      )}
      {hardBlocks.length > 0 && (
        <Notice kind="error" title="Proposal blocked">
          <ul>{hardBlocks.map((issue) => <li key={issueKey(issue)}>{issueOptions(issue)}{errorText(issue.key)}</li>)}</ul>
        </Notice>
      )}
      {draft.needsAlternative ? (
        <button type="button" className="btn" onClick={() => {
          onStateChange((active) => active.draft === draft ? reviewAlternative(active, binding) : active);
          heading.current?.focus();
        }}>Review weaker Custom settings</button>
      ) : (
        <OptionEdits draft={draft} onEdit={(option, value) => {
          onStateChange((active) => active.draft === draft ? editOption(active, option, value, binding) : active);
        }} />
      )}
      <RemainingDisclosures draft={draft} />
      {(draft.evaluation.requiredAcks.length > 0 || draft.requiredConsents.length > 0) && (
        <fieldset>
          <legend>Review disclosures</legend>
          <p>These checkboxes record your review of this fixture proposal. They reset when the proposal or its context changes.</p>
          {draft.evaluation.requiredAcks.map((ack) => (
            <label className="check" key={ack}>
              <input type="checkbox" checked={acks.includes(ack)} onChange={(event) => {
                const checked = event.currentTarget.checked;
                setChecks((previous) => ({ ...previous, acks: updateChecks(previous.acks, ack, checked) }));
              }} />{' '}
              I understand. {ACKNOWLEDGEMENTS[ack.slice('privacy.ack.'.length)]}
            </label>
          ))}
          {draft.requiredConsents.map((consent) => (
            <label className="check" key={consent}>
              <input type="checkbox" checked={consents.includes(consent)} onChange={(event) => {
                const checked = event.currentTarget.checked;
                setChecks((previous) => ({ ...previous, consents: updateChecks(previous.consents, consent, checked) }));
              }} />{' '}
              I reviewed this disclosure. {consentDisclosure(consent)}
            </label>
          ))}
        </fieldset>
      )}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={!canSave} onClick={() => {
          onStateChange((active) => commitDraft(active, binding, { review: draft, acks, consents }));
          focusPresets();
        }}>Save reviewed fixture preferences</button>
        <button type="button" className="btn" onClick={() => {
          onStateChange((active) => active.draft === draft ? cancelDraft(active) : active);
          focusPresets();
        }}>Cancel proposal</button>
      </div>
    </>
  );
}

function updateChecks<Key>(keys: readonly Key[], key: Key, checked: boolean): Key[] {
  return checked ? [...keys, key] : keys.filter((item) => item !== key);
}

function Differences({ draft, current, hardBlocks }: {
  readonly draft: Draft;
  readonly current: ReviewState['current'];
  readonly hardBlocks: readonly Issue[];
}) {
  const downgrades = new Map(draft.downgrades.map((item) => [item.option, item]));
  const changes = new Map(draft.changes.map((change) => [change.option, change]));
  const applied = new Set(draft.applied.map(({ option }) => option));
  const blocked = new Set(hardBlocks.flatMap((issue) => issue.options));
  const rows = OPTION_IDS.flatMap((option) => {
    const change = changes.get(option);
    const downgrade = downgrades.get(option);
    if (change === undefined && downgrade === undefined) return [];
    const defaultValue = OPTION_CATALOGUE[option].defaultValue;
    const before = change?.before ?? current?.values[option] ?? defaultValue;
    const selected = change?.after ?? draft.evaluation.effective[option];
    const requested = downgrade?.wanted ?? selected;
    let proposed = valueName(selected);
    if (blocked.has(option)) proposed = `Unavailable (${proposed})`;
    else if (selected !== defaultValue && !applied.has(option)) proposed = `Inactive (${proposed})`;
    return [{ option, before, requested, proposed }];
  });
  if (rows.length === 0) return <p>No changes from the current settings.</p>;
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Profile setting differences">
      <table>
        <caption>Setting differences in this fixture</caption>
        <thead><tr>
          <th scope="col">Setting</th><th scope="col">Current</th><th scope="col">Requested</th><th scope="col">Proposed effective</th>
        </tr></thead>
        <tbody>{rows.map(({ option, before, requested, proposed }) => (
          <tr key={option}><th scope="row">{optionName(option)}</th>
            <td>{valueName(before)}</td><td>{valueName(requested)}</td><td>{proposed}</td></tr>
        ))}</tbody>
      </table>
    </div>
  );
}

function OptionEdits({ draft, onEdit }: { readonly draft: Draft; readonly onEdit: (option: OptionId, value: string) => void }) {
  return (
    <details>
      <summary>Customize proposed settings</summary>
      {OPTION_GROUPS.map(({ id, options }) => (
        id !== 'operator' && <fieldset key={id}>
          <legend>{GROUP_NAMES[id]}</legend>
          {options.map((option) => {
            const definition = OPTION_CATALOGUE[option];
            if (!definition.userSelectable) return null;
            return (
              <Field key={option} label={optionName(option)}>
                {(inputId) => (
                  <select id={inputId} value={draft.evaluation.effective[option]} onChange={(event) => onEdit(option, event.currentTarget.value)}>
                    {definition.values.map(({ value, maturity }) => {
                      const unavailable = maturity === 'stub' || maturity === 'watch' || maturity === 'test-only';
                      return <option key={value} value={value} disabled={unavailable}>
                        {valueName(value)}{unavailable ? ' (fixture unavailable)' : ''}
                      </option>;
                    })}
                  </select>
                )}
              </Field>
            );
          })}
        </fieldset>
      ))}
    </details>
  );
}

function RemainingDisclosures({ draft }: { readonly draft: Draft }) {
  const warnings = new Set(draft.evaluation.warnings.map((issue) => issue.key.replace(/^privacy\.warn\./, '')));
  // These baseline observations also apply when all values are at their defaults and catalogue rows are empty.
  const visibility = new Set([
    'Public transactions can expose addresses, amounts, tokens and timing.',
    ...(draft.evaluation.effective['net.rpcProfile'] === 'direct' ? ['Direct RPC reads can disclose the client IP address and queries.'] : []),
    ...(draft.evaluation.effective['net.relayerProfile'] === 'direct' ? ['A relayer contacted directly can see the client IP address and the requests it handles.'] : []),
    ...draft.evaluation.doesNotHide.map((key) => DISCLOSURES[key] ?? `${words(key)}.`),
  ]);
  return (
    <>
      <h4>What remains visible</h4>
      <ul>{[...visibility].map((item) => <li key={item}>{item}</li>)}</ul>
      <h4>Warnings</h4>
      <ul>{[...warnings].map((item) => <li key={item}>{WARNINGS[item] ?? `${words(item)}.`}</li>)}</ul>
    </>
  );
}
