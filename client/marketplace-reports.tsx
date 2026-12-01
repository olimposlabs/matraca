import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { OperatorReportDetail, ReportStatus, ReportsPage } from '../server/marketplace-conversation-contract';
import type { OperatorMarketplaceOrderReportDetail } from '../server/marketplace-order-conversation-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { Pagination } from './mentor-offers';
import { OfferDocument } from './offer-content';
import { reportCategories, reportStates } from './proposal-conversation';
import './marketplace-requests.css';

const reportPages = {
  proposal: { route: '/backoffice/marketplace/reports', title: 'Denúncias do marketplace' },
  order: { route: '/backoffice/marketplace/order-reports', title: 'Denúncias de pedidos' },
};
type ReportKind = keyof typeof reportPages;
type ReportDetailView = OperatorReportDetail | OperatorMarketplaceOrderReportDetail;

export function MarketplaceReportsPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReportQueue kind="proposal" />
    </AuthenticatedArea>
  );
}
export function MarketplaceOrderReportsPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReportQueue kind="order" />
    </AuthenticatedArea>
  );
}
function ReportQueue({ kind }: { kind: ReportKind }) {
  const { route, title } = reportPages[kind];
  const [params, setParams] = useSearchParams();
  const n = Number(params.get('page') ?? 1);
  const page = Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 1;
  const selectedStatus = params.get('status');
  const status = selectedStatus === 'resolved' || selectedStatus === 'dismissed' ? selectedStatus : 'open';
  const query = new URLSearchParams({ page: String(page), pageSize: '20', ...(kind === 'order' ? { status } : {}) });
  const request = useJourneyRead<ReportsPage>('/api' + route + '?' + query.toString());
  return (
    <section className="avulso-page container">
      <h1>{title}</h1>
      <p>Abra somente o caso necessário. A leitura do contexto denunciado é auditada.</p>
      <div className="avulso-actions">
        <Link className="button button-text" to={reportPages[kind === 'order' ? 'proposal' : 'order'].route}>
          {kind === 'order' ? 'Denúncias de propostas' : 'Denúncias de pedidos'}
        </Link>
        {kind === 'order' && <label className="request-input">
          Situação da denúncia
          <select aria-label="Situação da denúncia" value={status}
            onChange={event => setParams({ status: event.target.value })}>
            {(Object.keys(reportStates) as ReportStatus[]).map(value => (
              <option value={value} key={value}>{reportStates[value]}</option>
            ))}
          </select>
        </label>}
      </div>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="as denúncias" />
      ) : (
        <>
          <div className="offer-list">
            {request.data.reports.map((report) => (
              <article className="avulso-card" key={report.id}>
                <h2>
                  <Link to={route + '/' + report.id}>
                    {reportCategories[report.category]}
                  </Link>
                </h2>
                <p>
                  {reportStates[report.status]} · {mentorDate(report.createdAt)}
                </p>
                <Link className="button button-text" to={route + '/' + report.id}>
                  Revisar denúncia
                </Link>
              </article>
            ))}
          </div>
          {!request.data.reports.length && <p>Nenhuma denúncia nesta página.</p>}
          <Pagination
            page={page}
            hasMore={request.data.hasMore}
            label="Páginas de denúncias"
            change={(next) => setParams({ page: String(next), ...(kind === 'order' ? { status } : {}) })}
          />
        </>
      )}
    </section>
  );
}
export function MarketplaceReportDetailPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReportDetail kind="proposal" />
    </AuthenticatedArea>
  );
}
export function MarketplaceOrderReportDetailPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReportDetail kind="order" />
    </AuthenticatedArea>
  );
}
function ReportDetail({ kind }: { kind: ReportKind }) {
  const { route, title } = reportPages[kind];
  const { id } = useParams(),
    request = useJourneyRead<ReportDetailView>('/api' + route + '/' + encodeURIComponent(id ?? ''));
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to={route}>
        {title}
      </Link>
      <h1>{kind === 'order' ? 'Revisar denúncia de pedido' : 'Revisar denúncia'}</h1>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="esta denúncia" />
      ) : (
        <ReportDecision
          key={`${request.data.report.id}:${request.data.report.reportRevision}`}
          data={request.data}
          endpoint={'/api' + route}
          reload={request.retry}
        />
      )}
    </section>
  );
}
function ReportDecision({ data, endpoint, reload }: { data: ReportDetailView; endpoint: string; reload: () => void }) {
  const [reason, setReason] = useState(''),
    [hide, setHide] = useState(false),
    [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false);
  const target = data.context && 'message' in data.context ? data.context.message : null;
  const canHide = !!data.report.messageId && (!('orderId' in data.report) || target?.contentState === 'visible');
  async function decide(action: 'resolve' | 'dismiss') {
    if (pending || !reason.trim()) return;
    setPending(true);
    setError(null);
    setConflict(false);
    try {
      await apiJson(`${endpoint}/${data.report.id}/decisions`, {
        method: 'POST',
        body: {
          expectedRevision: data.report.reportRevision,
          action,
          hideMessage: action === 'resolve' && canHide && hide,
          reason: reason.trim(),
        },
      });
      reload();
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <p>
        {reportCategories[data.report.category]} · {reportStates[data.report.status]} ·{' '}
        {mentorDate(data.report.createdAt)}
      </p>
      {'orderId' in data.report && <Link className="button button-text" to={'/backoffice/marketplace/orders/' + data.report.orderId}>
        Consultar situação do pedido
      </Link>}
      {data.context ? (
        <section className="avulso-card moderation-context">
          <h2>Contexto autorizado da denúncia</h2>
          <h3>Motivo informado</h3>
          <p className="request-summary">{data.context.description}</p>
          {'messages' in data.context ? <ProposalReportContext context={data.context} /> : target && (
            <ReportMessage message={target} reported />
          )}
        </section>
      ) : (
        <p className="request-notice">
          O contexto não está disponível: o caso foi encerrado ou o conteúdo foi removido.
        </p>
      )}
      {data.decision && (
        <div className="avulso-card">
          <h2>Decisão registrada</h2>
          <p>
            {data.decision.action === 'resolve' ? 'Resolvida' : 'Encerrada sem ação'}
            {data.decision.hideMessage ? ' · Mensagem denunciada ocultada' : ''}
          </p>
          <p className="request-summary">{data.decision.reason ?? 'Motivo removido.'}</p>
          <p>{mentorDate(data.decision.createdAt)}</p>
        </div>
      )}
      {data.canDecide && (
        <form
          className="conversation-report avulso-card"
          onSubmit={(event) => {
            event.preventDefault();
            void decide('resolve');
          }}
        >
          <h2>Registrar decisão</h2>
          <label className="request-input">
            Motivo da decisão
            <textarea
              required
              maxLength={1000}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              disabled={pending}
            />
          </label>
          {canHide && (
            <label>
              <input
                type="checkbox"
                checked={hide}
                onChange={(event) => setHide(event.target.checked)}
                disabled={pending}
              />{' '}
              Ocultar somente a mensagem denunciada
            </label>
          )}
          <MentorError error={error} conflict={conflict} reload={reload} />
          <div className="avulso-actions">
            <button className="button button-primary" disabled={pending || !reason.trim()}>
              Resolver denúncia
            </button>
            <button
              className="button button-secondary"
              type="button"
              disabled={pending || !reason.trim()}
              onClick={() => void decide('dismiss')}
            >
              Encerrar sem ação
            </button>
          </div>
        </form>
      )}
    </>
  );
}

function ProposalReportContext({ context }: { context: NonNullable<OperatorReportDetail['context']> }) {
  return (
    <>
      {context.document && (
        <details>
          <summary>Condições da proposta denunciada · versão {context.proposalVersion}</summary>
          <OfferDocument document={context.document} />
        </details>
      )}
      <ol className="conversation-messages">
        {context.messages.map(message => <li key={message.id}>
          <ReportMessage message={message} reported={message.reported} />
        </li>)}
      </ol>
    </>
  );
}

function ReportMessage({ message, reported }: {
  message: NonNullable<NonNullable<OperatorMarketplaceOrderReportDetail['context']>['message']>;
  reported: boolean;
}) {
  return (
    <article className="conversation-message">
      <strong>{reported ? 'Mensagem denunciada' : 'Mensagem de contexto'} · {message.sender === 'client' ? 'Cliente deste pedido' : 'Mentor'}</strong>
      <p>{message.contentState === 'removed' ? 'Conteúdo removido.' : (message.body ?? 'Conteúdo indisponível.')}</p>
      <time dateTime={message.createdAt}>{mentorDate(message.createdAt)}</time>
    </article>
  );
}
