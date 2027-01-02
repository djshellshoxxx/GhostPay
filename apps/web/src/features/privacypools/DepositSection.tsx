/** Deposit from a received one-time address: balance from the chain, terms first, exact review, then sign. */
import { ExternalPoolError, type AssetId } from '@ghostpay/external-pools';
import type { DepositPlan } from '@ghostpay/external-pools-privacypools';
import { useEffect, useState, type ReactNode } from 'react';
import type { Address } from 'viem';
import { Field, Mono, Notice } from '../../components/Common';
import { UserFacingError } from '../../lib/errors';
import { formatUnits, parseUnits, shortHex } from '../../lib/format';
import { useServices } from '../../lib/services';
import { useApp } from '../../state';
import { AllowanceReset, type Leftover } from './AllowanceReset';
import { Disclosure } from './Disclosure';
import { ReviewPanel } from './ReviewPanel';
import { TaskError } from './common';
import { usePoolText, useStepUp, useTask } from './hooks';
import { linkInvoice, readBalances, type PoolPayment } from './invoices';
import { SEPOLIA, USDC_SEPOLIA, assertPlanTxs } from './review';
import { depositorSender, encodeSignerRef, feeCeiling } from './sender';
import { ASSETS, assetInfo, poolTerms, type PoolTerms } from './terms';
import { useWorkspace } from './workspace';

const matches = (a: AssetId, b: AssetId): boolean => a.toLowerCase() === b.toLowerCase();

