import { Link, useParams, useSearchParams } from 'react-router';
import type { BoardRequest } from '../server/marketplace-requests';
import { AuthenticatedArea } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorHeading, mentorDate, mentorFormats, mentorServices } from './mentor-shared';
import { Pagination } from './mentor-offers';
import { RequestClosedNotice, RequestSummary } from './request-shared';
import { offerMoney } from './offer-content';

export function MentorRequestBoardPage() {
  return (
    <AuthenticatedArea area="mentor">
      <BoardAccess />
    </AuthenticatedArea>
  );
}
function BoardAccess() {
  const request = useJourneyRead<{ capabilities: { submitProposals: boolean } }>(
    '/api/marketplace/capabilities',
  );
  if (!request.data || request.error)
    return (
      <section className="avulso-page container">
        <RequestState error={request.error} retry={request.retry} label="seu acesso ao mural" />
      </section>
    );
  return request.data.capabilities.submitProposals ? (
    <Board />
  ) : (
    <section className="avulso-page container">
      <h1>Mural de pedidos de ajuda</h1>
      <p>O mural exige um perfil de mentor aprovado e publicado.</p>
      <div className="avulso-actions">
        <Link to="/mentor/profile">Acompanhar meu perfil</Link>
        <Link to="/mentor/proposals">Minhas propostas</Link>
      </div>
    </section>
  );
}
function Board() {
  const [params, setParams] = useSearchParams();
  const filters = new URLSearchParams();
  for (const key of ['q', 'serviceType', 'language', 'format', 'page'])
    if (params.get(key)) filters.set(key, params.get(key)!);
  filters.set('pageSize', '20');
  const request = useJourneyRead<{
    requests: BoardRequest[];
    page: number;
    pageSize: number;
    hasMore: boolean;
  }>(`/api/marketplace/requests?${filters}`);
  return (
    <section className="avulso-page container">
      <MentorHeading title="Mural de pedidos de ajuda">
        Resumos autorizados por clientes. Suas propostas e conversas ficam restritas a cada negociação.
      </MentorHeading>
      <Link className="button button-secondary" to="/mentor/proposals">
        Minhas propostas
      </Link>
      <form
        className="request-toolbar"
        key={params.toString()}
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget),
            next = new URLSearchParams();
          for (const key of ['q', 'serviceType', 'language', 'format'])
            if (data.get(key)) next.set(key, String(data.get(key)).trim());
          setParams(next);
        }}
      >
        <label className="request-input">
          Buscar pedido
          <input name="q" maxLength={100} defaultValue={params.get('q') ?? ''} />
        </label>
        <label className="request-input">
          Serviço
          <select aria-label="Serviço" name="serviceType" defaultValue={params.get('serviceType') ?? ''}>
            <option value="">Todos os serviços</option>
            {Object.entries(mentorServices).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="request-input">
          Idioma
          <input name="language" maxLength={40} defaultValue={params.get('language') ?? ''} />
        </label>
        <label className="request-input">
          Formato
          <select aria-label="Formato" name="format" defaultValue={params.get('format') ?? ''}>
            <option value="">Todos os formatos</option>
            {Object.entries(mentorFormats).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button className="button button-primary" type="submit">
          Filtrar pedidos
        </button>
        <button className="button button-text" type="button" onClick={() => setParams({})}>
          Limpar filtros
        </button>
      </form>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="os pedidos do mural" />
      ) : (
        <>
          <div className="offer-list">
            {request.data.requests.length ? (
              request.data.requests.map((item) => (
                <article className="avulso-card" key={item.id}>
                  <span className="eyebrow">{mentorServices[item.serviceType]}</span>
                  <h2>
                    <Link to={`/mentor/requests/${item.id}`}>{item.summary.title}</Link>
                  </h2>
                  <p className="request-summary">{item.summary.objective}</p>
                  <p>
                    {item.summary.language} · {mentorFormats[item.summary.format]}
                  </p>
                  <p>
                    {item.summary.budgetMaxCents === null
                      ? 'Orçamento não informado'
                      : `Referência de até ${offerMoney(item.summary.budgetMaxCents)}`}
                  </p>
                  <p>Publicado até {mentorDate(item.expiresAt)}.</p>
                  <Link className="button button-text" to={`/mentor/requests/${item.id}`}>
                    Conhecer este pedido
                  </Link>
                </article>
              ))
            ) : (
              <div className="avulso-card">
                <h2>Nenhum pedido disponível nesta busca.</h2>
                <p>Você pode ampliar os filtros ou consultar suas propostas anteriores.</p>
              </div>
            )}
          </div>
          <Pagination
            page={request.data.page}
            hasMore={request.data.hasMore}
            label="Páginas do mural"
            change={(page) => {
              const next = new URLSearchParams(params);
              next.set('page', String(page));
              setParams(next);
            }}
          />
        </>
      )}
      <RequestClosedNotice />
    </section>
  );
}
export function MentorRequestDetailPage() {
  return (
    <AuthenticatedArea area="mentor">
      <BoardDetail />
    </AuthenticatedArea>
  );
}
function BoardDetail() {
  const { id } = useParams();
  const request = useJourneyRead<{ request: BoardRequest }>(
    `/api/marketplace/requests/${encodeURIComponent(id ?? '')}`,
  );
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/mentor/requests">
        Mural de pedidos de ajuda
      </Link>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="este pedido do mural" />
      ) : (
        <>
          <RequestSummary summary={request.data.request.summary} heading="h1" />
          <p>
            Resumo {request.data.request.version} · Publicado até {mentorDate(request.data.request.expiresAt)}
            .
          </p>
          <Link className="button button-primary" to={`/mentor/requests/${id}/propose`}>
            Preparar proposta
          </Link>
        </>
      )}
      <Link className="button button-text" to="/mentor/proposals">
        Minhas propostas
      </Link>
    </section>
  );
}
