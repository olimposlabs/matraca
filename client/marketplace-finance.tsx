import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type {
  MarketplaceFailedPayoutPage, MarketplaceMentorFinancePage, MarketplacePayoutRetryResult,
} from '../server/marketplace-finance-contract';
import { apiJson } from './api';
import { AuthenticatedArea, useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { Pagination } from './mentor-offers';
import { MentorError, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { offerMoney } from './offer-content';
import { useCommandKey } from './proposal-conversation';
import { ServiceSimulationNotice } from './service-shared';
import './marketplace-finance.css';

type Entry = MarketplaceMentorFinancePage['entries'][number];
const financeLabels: Record<Entry['kind'], string> = {
  capture: 'Pagamento simulado confirmado',
  partial_refund: 'Estorno parcial',
  full_refund: 'Estorno do saldo restante',
  payout_settled: 'Repasse simulado liquidado',
  payout_compensation: 'Compensação após repasse',
};

export function MentorMarketplaceFinancePage() {
  const { org, user } = useAuth();
  return <AuthenticatedArea area="mentor"><MentorFinance key={`${org?.id}:${user?.id}`} /></AuthenticatedArea>;
}

function MentorFinance() {
  const [params, setParams] = useSearchParams();
  const rawPage = Number(params.get('page') ?? 1);
  const page = Number.isSafeInteger(rawPage) && rawPage >= 1 && rawPage <= 1000 ? rawPage : 1;
  const { data, error, retry } = useJourneyRead<MarketplaceMentorFinancePage>(`/api/marketplace/me/finance?page=${page}&pageSize=20`);
  useEffect(() => {
    function refreshVisible() { if (!document.hidden) retry(); }
    document.addEventListener('visibilitychange', refreshVisible);
    return () => document.removeEventListener('visibilitychange', refreshVisible);
  }, [retry]);

  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div>
          <h1>Financeiro do mentor</h1>
          <p>Acompanhe cobranças simuladas, devoluções e repasses dos seus atendimentos.</p>
        </div>
        <button className="button button-secondary" type="button" onClick={retry}>Atualizar extrato</button>
      </header>
      <ServiceSimulationNotice />
      <Link className="button button-text" to="/mentor/services">Meus atendimentos</Link>
      {!data || error ? <RequestState error={error} retry={retry} label="seu extrato" /> : (
        <>
          <section className="avulso-card marketplace-finance-section" aria-labelledby="finance-totals-title">
            <h2 id="finance-totals-title">Consolidado dos atendimentos</h2>
            <dl className="marketplace-finance-totals">
              <FinanceValue label="Bruto capturado" cents={data.totals.capturedGrossCents} />
              <FinanceValue label="Bruto devolvido" cents={data.totals.refundedGrossCents} />
              <FinanceValue label="Comissão líquida" cents={data.totals.commissionCents} />
              <FinanceValue label="Líquido dos serviços" cents={data.totals.mentorNetCents} />
              <FinanceValue label="Aguardando repasse" cents={data.totals.awaitingPayoutCents} />
              <FinanceValue label="Repasse retido" cents={data.totals.retainedPayoutCents} />
              <FinanceValue label="Repasse com falha de processamento" cents={data.totals.failedPayoutCents} />
              <FinanceValue label="Repasses simulados liquidados" cents={data.totals.settledPayoutCents} />
              <FinanceValue label="Compensações após repasse" cents={data.totals.compensationCents} />
            </dl>
          </section>
          <section className="marketplace-finance-section" aria-labelledby="finance-statement-title">
            <h2 id="finance-statement-title">Extrato simulado</h2>
            {!data.entries.length && <p className="avulso-card">Nenhum lançamento nesta página.</p>}
            <ol className="service-case-list">
              {data.entries.map(entry => <FinanceEntry key={entry.id} entry={entry} />)}
            </ol>
            <Pagination page={page} hasMore={data.hasMore} label="Páginas do extrato"
              change={next => setParams({ page: String(next) })} />
          </section>
        </>
      )}
    </section>
  );
}

function FinanceValue({ label, cents }: { label: string; cents: number }) {
  return <div><dt>{label}</dt><dd>{offerMoney(cents)}</dd></div>;
}

function FinanceEntry({ entry }: { entry: Entry }) {
  const payout = entry.kind === 'payout_settled' || entry.kind === 'payout_compensation';
  return (
    <li className="avulso-card">
      <h3>{financeLabels[entry.kind]}</h3>
      <p><time dateTime={entry.createdAt}>{mentorDate(entry.createdAt)}</time></p>
      <dl className="marketplace-finance-values">
        {payout ? <FinanceValue label="Movimento de repasse" cents={entry.payoutDeltaCents} /> : (
          <>
            <FinanceValue label="Bruto" cents={entry.grossDeltaCents} />
            <FinanceValue label="Comissão" cents={entry.commissionDeltaCents} />
            <FinanceValue label="Líquido do mentor" cents={entry.mentorDeltaCents} />
          </>
        )}
      </dl>
      <Link className="avulso-inline-link" to={`/mentor/services/${entry.orderId}`}>
        Consultar pedido {entry.orderId.slice(0, 8)}
      </Link>
    </li>
  );
}

const payoutsApi = '/api/backoffice/marketplace/payouts';
export function MarketplacePayoutRecoveryPage() {
  const { org, user } = useAuth();
  return <AuthenticatedArea area="backoffice"><PayoutRecovery key={`${org?.id}:${user?.id}`} /></AuthenticatedArea>;
}

function PayoutRecovery() {
  const [params, setParams] = useSearchParams();
  const number = Number(params.get('page') ?? 1);
  const page = Number.isSafeInteger(number) && number >= 1 && number <= 1000 ? number : 1;
  const read = useJourneyRead<MarketplaceFailedPayoutPage>(`${payoutsApi}/failed?page=${page}&pageSize=20`);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const busy = useRef(false);
  const command = useCommandKey();
  async function requeue(job: MarketplaceFailedPayoutPage['jobs'][number]) {
    if (busy.current) return;
    busy.current = true;
    setPending(job.orderId);
    setError(null);
    setNotice('');
    try {
      const intent = { orderId: job.orderId, expectedGeneration: job.generation };
      await apiJson<MarketplacePayoutRetryResult>(`${payoutsApi}/${job.orderId}/retry`, {
        method: 'POST', body: { expectedGeneration: intent.expectedGeneration, clientKey: command.forPayload(intent) },
      });
      command.acknowledged();
      setNotice('Repasse simulado reenfileirado.');
      read.retry();
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      busy.current = false;
      setPending(null);
    }
  }
  return <section className="avulso-page container">
    <Link className="button button-text" to="/backoffice/marketplace/cases">Casos de atendimento</Link>
    <header className="avulso-heading">
      <div><h1>Repasses com falha</h1><p>Reencaminhe as liquidações simuladas que esgotaram as tentativas.</p></div>
      <button className="button button-secondary" type="button" onClick={read.retry}>Atualizar fila</button>
    </header>
    {notice && <p role="status">{notice}</p>}
    <MentorError error={error} />
    {!read.data || read.error ? <RequestState error={read.error} retry={read.retry} label="as falhas de repasse" /> : (
      <>
        {!read.data.jobs.length && <p className="avulso-card">Nenhuma falha de repasse nesta página.</p>}
        <ul className="service-case-list">
          {read.data.jobs.map(job => <li className="avulso-card" key={job.orderId}>
            <h2>{mentorServices[job.serviceType]}</h2>
            <p>{job.attempts} tentativas · <time dateTime={job.failedAt}>{mentorDate(job.failedAt)}</time></p>
            <div className="avulso-actions">
              <Link className="button button-text" to={`/backoffice/marketplace/orders/${job.orderId}`}>Consultar pedido</Link>
              <button className="button button-primary" disabled={pending !== null} type="button" onClick={() => void requeue(job)}>
                {pending === job.orderId ? 'Encaminhando…' : 'Reenfileirar repasse'}
              </button>
            </div>
          </li>)}
        </ul>
        <Pagination page={page} hasMore={read.data.hasMore} label="Páginas de repasses com falha"
          change={next => setParams({ page: String(next) })} />
      </>
    )}
  </section>;
}