export function DepositSection(): ReactNode {
  const t = usePoolText();
  const app = useApp();
  const services = useServices();
  const ws = useWorkspace();
  const task = useTask();
  const stepUp = useStepUp();
  const [asset, setAsset] = useState<AssetId>('native');
  const [terms, setTerms] = useState<PoolTerms>();
  const [termsFailed, setTermsFailed] = useState(false);
  const [termsReads, setTermsReads] = useState(0);
  const [balances, setBalances] = useState<ReadonlyMap<Address, bigint>>();
  const [chosen, setChosen] = useState<Address>();
  const [amountText, setAmountText] = useState('');
  /** The prepared deposit and the fee bound shown with it. */
  const [prepared, setPlan] = useState<{ readonly plan: DepositPlan; readonly maxFeePerGas: bigint }>();
  const [done, setDone] = useState(false);
  const [linkUnsaved, setLinkUnsaved] = useState(false);
  const [leftover, setLeftover] = useState<Leftover>();
  const [resetDone, setResetDone] = useState(false);
  const info = assetInfo(asset);
  const payments = ws.data.payments.filter((p) => matches(p.asset, asset));

  const reset = (): void => {
    setBalances(undefined);
    setChosen(undefined);
    setAmountText('');
    setPlan(undefined);
  };
  useEffect(() => {
    let live = true;
    setTerms(undefined);
    setTermsFailed(false);
    poolTerms(ws.rpc, ws.entry, asset).then((v) => { if (live) setTerms(v); }, () => { if (live) setTermsFailed(true); });
    return () => { live = false; };
  }, [asset, ws.rpc, ws.entry, termsReads]);
  // An allowance left by an earlier visit: asked for the chosen address only, whose balance was just read.
  useEffect(() => {
    const from = chosen === undefined || asset === 'native' ? undefined : payment(chosen);
    if (from === undefined || asset === 'native') return undefined;
    let live = true;
    ws.engine.adapter.prepareAllowanceCleanup(SEPOLIA, asset, from.stealthAddress).then(
      (left) => { if (live && left.length > 0) setLeftover({ asset, depositor: from.stealthAddress, announcement: from.announcement }); },
      () => undefined,
    );
    return () => { live = false; };
  }, [chosen, asset, ws.engine]); // `payment` follows from these
  // A key change makes any prepared review stale.
  useEffect(() => { setPlan(undefined); }, [app.session]);

  const balance = chosen === undefined ? undefined : balances?.get(chosen);
  const amount = parseUnits(amountText, info.decimals);
  const amountOk = amount !== undefined && amount > 0n && balance !== undefined && amount <= balance && terms !== undefined && amount >= terms.minAmount;
  const payment = (address: Address): PoolPayment | undefined => payments.find((p) => p.stealthAddress === address);

  const read = (): void => {
    void task.run(async () => {
      setDone(false);
      setLinkUnsaved(false);
      setResetDone(false);
      setBalances(await readBalances(ws.rpc, asset, payments.map((p) => p.stealthAddress)));
    });
  };
  const review = (): void => {
    void task.run(async () => {
      const depositor = chosen!;
      const value = amount!;
      const plan = await ws.session.prepareDeposit({ chainId: SEPOLIA, asset, amount: value, depositor });
      assertPlanTxs(ws.entry, { asset, amount: value, depositor, precommitment: BigInt(plan.quote.adapterData['precommitment']!) }, plan.txs);
      setPlan({ plan, maxFeePerGas: await feeCeiling(ws.rpc) });
    });
  };
  const sign = (): void => {
    void task.run(async () => {
      setLinkUnsaved(false);
      const { plan: reviewed, maxFeePerGas } = prepared!;
      const from = payment(reviewed.depositor);
      if (from === undefined) throw new UserFacingError({ key: 'privacyPools.error.planStale' });
      const assertAuthorized = await stepUp.authorize();
      let approved = false;
      let deposited = false;
      let linkPromise: Promise<boolean> | undefined;
      let linkAttempt = 0;
      const linkState = { failed: false };
      const saveLink = (): Promise<boolean> => {
        if (linkPromise !== undefined) return linkPromise;
        const attempt = ++linkAttempt;
        const current = linkInvoice(
          ws.vault,
          reviewed.depositor,
          { ...(from.invoice === undefined ? {} : { invoice: from.invoice }), paymentTx: from.paymentTx },
        ).then(
          () => {
            linkState.failed = false;
            return true;
          },
          () => {
            linkState.failed = true;
            if (linkAttempt === attempt) linkPromise = undefined;
            return false;
          },
        );
        linkPromise = current;
        return current;
      };
      const send = depositorSender({
        rpc: ws.rpc, owner: reviewed.depositor, announcement: from.announcement, reviewed: reviewed.txs, maxFeePerGas,
        assertAuthorized, sleep: services.sleep,
        onSending: (tx) => {
          if (tx.kind === 'approve') approved = true;
          else {
            deposited = true;
            void saveLink();
          }
        },
      });
      try {
        await ws.session.deposit(reviewed, send, { signerRef: encodeSignerRef(from.announcement), acknowledged: true });
        const linkSaved = await saveLink();
        setLinkUnsaved(!linkSaved);
        setLeftover(undefined);
        setDone(true);
      } catch (e) {
        // Refused before anything was signed: the review is older than what the vault now knows.
        if (!approved && !deposited && e instanceof ExternalPoolError && e.code === 'INVALID_INPUT') {
          throw new UserFacingError({ key: 'privacyPools.error.planStale' });
        }
        // Only when the deposit certainly did not happen: one with an unknown outcome may still use the allowance.
        const reverted = e instanceof ExternalPoolError && e.code === 'RECEIPT_INVALID';
        if (!approved || (deposited && !reverted)) throw e;
        const token = reviewed.asset as Address;
        const left = await ws.engine.adapter.prepareAllowanceCleanup(SEPOLIA, token, reviewed.depositor).catch(() => undefined);
        if (left !== undefined && left.length === 0) throw e;
        setLeftover({ asset: token, depositor: reviewed.depositor, announcement: from.announcement });
        throw new UserFacingError({ key: 'privacyPools.error.approvalOnly' });
      } finally {
        if (linkPromise !== undefined) await linkPromise;
        if (linkState.failed) setLinkUnsaved(true);
        // A plan is single use, and the balances are now stale whatever happened.
        reset();
        await ws.refresh();
      }
    });
  };

  if (!ws.data.backedUp) {
    return (
      <section className="card stack">
        <h3>{t('privacyPools.deposit.title')}</h3>
        <p>{t('privacyPools.deposit.needBackup')}</p>
      </section>
    );
  }
  const funded = balances === undefined ? [] : payments.filter((p) => (balances.get(p.stealthAddress) ?? 0n) > 0n);

  return (
    <section className="card stack">
      <h3>{t('privacyPools.deposit.title')}</h3>
      <fieldset className="stack">
        <legend>{t('privacyPools.deposit.asset')}</legend>
        {ASSETS.map((a) => (
          <label className="check" key={a.id}>
            <input type="radio" name="ppv1-asset" checked={asset === a.id} disabled={task.busy} onChange={() => { setAsset(a.id); reset(); setLeftover(undefined); setResetDone(false); setLinkUnsaved(false); }} />
            <span>{a.id === USDC_SEPOLIA ? t('privacyPools.deposit.usdc') : a.symbol}</span>
          </label>
        ))}
      </fieldset>
      <Disclosure terms={terms} asset={info} />
      {termsFailed && (
        <>
          <p role="alert">{t('privacyPools.deposit.termsError')}</p>
          <button type="button" className="btn btn-secondary" onClick={() => { setTermsReads((n) => n + 1); }}>{t('privacyPools.retry')}</button>
        </>
      )}
      {app.session === undefined ? <p>{t('privacyPools.deposit.needKeys')}</p> : payments.length === 0 ? <p>{t('privacyPools.deposit.none')}</p> : (
        <>
          <button type="button" className="btn btn-secondary" disabled={task.busy} onClick={read}>{t('privacyPools.deposit.read')}</button>
          <p className="hint">{t('privacyPools.deposit.readWarning')}</p>
        </>
      )}
      {balances !== undefined && funded.length === 0 && <p role="status">{t('privacyPools.deposit.empty')}</p>}
      {funded.length > 0 && (
        <fieldset className="stack">
          <legend>{t('privacyPools.deposit.from')}</legend>
          {funded.map((p) => (
            <label className="check" key={p.stealthAddress}>
              <input type="radio" name="ppv1-depositor" checked={chosen === p.stealthAddress} disabled={task.busy} onChange={() => { setChosen(p.stealthAddress); setPlan(undefined); }} />
              <span>
                <Mono>{p.stealthAddress}</Mono>{' '}
                <bdi>{`${formatUnits(balances!.get(p.stealthAddress)!, info.decimals)} ${info.symbol}`}</bdi>
                <br />
                {p.invoice === undefined
                  ? t('privacyPools.deposit.noInvoice', { id: shortHex(p.paymentTx) })
                  : t('privacyPools.deposit.invoice', { id: shortHex(p.invoice) })}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {chosen !== undefined && (
        <>
          <Field label={t('privacyPools.deposit.amount', { symbol: info.symbol })} error={amountText !== '' && terms !== undefined && !amountOk ? t('privacyPools.deposit.badAmount') : undefined}>
            {(id, d) => <input id={id} aria-describedby={d} inputMode="decimal" autoComplete="off" disabled={task.busy} value={amountText} onChange={(e) => { setAmountText(e.target.value); setPlan(undefined); }} />}
          </Field>
          <button type="button" className="btn btn-primary" disabled={task.busy || !amountOk} onClick={review}>{t('privacyPools.deposit.review')}</button>
        </>
      )}
      {prepared !== undefined && (
        <ReviewPanel txs={prepared.plan.txs} maxFeePerGas={prepared.maxFeePerGas} quote={prepared.plan.quote} needsAck busy={task.busy} stepUp={stepUp} onSign={sign} onCancel={() => { setPlan(undefined); }} />
      )}
      {task.running && <p role="status">{t('privacyPools.working')}</p>}
      {done && <p role="status">{t('privacyPools.deposit.done')}</p>}
      {linkUnsaved && <Notice kind="warn">{t('privacyPools.deposit.linkUnsaved')}</Notice>}
      {leftover !== undefined && <AllowanceReset key={leftover.depositor} leftover={leftover} onDone={() => { setLeftover(undefined); setResetDone(true); }} />}
      {resetDone && <p role="status">{t('privacyPools.allowance.done')}</p>}
      <TaskError error={task.error} />
    </section>
  );
}
