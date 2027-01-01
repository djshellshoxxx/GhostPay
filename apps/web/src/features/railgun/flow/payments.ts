import { PRE_SUBMISSION_STATES, SettlementError, canonicalRecipientAddress, createIntent, eligibilityRequirement, formatAmount, isTerminal, type JournalRecord, type PreparedOperation, type SettlementIntent } from '@ghostpay/settlement-provider';
import {
  RAILGUN_PROVIDER_ID, RAILGUN_REQUEST_DISCLOSURE, RailgunRequestError, RailgunSettlementError, SEPOLIA_CANDIDATE, authorizationSummary, createChainReader, decodeRailgunRequest, eligibilityView, encodeRailgunRequest, feeDisclosureView, isRailgunError,   matchRequestToInvoice, railgunRequestDigest, railgunRequestErrorView, settlementErrorView, verifyDeployment, type InvoiceFacts, type RailgunRequestErrorView, type RailgunSettlementProvider, type ReconcileResult, type ReconcileStatus, type SettlementErrorView,
} from '@ghostpay/settlement-railgun';
import { isAddress, type Hex } from 'viem';
import { UserFacingError } from '../../../lib/errors';
import type { WalletSession } from '../../../lib/wallet';
import { LOCAL_CHAIN } from '../config/local-config';
import type { ActionResult, AssetView, ComposeOperation, InputProblem, InvoiceInput, MadeRequest, OpenedInvoice, Phase, RailgunController, ReviewSnapshot, ViewSnapshot } from '../contract';
import { Refused, ShownError, badInput, hasCode, refuse, type Core, type Draft, type Open, type OpenedRequest, type Run } from './core';
import { decodeInvoiceLink, encodeInvoiceLink, encodeSubmission, type InvoiceAttempt, type SubmissionRecord } from './records';
import type { Setup } from './setup';
import { approvalState, attemptKeyOf, recordedHash, sendStep, sendableOf, type StepOutcome } from './submit';
import { reviewForThisApp } from './this-app';
import { IDLE_SEPOLIA, abandonOf, amountText, assetOf, blocksOf, checkCompose, deepFreeze, isValid, recordOf } from './view';

const NOT_ALLOWED = { ok: false, why: 'not-allowed' } as const;
const STALE = { ok: false, why: 'stale' } as const;
/** Longest life of a quote, in seconds. The provider makes it shorter. */
const QUOTE_SECONDS = 600;
/** The provider refuses an older eligibility result too. */
const ELIGIBILITY_SECONDS = 300;
const CHECK_MS = 15_000;
const WATCHED_MS = 60_000;
/** GhostPay does not know a RAILGUN payment, so the payer has to know that. */
const INVOICE_NOTE = Object.freeze({ id: 'invoice-not-updated', text: 'I understand that the invoice status in GhostPay does not change by this payment, and that the Pay screen does not know it.' });

/** The deposit goes out only after its approval, so nothing of it left the app (V3-FLOW-11). */
const APPROVAL_REVERTED: SettlementErrorView = Object.freeze({
  code: 'CAPABILITY_BLOCKED', reason: null, detail: null, title: 'Token approval failed', summary: 'The token approval failed on the chain, so no deposit was sent. Only the network fee of the approval was spent.',
  nextAction: 'Check the status, then stop waiting for this deposit. After that you can start a new one.', tone: 'warning', retryable: false,
});
/** The wallet lets the user change the amount of an approval (W6-APPROVAL-1). */
const APPROVAL_TOO_LOW: SettlementErrorView = Object.freeze({
  code: 'CAPABILITY_BLOCKED', reason: null, detail: null, title: 'Token approval too low', summary: 'The token approval on the chain is for less than this deposit needs, so no deposit was sent. Only the network fee of the approval was spent.',
  nextAction: 'Check the status, then stop waiting for this deposit. After that you can start a new one. Leave the approved amount in the wallet as it is.', tone: 'warning', retryable: true,
});
/** Only what the app sees on the chain: after a refusal in the wallet, a retry can end here too (W6-RECENT-2). */
const APPROVAL_UNKNOWN: SettlementErrorView = Object.freeze({
  code: 'CAPABILITY_BLOCKED', reason: null, detail: null, title: 'Token approval not confirmed yet', summary: 'The app does not see a token approval on the chain that covers this deposit, so it did not ask the wallet for the deposit.',
  nextAction: 'Wait until your wallet shows the approval as done, then ask the wallet again. If that does not happen, check the status and stop waiting for this deposit.', tone: 'warning', retryable: true,
});
const APPROVAL_ERRORS = Object.freeze({ reverted: APPROVAL_REVERTED, 'too-low': APPROVAL_TOO_LOW, unknown: APPROVAL_UNKNOWN });

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const fault = (code: ConstructorParameters<typeof SettlementError>[0], message: string): never => { throw new SettlementError(code, message); };
const isBefore = (r: Pick<JournalRecord, 'state'>): boolean => PRE_SUBMISSION_STATES.includes(r.state);

/** What the record alone says about a payment, before the chain is asked. */
function statusOf(r: JournalRecord): ReconcileStatus {
  if (isBefore(r)) return 'not-submitted';
  return r.state === 'submitted' ? 'pending' : r.state === 'expired' ? 'failed' : (r.state as ReconcileStatus);
}

