import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { OperatorReportDetail, OperatorReportsPage } from '../server/marketplace-conversation-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { Pagination } from './mentor-offers';
import { OfferDocument } from './offer-content';
import { reportCategories, reportStates } from './proposal-conversation';
import './marketplace-requests.css';

const path = '/api/backoffice/marketplace/reports';
export function MarketplaceReportsPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReportQueue />
    </AuthenticatedArea>
  );
}
function ReportQueue() {
  const [params, setParams] = useSearchParams();
  const n = Number(params.get('page') ?? 1),
    page = Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 1;
  const request = useJourneyRead<OperatorReportsPage>(`${path}?page=${page}&pageSize=20`);
  return (
    <section className="avulso-page container">
      <h1>Denúncias do marketplace</h1>
      <p>Abra somente o caso necessário. A leitura do contexto denunciado é auditada.</p>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="as denúncias" />
      ) : (
        <>
          <div className="offer-list">
            {request.data.reports.map((report) => (
              <article className="avulso-card" key={report.id}>
                <h2>
                  <Link to={`/backoffice/marketplace/reports/${report.id}`}>
                    {reportCategories[report.category]}
                  </Link>
                </h2>
                <p>
                  {reportStates[report.status]} · {mentorDate(report.createdAt)}
                </p>
                <Link className="button button-text" to={`/backoffice/marketplace/reports/${report.id}`}>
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
            change={(next) => setParams({ page: String(next) })}
          />
        </>
      )}
    </section>
  );
}
export function MarketplaceReportDetailPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReportDetail />
    </AuthenticatedArea>
  );
}
function ReportDetail() {
  const { id } = useParams(),
    request = useJourneyRead<OperatorReportDetail>(`${path}/${encodeURIComponent(id ?? '')}`);
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/backoffice/marketplace/reports">
        Denúncias do marketplace
      </Link>
      <h1>Revisar denúncia</h1>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="esta denúncia" />
      ) : (
        <ReportDecision
          key={`${request.data.report.id}:${request.data.report.reportRevision}`}
          data={request.data}
          reload={request.retry}
        />
      )}
    </section>
  );
}
function ReportDecision({ data, reload }: { data: OperatorReportDetail; reload: () => void }) {
  const [reason, setReason] = useState(''),
    [hide, setHide] = useState(false),
    [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false);
  async function decide(action: 'resolve' | 'dismiss') {
    if (pending || !reason.trim()) return;
    setPending(true);
    setError(null);
    setConflict(false);
    try {
      await apiJson(`${path}/${data.report.id}/decisions`, {
        method: 'POST',
        body: {
          expectedRevision: data.report.reportRevision,
          action,
          hideMessage: action === 'resolve' && hide,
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
      {data.context ? (
        <section className="avulso-card moderation-context">
          <h2>Contexto autorizado da denúncia</h2>
          <h3>Motivo informado</h3>
          <p className="request-summary">{data.context.description}</p>
          {data.context.document && (
            <details>
              <summary>Condições da proposta denunciada · versão {data.context.proposalVersion}</summary>
              <OfferDocument document={data.context.document} />
            </details>
          )}
          <ol className="conversation-messages">
            {data.context.messages.map((message) => (
              <li className="conversation-message" key={message.id}>
                <strong>
                  {message.reported ? 'Mensagem denunciada' : 'Mensagem de contexto'} ·{' '}
                  {message.sender === 'client' ? 'Cliente deste pedido' : 'Mentor'}
                </strong>
                <p>
                  {message.contentState === 'removed'
                    ? 'Conteúdo removido.'
                    : (message.body ?? 'Conteúdo indisponível.')}
                </p>
                <time dateTime={message.createdAt}>{mentorDate(message.createdAt)}</time>
              </li>
            ))}
          </ol>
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
          {data.report.messageId && (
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