export interface Payments {
  /** Called when the phase changed. */
  readonly entered: () => void;
  /** Looks up the payments that can still land although the user stopped waiting for them. To call after every scan. Never rejects. */
  readonly lookAtWatched: () => Promise<void>;
  /** Where `back` leads, and what it drops. */
  readonly back: () => void;
  readonly dispose: () => void;
  readonly actions: Pick<RailgunController,
    | 'findWallets' | 'connectPayer' | 'disconnectPayer' | 'checkInput' | 'startCompose' | 'openRequest' | 'makeRequest' | 'quote' | 'authorize' | 'cancelWork' | 'retrySend' | 'openPayment' | 'reconcile' | 'openAbandon'
    | 'confirmAbandon' | 'checkSepolia'>;
}

export function createPayments(core: Core, setup: Setup): Payments {
  const { deps } = core;
  const { clock, wallet } = deps;
  const composing = (d: Draft): Phase => ({ k: 'compose', op: d.op, from: d.from });
  const draftOf = (o: Open): Draft => o.draft ?? refuse(NOT_ALLOWED);
  const providerOf = (o: Open): RailgunSettlementProvider => o.provider ?? refuse(NOT_ALLOWED);

  // -------------------------------------------------------------- public wallet

  function dropPayer(o: Open): void {
    o.payer?.stop();
    o.payer = null;
    core.changed();
  }
  /** A review names the account that pays the gas. With another account it is another review. */
  function quoteAgain(o: Open): void {
    const { draft } = o;
    if (core.phase.k !== 'review' || draft === null) return;
    // The old review is worth nothing from now on, also when another action still runs.
    if (draft.quoted !== null) draft.quoted = null;
    if (core.busy === null) void core.start('quote', (r) => runQuote(r, o, draft));
    else core.send({ t: 'terms-changed', to: composing(draft) });
  }

  const connectPayer: RailgunController['connectPayer'] = (id) => core.act('connectPayer', async (r) => {
    const o = core.session;
    const info = core.found.find((w) => w.id === id) ?? refuse(STALE);
    core.connecting = true;
    core.changed();
    let session: WalletSession;
    try {
      session = await r.of(wallet.connect(info, LOCAL_CHAIN, r.check, r.signal, { disclosure: wallet.disclosure }));
    } catch (e) {
      r.check();
      const key = e instanceof UserFacingError ? e.translation?.key : undefined;
      return badInput(key === 'error.wallet.invoiceChainMismatch' || key === 'error.wallet.invoiceChainUnknownToWallet' ? 'wallet-wrong-chain' : 'wallet-refused');
    } finally {
      if (!r.signal.aborted) { // else another connection may be open by now
        core.connecting = false;
        core.changed();
      }
    }
    if (session.chainId !== LOCAL_CHAIN) badInput('wallet-wrong-chain');
    o.payer?.stop();
    const payer = {
      session, stop: wallet.observe(session, () => {
        if (!core.alive(o) || o.payer !== payer) return;
        dropPayer(o);
        quoteAgain(o);
      }),
    };
    o.payer = payer;
    core.changed();
    if (core.phase.k === 'review') await runQuote(r, o, draftOf(o));
    return null;
  });

  // -------------------------------------------------------------- compose and quote

  /** The match of this moment. @throws RailgunRequestError when the request or the invoice ended. */
  const matchNow = (q: OpenedRequest) => matchRequestToInvoice(q.signed, q.facts, clock.now());

  function reviewOf(o: Open, d: Draft, intent: SettlementIntent, prepared: PreparedOperation, eligibility: ReviewSnapshot['eligibility']): ReviewSnapshot {
    const { descriptor, capabilities } = providerOf(o);
    const matrix = capabilities(LOCAL_CHAIN);
    const summary = reviewForThisApp(authorizationSummary({
      prepared, chainId: LOCAL_CHAIN, recipient: intent.recipient, externalServices: matrix[d.op].externalServices, ...(o.payer === null ? {} : { gasPayerAddress: o.payer.session.account }),
      ...(d.repeat ? { repeatPayment: true } : {}), ...((o.inventory?.journalLossAcceptance ?? null) === null ? {} : { journalLossAccepted: true }),
    }));
    return {
      intentDigest: prepared.intentDigest, op: d.op, from: d.from, eligibility, expiresAt: Math.min(prepared.fees.expiresAt, intent.expiresAt), canContinue: false, blocked: null,
      // Without the text of the time that is left: the review is made once, so that text would not count down. `expiresAt` is shown instead.
      fees: { ...feeDisclosureView(prepared.fees, { requiredKinds: descriptor.requiredFeeKinds[d.op], nowSeconds: clock.now(), asOfBlock: Number(prepared.providerData['feeAsOfBlock']) }), expiresText: null },
      authorization: d.request === null ? summary : { ...summary, acknowledgements: [...summary.acknowledgements, INVOICE_NOTE] },
    };
  }

  /** From `compose` or `review` to a new review. Any problem leads back to `compose`. */
  async function runQuote(r: Run, o: Open, d: Draft): Promise<null> {
    const provider = providerOf(o);
    d.quoted = null;
    core.send({ t: 'quote' });
    try {
      await r.of(setup.assertApproved(o, r.signal));
      const now = clock.now();
      const match = d.request === null ? null : matchNow(d.request);
      const [asset, amount] = match === null ? [d.check?.selection.asset?.address, d.check?.selection.amount] : [match.token, match.amount];
      if (asset === undefined || amount === undefined || amount === null) return badInput('fields-invalid');
      const typed = (d.input?.recipient ?? '').trim();
      const intent = createIntent({
        providerId: RAILGUN_PROVIDER_ID, operation: d.op, submission: 'self-submission', chainId: LOCAL_CHAIN, asset, amount, createdAt: now, expiresAt: Math.min(now + QUOTE_SECONDS, match?.expiresAt ?? Infinity),
        recipient: d.op === 'deposit' ? o.address as string : d.op === 'withdrawal' ? canonicalRecipientAddress(typed, (a) => isAddress(a, { strict: true })) : match?.recipient ?? typed,
      });
      const prepare = { deposit: provider.prepareDeposit, 'private-transfer': provider.preparePrivateTransfer, withdrawal: provider.prepareWithdrawal }[d.op] ?? refuse(NOT_ALLOWED);
      const prepared = await r.of(prepare(intent));
      // A deposit spends nothing that is private.
      const eligibility = d.op === 'deposit' ? null : eligibilityView(
        await r.of(provider.checkEligibility?.({ chainId: LOCAL_CHAIN, asset, amount }) ?? Promise.resolve(undefined)), eligibilityRequirement(provider.descriptor, LOCAL_CHAIN), clock.now(), ELIGIBILITY_SECONDS,
      );
      d.quoted = { intent, prepared, review: reviewOf(o, d, intent, prepared, eligibility) };
      core.send({ t: 'quoted', repeat: d.repeat });
      return null;
    } catch (e) {
      r.check();
      core.send({ t: 'terms-changed', to: composing(d) });
      throw e;
    }
  }

  const quote: RailgunController['quote'] = (input) => core.act('quote', async (r) => {
    const o = core.session;
    const d = draftOf(o);
    if ((input === null) !== (d.request !== null)) return badInput('fields-invalid');
    d.repeat = false; // the question belongs to the payment of the last review, and this may be another one
    if (input !== null) {
      Object.assign(d, { input: { ...input }, check: checkCompose(o, d.op, input) });
      core.changed();
    }
    if (d.check === null || !isValid(d.check)) return badInput('fields-invalid');
    return runQuote(r, o, d);
  });

  /** The review is over at the end of its quote, also when nobody touches it. */
  function watchQuote(o: Open): void {
    const { draft } = o;
    const quoted = draft?.quoted ?? null;
    if (draft === null || quoted === null) return;
    core.after(Math.max(0, quoted.review.expiresAt - clock.now()) * 1000, () => {
      if (!core.alive(o) || core.phase.k !== 'review' || draft.quoted?.review.intentDigest !== quoted.review.intentDigest) return;
      draft.quoted = null;
      core.send({ t: 'terms-changed', to: composing(draft) });
      core.show(new SettlementError('QUOTE_EXPIRED', 'the quote has expired'));
    });
  }

  // -------------------------------------------------------------- requests

  const INVOICE_PROBLEM: Readonly<Record<Exclude<OpenedInvoice['status'], 'ok'>, InputProblem>> = {
    missing: 'invoice-missing', invalid: 'invoice-invalid', 'needs-passphrase': 'invoice-passphrase-needed', 'wrong-passphrase': 'invoice-passphrase-wrong',
    unavailable: 'invoice-unavailable',
  };
  async function openInvoice(r: Run, i: InvoiceInput): Promise<{ readonly facts: InvoiceFacts; readonly trust: 'pinned' | 'valid-not-pinned' }> {
    const x = await r.of(deps.invoice.open(i.text, i.passphrase));
    if (x.status !== 'ok') return badInput(INVOICE_PROBLEM[x.status]);
    return x.trust === 'invalid' ? badInput('invoice-invalid') : { facts: x.facts, trust: x.trust };
  }
  /** The token of the invoice. The network first: on another one the same address can be another token. */
  const invoiceAsset = (o: Open, i: InvoiceFacts): AssetView => (i.chainId === LOCAL_CHAIN ? assetOf(o, i.token) ?? badInput('invoice-wrong-token') : badInput('invoice-wrong-chain'));
  /**
   * An invoice is paid once. Every earlier payment for it is looked at, not only the last one:
   * - one that was never sent, or that can never land any more, is out of the way;
   * - one that the user stopped waiting for can still land, so the chain is asked first. A new payment is then possible to the same
   *   address only: the provider makes it spend one of the same notes, so only one of the two goes through. It cannot do that for a
   *   payment to another address, and the seller would be paid twice (V3-FLOW-1);
   * - everything else means that the invoice is paid, or may be.
   * @returns the earlier payments that can still land.
   */
  async function assertUnpaid(r: Run, o: Open, invoiceDigest: string, recipient: string): Promise<readonly InvoiceAttempt[]> {
    const bytes = await r.of(o.vault.docs.get(`invoice:${invoiceDigest}`));
    if (bytes === null) return [];
    const open: InvoiceAttempt[] = [];
    for (const attempt of decodeInvoiceLink(bytes) ?? badInput('invoice-already-used')) {
      const record = await r.of(o.vault.journal.get(attempt.intentDigest));
      if (record === undefined ? o.inventory?.journalCoverage === 'complete' : ['failed', 'expired'].includes(record.state) || (record.state === 'abandoned' && !record.everSubmitted)) continue;
      if (record?.state !== 'abandoned') badInput('invoice-already-used');
      const seen = await r.of(lookUp(o, attempt.intentDigest));
      if (seen.status === 'failed') continue;
      // `nullifier-spent`: its notes are gone, and nobody can tell yet, or ever, whether this payment took them.
      if (seen.status !== 'abandoned' || seen.evidence === 'nullifier-spent' || attempt.recipient !== recipient) badInput('invoice-already-used');
      open.push(attempt);
    }
    return open;
  }

  const openRequest: RailgunController['openRequest'] = ({ requestText, invoice }) => core.act('openRequest', async (r) => {
    const o = core.session;
    if (blockOf(o, 'private-transfer') !== null) badInput('operation-blocked');
    const { facts, trust } = await openInvoice(r, invoice);
    const signed = await r.of(decodeRailgunRequest(requestText.trim())); // the codec takes no space around the text
    const match = matchRequestToInvoice(signed, facts, clock.now());
    const asset = invoiceAsset(o, facts);
    await assertUnpaid(r, o, facts.digest, match.recipient);
    const input = { asset: asset.address, amountText: formatAmount(match.amount, asset.decimals), recipient: match.recipient };
    const check = checkCompose(o, 'private-transfer', input);
    if (!isValid(check)) badInput('fields-invalid');
    const view = { requestDigest: railgunRequestDigest(signed), invoiceDigest: facts.digest, recipient: match.recipient, asset, amountText: amountText(match.amount, asset), expiresAt: match.expiresAt, signer: signed.signer, trust };
    o.draft = { op: 'private-transfer', from: 'request', request: { signed, facts, view }, input, check, repeat: false, quoted: null };
    core.send({ t: 'compose', op: 'private-transfer', from: 'request' });
    return null;
  });

  const makeRequest: RailgunController['makeRequest'] = (invoice) => core.act('makeRequest', async (r): Promise<MadeRequest> => {
    const o = core.session;
    if (core.getSnapshot().wallet?.canRequest !== true) badInput('operation-blocked');
    const signer = deps.seller.signer() ?? badInput('session-missing');
    const { facts } = await openInvoice(r, invoice);
    if (facts.signer !== signer) badInput('signer-mismatch');
    if (clock.now() >= facts.expiresAt) return refuse({ ok: false, why: 'error', view: railgunRequestErrorView(new RailgunRequestError('expired', 'the invoice has expired'), 'seller') as RailgunRequestErrorView });
    if (facts.token === 'native') return refuse({ ok: false, why: 'error', view: railgunRequestErrorView(new RailgunRequestError('native-token', 'the invoice asks for the coin of the network'), 'seller') as RailgunRequestErrorView });
    const asset = invoiceAsset(o, facts);
    try {
      const { digest: invoiceDigest, chainId, expiresAt, amountPolicy } = facts;
      const now = clock.now();
      const signed = await r.of(deps.seller.sign({ invoiceDigest, chainId, token: asset.address as Hex, amount: amountPolicy.mode === 'fixed_token' ? amountPolicy.tokenAmount ?? '' : '1', railgunAddress: o.address as string, issuedAt: now, expiresAt }));
      // The own request is checked like the payer checks it: a text that cannot be paid never leaves the app.
      const match = matchRequestToInvoice(signed, facts, clock.now());
      if (match.recipient !== o.address) return refuse(STALE);
      return deepFreeze({ text: encodeRailgunRequest(signed), expiresAt: match.expiresAt, asset, amountText: amountText(match.amount, asset), disclosure: RAILGUN_REQUEST_DISCLOSURE });
    } catch (e) {
      r.check();
      const view = railgunRequestErrorView(e, 'seller');
      if (view !== null) return refuse({ ok: false, why: 'error', view });
      if (deps.seller.signer() === null) badInput('session-missing');
      throw e;
    }
  });

  // -------------------------------------------------------------- authorize

  const blockOf = (o: Open, op: ComposeOperation) => blocksOf(o, deps.policy, clock.now())[op];
  async function saveSubmission(o: Open, id: string, s: SubmissionRecord): Promise<void> {
    await o.vault.docs.put(`submissions:${id}`, encodeSubmission(s));
    o.submissions.set(id, s);
    core.changed();
  }

  const authorize: RailgunController['authorize'] = ({ intentDigest, consent }) => core.act('authorize', async (r) => {
    const o = core.session;
    const d = draftOf(o);
    const { quoted } = d;
    const review = core.getSnapshot().review;
    if (quoted === null || review === null || review.intentDigest !== intentDigest || !same(consent, review.authorization.consent)) return refuse(STALE);
    if (review.blocked !== null || !review.canContinue || o.payer === null) return badInput(review.blocked === 'wallet-not-connected' ? 'wallet-not-connected' : 'operation-blocked');
    const from = o.payer.session.account;
    const { intent, prepared } = quoted;
    const provider = providerOf(o);
    core.send({ t: 'authorize' });
    try {
      await r.of(setup.assertApproved(o, r.signal));
      const request = d.request;
      let earlier: readonly InvoiceAttempt[] = [];
      if (request !== null) {
        const match = matchNow(request);
        if (match.amount !== intent.amount || match.token !== intent.asset || match.recipient !== intent.recipient || intent.expiresAt > match.expiresAt) refuse(STALE);
        earlier = await assertUnpaid(r, o, request.facts.digest, intent.recipient);
      }
      if (clock.now() >= review.expiresAt) fault('QUOTE_EXPIRED', 'the quote has expired');
      await r.of(o.serial(async () => {
        // What the payment is about has to be on this device before anything can be signed.
        await saveSubmission(o, intentDigest, {
          op: d.op, asset: intent.asset, amount: intent.amount, createdAt: intent.createdAt, steps: [], hashes: [], invoice: request === null ? null : { digest: request.facts.digest, request: request.view.requestDigest },
        });
        if (request !== null) await o.vault.docs.put(`invoice:${request.facts.digest}`, encodeInvoiceLink([...earlier, { intentDigest, requestDigest: request.view.requestDigest, recipient: intent.recipient }]));
        r.check();
        o.proofError = null;
        const signed = await provider.authorize(intent, {
          from, acknowledged: review.authorization.contacts, reviewed: prepared, signal: r.signal, ...(consent.repeatPayment === true ? { repeatPayment: true } : {}),
          onProgress: (e) => { if (core.alive(o) && !r.signal.aborted) core.send({ t: 'progress', step: e.phase, fraction: e.fraction }); },
        });
        Object.assign(o, { authorized: { signed, from, request }, current: intentDigest, sendable: null, unsent: null });
      }));
    } catch (e) {
      r.check(); // whoever ended this run looks after the record
      if (isRailgunError(e) && e.reason === 'REPEAT_PAYMENT') {
        d.repeat = true;
        d.quoted = { ...quoted, review: reviewOf(o, d, intent, prepared, review.eligibility) };
        core.send({ t: 'repeat-required' });
        throw e;
      }
      const left = await r.of(closeAttempt(o, intentDigest));
      if (left === 'submitted') {
        o.current = intentDigest;
        core.send({ t: 'wallet-unknown' });
      } else {
        d.quoted = null;
        core.send({ t: 'terms-changed', to: composing(d) });
      }
      if (hasCode(o.proofError, 'shape-unsupported')) throw new RailgunSettlementError('UNSUPPORTED_SHAPE', 'no circuit for these notes');
      throw e;
    }
    // The inventory of this payment is stored before the wallet can get it.
    let ready: NonNullable<Open['sendable']> | null = null;
    let problem: unknown = null;
    try {
      ready = await r.of(prepareSend(o));
    } catch (e) {
      r.check();
      problem = e;
    }
    toWallet(o);
    if (ready === null) notSent(o, intentDigest, 0, false, problem);
    else void sendFrom(o, ready, 0);
    return null;
  });

  /** After an attempt that did not end with transactions. @returns `submitted` when the record says that something may have been sent. */
  async function closeAttempt(o: Open, id: string): Promise<'submitted' | 'closed'> {
    return o.serial(async () => {
      const record = await o.vault.journal.get(id).catch(() => undefined);
      if (record !== undefined && isBefore(record)) await providerOf(o).abandon({ intentDigest: id, userAcknowledged: true }).catch(() => undefined);
      await setup.follow(o).catch(() => undefined);
      return record === undefined || isBefore(record) || isTerminal(record.state) ? 'closed' : 'submitted';
    });
  }

  // -------------------------------------------------------------- hand-off to the wallet

  function toWallet(o: Open): void {
    const total = o.authorized?.signed.transactions.length ?? 1;
    o.draft = o.draft === null ? null : { ...o.draft, quoted: null, repeat: false };
    core.send({ t: 'authorized', total, step: total === 1 ? 'settlement' : 'approval' });
  }
  /** The inventory of this payment is stored, and its transactions are the ones that the record knows. */
  async function prepareSend(o: Open): Promise<NonNullable<Open['sendable']>> {
    const { authorized } = o;
    if (authorized === null) return refuse(NOT_ALLOWED);
    const id = authorized.signed.intentDigest;
    await o.serial(() => setup.follow(o));
    const known = o.bindings?.intents.find((i) => i.intentDigest === id);
    const doc = o.submissions.get(id) ?? null;
    if (known === undefined || doc === null) return fault('RECOVERY_SAFEGUARD_UNMET', 'the payment is not in the inventory');
    const s = o.sendable ?? sendableOf(authorized.signed, { proxy: o.config.deployment.proxy, token: doc.asset, from: authorized.from, amount: doc.amount, txKeccak: known.txKeccak ?? [] });
    if (doc.steps.length === 0) await saveSubmission(o, id, { ...doc, steps: s.steps.map((x) => x.kind), hashes: s.steps.map(() => null) });
    o.sendable = s;
    return s;
  }
  /** What has to be true at the moment in which the wallet gets the request. */
  function assertSendable(o: Open, session: WalletSession | null): void {
    const { authorized } = o;
    if (!core.alive(o) || session === null || o.payer?.session !== session || authorized === null) return fault('CONSENT_REQUIRED', 'the wallet changed');
    // The end of the approval is checked here too: no read of the file comes between this line and the request (ASMV-F3).
    if (!o.approved || clock.now() >= o.config.approval.expiresAt) fault('ACTIVATION_REFUSED', 'the approval ended');
    if (authorized.request !== null) matchNow(authorized.request);
    if (clock.now() >= authorized.signed.fees.expiresAt) fault('QUOTE_EXPIRED', 'the quote has expired');
  }

  function notSent(o: Open, id: string, index: number, refused: boolean, error: unknown): void {
    if (!core.alive(o)) return;
    o.unsent = { id, index, refused };
    core.send({ t: 'wallet-rejected' });
    if (error !== null) core.show(error);
    core.changed();
  }
  /** Sends the steps from `start` on. It runs without an action: the wallet may stay open for a long time. Never rejects. */
  async function sendFrom(o: Open, s: NonNullable<Open['sendable']>, start: number): Promise<void> {
    const session = o.payer?.session ?? null;
    let index = start;
    try {
      for (; index < s.steps.length; index += 1) {
        const kind = s.steps[index]?.kind ?? 'settlement';
        core.send({ t: 'wallet-step', index, step: kind, stage: 'ask' });
        await setup.assertApproved(o, o.life);
        assertSendable(o, session);
        const outcome: StepOutcome = await sendStep(wallet, session as WalletSession, s, index, () => { assertSendable(o, session); }, () => setup.assertApproved(o, o.life));
        if (!core.alive(o)) return; // the hash is in the attempt record of the app, and the next unlock finds it
        if (outcome.k === 'not-sent') return notSent(o, s.intentDigest, index, outcome.refused, outcome.refused ? null : outcome.error);
        if (outcome.k === 'unknown') {
          o.unsent = null;
          core.send({ t: 'wallet-unknown' });
          core.show(outcome.error);
          return;
        }
        await saveHash(o, s.intentDigest, index, outcome.hash);
        const approval = kind === 'approval' ? await approvalOf(o, s, index, outcome.hash) : 'confirmed';
        if (!core.alive(o)) return;
        if (approval !== 'confirmed') {
          index += 1;
          core.send({ t: 'wallet-step', index, step: 'settlement', stage: 'ask' });
          return notSent(o, s.intentDigest, index, false, new ShownError(APPROVAL_ERRORS[approval]));
        }
      }
      o.unsent = null;
      core.send({ t: 'all-sent' });
    } catch (e) {
      notSent(o, s.intentDigest, index, false, e);
    }
  }
  /** The full store must not hide a transaction that is out: the hash stays in memory and in the attempt record. */
  async function saveHash(o: Open, id: string, index: number, hash: string | null): Promise<void> {
    const doc = o.submissions.get(id) ?? null;
    if (doc === null || doc.hashes[index] === hash) return;
    const next = { ...doc, hashes: doc.hashes.map((h, i) => (i === index ? hash : h)) };
    await saveSubmission(o, id, next).catch(() => { o.submissions.set(id, next); });
  }
  /** The deposit goes out only after its approval is confirmed. A reverted approval ends the attempt. */
  async function approvalOf(o: Open, s: NonNullable<Open['sendable']>, index: number, hash: string, attempts?: number): ReturnType<typeof approvalState> {
    core.send({ t: 'wallet-step', index, step: 'approval', stage: 'confirming' });
    const sleep = (ms: number): Promise<void> => new Promise((done, stop) => {
      if (o.life.aborted) { stop(new Error('locked')); return; } // it gives no event any more
      const cancel = core.after(ms, done);
      o.life.addEventListener('abort', () => { cancel(); stop(new Error('locked')); }, { once: true });
    });
    const state = await approvalState(wallet.pollReceipt, deps.runtime.localRpc(o.config.rpcPath), hash, s, sleep, attempts);
    if (state === 'reverted') Object.assign(o, { authorized: null, sendable: null });
    return state;
  }

  const retrySend: RailgunController['retrySend'] = (consent) => core.act('retrySend', async (r) => {
    const o = core.session;
    if ((consent as { readonly understood?: unknown }).understood !== true) refuse(STALE);
    const { unsent, authorized, current: id } = o;
    if (core.getSnapshot().payment?.canRetrySend !== true || unsent === null || authorized === null || id === null) return refuse(NOT_ALLOWED);
    if (o.payer?.session.account.toLowerCase() !== authorized.from.toLowerCase()) badInput('wallet-not-connected');
    await r.of(setup.assertApproved(o, r.signal));
    // The wallet said no, but only the chain knows.
    const seen = await r.of(lookUp(o, id));
    if (seen.state !== 'submitted' || seen.evidence !== 'no-receipt') {
      core.send({ t: 'reconcile' });
      core.send({ t: 'reconciled', status: seen.status, final: isTerminal(seen.state) });
      return null;
    }
    const s = await r.of(prepareSend(o));
    const earlier = o.submissions.get(id)?.hashes[unsent.index - 1] ?? null;
    const approval = unsent.index === 0 ? 'confirmed' : earlier === null ? 'unknown' : await r.of(approvalOf(o, s, unsent.index - 1, earlier, 1));
    if (approval !== 'confirmed') throw new ShownError(APPROVAL_ERRORS[approval]);
    // The attempt record keeps a second request away. It is cleared for the one step that the user refused in the wallet.
    if (unsent.refused) await r.of(wallet.clearAttempt(attemptKeyOf(wallet, id, unsent.index), true));
    if (core.phase.k === 'submitted') core.send({ t: 'back', to: { k: 'not-sent', index: unsent.index, total: s.steps.length, step: s.steps[unsent.index]?.kind ?? 'settlement' } });
    o.unsent = null;
    core.send({ t: 'retry-send' });
    void sendFrom(o, s, unsent.index);
    return null;
  });

  // -------------------------------------------------------------- what the chain says

  /** Asks the chain about one payment and writes the answer into the record. */
  const lookUp = (o: Open, id: string): Promise<ReconcileResult> => o.serial(async () => {
    const { provider, inventory } = o;
    if (provider === null) return refuse(NOT_ALLOWED);
    const doc = o.submissions.get(id) ?? null;
    const last = doc === null ? -1 : doc.steps.length - 1;
    // Without one in the record, the wallet may have answered after a lock or a reload.
    const hash = last < 0 ? null : doc?.hashes[last] ?? recordedHash(wallet, wallet.readAttempts(), id, last);
    const ask = (txHash: string | null): Promise<ReconcileResult> => provider.reconcile({ intentDigest: id, ...(txHash === null ? {} : { txHash }), ...(inventory === null ? {} : { previous: inventory }) });
    let result = await ask(hash);
    // The wallet can name the hash of another transaction. The provider then answers about that one and does not search. Without the
    // hash it searches the logs and the notes: the payment is found, or it is clear that it is not on the chain (ASMV-F1). Such a hash
    // is not kept here. The attempt record of the app still has it, so it is asked for again each time: a node can also be wrong once.
    // W5-REQUEST-4: once the payment is on the chain, its own hash is kept, also when the wallet replaced the transaction that it named.
    const misnamed = hash !== null && result.evidence === 'receipt-not-bound' && result.matchingDeposit !== true;
    if (misnamed) result = await ask(null);
    if (!core.alive(o)) return result;
    if (last >= 0) await saveHash(o, id, last, result.transactionHash ?? (misnamed ? null : hash));
    if (recordOf(o, id)?.state !== result.state && result.state !== 'submitted') o.stale = true;
    o.checks.set(id, result);
    await setup.follow(o);
    return result;
  });

  const reconcile: RailgunController['reconcile'] = () => core.act('reconcile', async (r) => {
    const o = core.session;
    const id = o.current ?? refuse(NOT_ALLOWED);
    core.send({ t: 'reconcile' });
    try {
      const { status, state } = await r.of(lookUp(o, id));
      core.send({ t: 'reconciled', status, final: isTerminal(state) });
      return null;
    } catch (e) {
      r.check();
      const record = recordOf(o, id);
      if (record !== undefined) core.send({ t: 'reconciled', status: statusOf(record), final: isTerminal(record.state) });
      throw e;
    }
  });

  let checking = false;
  /** One look at the payment on the screen. It keeps the phase, unless the result is final. */
  async function look(o: Open): Promise<void> {
    const id = o.current;
    if (checking || id === null || core.busy !== null || !clock.visible()) return;
    checking = true;
    try {
      const { status, state } = await lookUp(o, id);
      if (core.alive(o) && core.busy === null && o.current === id && core.phase.k === 'submitted') core.send({ t: 'reconciled', status, final: isTerminal(state) });
    } catch {
      // The next look comes in 15 s, and the button shows the error.
    } finally {
      checking = false;
    }
  }
  /** One look every 15 s after the last one, also after one by hand. */
  const nextLook = core.single(CHECK_MS, () => {
    const o = core.open;
    if (o === null || core.phase.k !== 'submitted') return;
    void look(o).then(() => { if (core.alive(o) && core.phase.k === 'submitted') nextLook.start(); });
  });

  /** Can still change on the chain, and no screen waits for it. */
  const isWatched = (r: JournalRecord): boolean => (r.state === 'abandoned' && r.everSubmitted) || r.state === 'included';
  let round: Open | null = null;
  /** One round over the watched payments, one after the other. Only in `ready`, while the page is visible and nothing else runs. */
  async function lookAtWatched(): Promise<void> {
    const o = core.open;
    if (o === null || round === o) return;
    round = o;
    const resting = (): boolean => core.alive(o) && core.phase.k === 'ready';
    let moved = false;
    for (const { intentDigest: id, state } of o.records.filter(isWatched)) {
      if (!resting() || core.busy !== null || !clock.visible()) break;
      const seen = await lookUp(o, id).catch(() => null); // the next round asks again
      if (seen !== null && seen.state !== state) moved = true;
    }
    if (moved && resting()) await setup.refresh(o); // the money came or went
    if (round === o) round = null;
    if (resting()) nextRound.start();
  }
  const nextRound = core.single(WATCHED_MS, () => { void lookAtWatched(); });

  const unwatch = clock.onVisibility(() => {
    if (!clock.visible()) return;
    core.checkStore();
    const o = core.open;
    if (o !== null && core.phase.k === 'submitted') void look(o);
  });

  const openPayment: RailgunController['openPayment'] = (id) => core.now('openPayment', () => {
    const o = core.session;
    const record = recordOf(o, id);
    if (record === undefined || record.released) return refuse(STALE);
    Object.assign(o, { current: id, draft: null });
    const checked = o.checks.get(id);
    core.send({ t: 'open-payment', status: checked?.state === record.state ? checked.status : statusOf(record), final: isTerminal(record.state) });
  });

  // -------------------------------------------------------------- stop waiting

  const openAbandon: RailgunController['openAbandon'] = () => core.now('openAbandon', () => {
    if (core.session.current === null) refuse(NOT_ALLOWED);
    core.backTo = core.phase;
    core.send({ t: 'abandon' });
  });
  const confirmAbandon: RailgunController['confirmAbandon'] = ({ intentDigest: id, consent }) => core.act('confirmAbandon', async (r) => {
    const o = core.session;
    const view = o.current === id ? abandonOf(o, id) : null;
    if (view === null || !view.allowed || view.consent === null || !same(consent, view.consent)) return refuse(STALE);
    const doc = o.submissions.get(id) ?? null;
    const hash = doc?.hashes.at(-1) ?? null;
    const paidIn = o.checks.get(id)?.possiblyPaidIn;
    const known = view.kind === 'possibly-paid' ? [paidIn] : view.kind === 'no-receipt' || view.kind === 'reverted-replayable' ? [hash] : [];
    const txHashes = known.filter((h): h is string => typeof h === 'string');
    const { result, problem } = await r.of(o.serial(async () => {
      const x = await providerOf(o).abandon({ ...view.consent as NonNullable<typeof view.consent>, intentDigest: id, ...(txHashes.length === 0 ? {} : { txHashes }) });
      o.checks.set(id, x);
      if (o.authorized?.signed.intentDigest === id) Object.assign(o, { authorized: null, sendable: null });
      if (o.unsent?.id === id) o.unsent = null;
      // The payment is given up, whatever happens here. So an error is shown next to the result and not in its place (END-2).
      return { result: x, problem: await setup.follow(o).then(() => null, (e: unknown) => ({ e })) };
    }));
    core.send({ t: 'reconciled', status: result.status, final: true });
    if (problem !== null) core.show(problem.e);
    return null;
  });

  // -------------------------------------------------------------- stop work, go back

  const cancelWork: RailgunController['cancelWork'] = () => {
    const no = core.guard('cancelWork');
    if (no !== null) return Promise.resolve(no);
    const o = core.open;
    if (o === null) return Promise.resolve(NOT_ALLOWED);
    const doing = core.phase.k;
    const id = o.draft?.quoted?.review.intentDigest ?? null;
    const over = core.cut({ ok: false, why: 'cancelled' });
    return core.start('cancelWork', async (r): Promise<null> => {
      try {
        await setup.quietly(o, async () => {
          await o.client.stop();
          await r.of(over); // the calls of the old run are refused now, so it ends
          await setup.restart(r, o);
        });
      } catch (e) {
        r.check();
        core.fail();
        throw e;
      }
      if (doing === 'restoring') {
        await r.of(setup.readPhase(o));
        core.send({ t: 'cancel-work', to: { k: 'needs-recovery', why: 'restore-required' } });
        return null;
      }
      const d = draftOf(o);
      const left = doing === 'authorizing' && id !== null ? await r.of(closeAttempt(o, id)) : 'closed';
      if (left === 'submitted' && id !== null) {
        // The proof was done first. Nothing went to the wallet, and the user can still send it or stop waiting for it.
        o.current = id;
        toWallet(o);
        o.unsent = { id, index: 0, refused: false };
        core.send({ t: 'wallet-rejected' });
        return null;
      }
      Object.assign(d, { quoted: null, repeat: false });
      core.send({ t: 'cancel-work', to: composing(d) });
      return null;
    });
  };

  function back(): void {
    const from = core.phase;
    const o = core.open;
    const to = ((): Phase => {
      switch (from.k) {
        case 'review': return composing(draftOf(core.session));
        case 'abandon-review': case 'possibly-paid-review': return core.backTo ?? refuse(NOT_ALLOWED);
        case 'failed': return { k: 'locked', error: 'runtime-stopped' };
        default: return { k: 'ready' };
      }
    })();
    core.send({ t: 'back', to });
    if (core.phase === from) refuse(NOT_ALLOWED);
    if (o !== null && from.k === 'review' && o.draft !== null) Object.assign(o.draft, { quoted: null, repeat: false });
    if (o !== null && to.k === 'ready') Object.assign(o, { draft: null, current: null });
    core.changed();
  }

  function entered(): void {
    const o = core.open;
    if (o === null) return;
    if (core.phase.k === 'review') watchQuote(o);
    if (core.phase.k === 'submitted') nextLook.start();
    if (core.phase.k === 'ready') nextRound.start();
    // The offer to send again ends with the quote.
    if (core.phase.k === 'not-sent' && o.authorized !== null) core.after(Math.max(0, o.authorized.signed.fees.expiresAt - clock.now()) * 1000, () => { core.changed(); });
  }

  const checkSepolia: RailgunController['checkSepolia'] = () => core.beside('checkSepolia', async (r) => {
    const show = (over: Partial<ViewSnapshot['sepolia']>): void => {
      core.sepolia = { ...IDLE_SEPOLIA, ...over };
      core.changed();
    };
    show({ status: 'checking' });
    try {
      const rpc = await r.of(deps.sepoliaRpc());
      if (rpc === undefined) {
        show({});
        return badInput('no-sepolia-rpc');
      }
      const x = await r.of(verifyDeployment(createChainReader({ request: (method, params) => rpc.request(method, params, r.signal) }), SEPOLIA_CANDIDATE));
      show({ status: 'matches', block: x.blockNumber.toString(), shieldFeeBps: x.shieldFeeBps, unshieldFeeBps: x.unshieldFeeBps });
      return null;
    } catch (e) {
      r.check();
      if (e instanceof Refused) throw e;
      show({ status: 'failed', error: settlementErrorView(e) });
      throw e;
    }
  });

  return {
    entered, lookAtWatched, back, dispose: unwatch,
    actions: {
      connectPayer, quote, openRequest, makeRequest, authorize, retrySend, reconcile, openPayment, openAbandon, confirmAbandon, cancelWork, checkSepolia,
      findWallets: () => core.act('findWallets', async (r) => {
        core.found = await r.of(wallet.discover());
        core.changed();
        return null;
      }),
      disconnectPayer: () => {
        // A wallet may never answer. This ends the wait, and a late answer is dropped (ASMV-F5).
        if (core.connecting) {
          core.connecting = false;
          void core.cut({ ok: false, why: 'cancelled' });
          return { ok: true, value: null };
        }
        const result: ActionResult = core.now('disconnectPayer', () => { dropPayer(core.session); });
        if (result.ok && core.open !== null) quoteAgain(core.open);
        return result;
      },
      checkInput: (input) => {
        const o = core.open;
        return core.phase.k !== 'compose' || o === null || o.draft === null ? null : deepFreeze(checkCompose(o, o.draft.op, input));
      },
      startCompose: (op) => core.now('startCompose', () => {
        const o = core.session;
        if (blockOf(o, op) !== null) badInput('operation-blocked');
        o.draft = { op, from: 'form', request: null, input: null, check: null, repeat: false, quoted: null };
        core.send({ t: 'compose', op, from: 'form' });
      }),
    },
  };
}
