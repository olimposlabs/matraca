import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { OwnRequest, OwnRequestSummary, RequestPreview } from '../server/marketplace-requests';
import { newRequestDraft, type RequestDraft } from '../server/marketplace-request-schema';
import { ApiError, apiJson } from './api';
import { ClientArea, RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { Pagination } from './mentor-offers';
import { HelpRequestForm } from './request-form';
import { RequestClosedNotice, RequestSummary, SelectionNotice, requestStates } from './request-shared';

const own = '/api/marketplace/me/requests';
export function HelpRequestsPage() {
  return (
    <ClientArea>
      <RequestsList />
    </ClientArea>
  );
}
function RequestsList() {
  const [params, setParams] = useSearchParams();
  const n = Number(params.get('page') ?? 1),
    page = Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 1;
  const request = useJourneyRead<{
    requests: OwnRequestSummary[];
    page: number;
    pageSize: number;
    hasMore: boolean;
  }>(`${own}?page=${page}&pageSize=20`);
  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div>
          <span className="eyebrow">AJUDA PARA SUA PRÓXIMA FALA</span>
          <h1>Meus pedidos de ajuda</h1>
          <p>Prepare um resumo para mentores aprovados e compare propostas em privado.</p>
        </div>
        <Link className="button button-primary" to="/app/requests/new">
          Criar pedido de ajuda
        </Link>
      </header>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="seus pedidos de ajuda" />
      ) : (
        <>
          <div className="offer-list">
            {request.data.requests.length ? (
              request.data.requests.map((item) => (
                <article className="avulso-card" key={item.id}>
                  <span className="eyebrow">{mentorServices[item.serviceType]}</span>
                  <h2>
                    <Link to={`/app/requests/${item.id}`}>{item.title || 'Pedido sem título'}</Link>
                  </h2>
                  <p>
                    {requestStates[item.effectiveStatus]}
                    {item.publishedVersion ? ` · Resumo ${item.publishedVersion}` : ''}
                  </p>
                  {item.expiresAt && <p>Prazo da publicação: {mentorDate(item.expiresAt)}.</p>}
                  {item.pendingChanges && item.publishedVersion && (
                    <p>Há alterações no resumo aguardando publicação.</p>
                  )}
                  <Link className="button button-text" to={`/app/requests/${item.id}/proposals`}>
                    Ver propostas
                  </Link>
                </article>
              ))
            ) : (
              <div className="avulso-card">
                <h2>Qual ajuda faria sentido agora?</h2>
                <p>Comece pelo objetivo. Suas anotações privadas ficam separadas do resumo para mentores.</p>
              </div>
            )}
          </div>
          <Pagination
            page={page}
            hasMore={request.data.hasMore}
            change={(next) => setParams({ page: String(next) })}
            label="Páginas dos pedidos de ajuda"
          />
        </>
      )}
      <RequestClosedNotice />
    </section>
  );
}
export function HelpRequestCreatePage() {
  return (
    <ClientArea>
      <CreateRequest />
    </ClientArea>
  );
}
function CreateRequest() {
  const [params, setParams] = useSearchParams(),
    navigate = useNavigate();
  const value = params.get('service'),
    service = value && Object.hasOwn(mentorServices, value) ? (value as RequestDraft['serviceType']) : null;
  const key = useRef(crypto.randomUUID());
  useEffect(() => {
    key.current = crypto.randomUUID();
  }, [service]);
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/app/requests">
        Meus pedidos de ajuda
      </Link>
      <h1>Criar pedido de ajuda</h1>
      <label className="request-input avulso-card">
        Serviço desejado
        <select
          aria-label="Serviço desejado"
          value={service ?? ''}
          onChange={(event) => setParams(event.target.value ? { service: event.target.value } : {})}
        >
          <option value="">Escolha o serviço</option>
          {Object.entries(mentorServices).map(([type, label]) => (
            <option key={type} value={type}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {service && (
        <div className="avulso-card request-card">
          <HelpRequestForm
            key={service}
            initial={newRequestDraft(service)}
            readonly={false}
            reload={() => window.location.reload()}
            save={async (draft, preview) => {
              const result = await apiJson<OwnRequest>(own, {
                method: 'POST',
                body: { clientKey: key.current, draft },
              });
              navigate(`/app/requests/${result.id}${preview ? '/preview' : ''}`, { replace: true });
            }}
          />
        </div>
      )}
    </section>
  );
}
export function HelpRequestEditPage() {
  return (
    <ClientArea>
      <EditRequest />
    </ClientArea>
  );
}
function EditRequest() {
  const { id } = useParams();
  const request = useJourneyRead<OwnRequest>(`${own}/${encodeURIComponent(id ?? '')}`);
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/app/requests">
        Meus pedidos de ajuda
      </Link>
      <h1>Meu pedido de ajuda</h1>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="este pedido" />
      ) : (
        <RequestEditor
          key={`${request.data.id}:${request.data.revision}`}
          initial={request.data}
          reload={request.retry}
        />
      )}
    </section>
  );
}
function RequestEditor({ initial, reload }: { initial: OwnRequest; reload: () => void }) {
  const [request, setRequest] = useState(initial),
    navigate = useNavigate();
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false),
    [cancel, setCancel] = useState(false);
  const state = request.effectiveStatus,
    readonly = state === 'cancelled' || state === 'selection_reserved' || state === 'contracted';
  async function command(action: 'pause' | 'resume' | 'cancel' | 'release-selection') {
    if (pending) return;
    setPending(true);
    setError(null);
    setConflict(false);
    try {
      if (action === 'release-selection') {
        await apiJson(`${own}/${request.id}/release-selection`, {
          method: 'POST',
          body: { expectedRequestRevision: request.revision, selectionId: request.selection?.id },
        });
        reload();
      } else {
        const result = await apiJson<OwnRequest>(`${own}/${request.id}/${action}`, {
          method: 'POST',
          body: { expectedRevision: request.revision },
        });
        setRequest(result);
        setCancel(false);
      }
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <div className="request-state">
        <strong>{requestStates[state]}</strong>
        {request.published && <span>Resumo publicado: {request.published.version}</span>}
      </div>
      {request.expiresAt && (
        <p>Prazo da publicação: {mentorDate(request.expiresAt)} (horário de São Paulo).</p>
      )}
      {request.pendingChanges && request.published && (
        <p>O mural continua mostrando o resumo publicado. Confira a prévia para publicar as alterações.</p>
      )}
      <div className="avulso-actions">
        <Link className="button button-primary" to={`/app/requests/${request.id}/proposals`}>
          Comparar propostas
        </Link>
      </div>
      <SelectionNotice
        selection={request.selection}
        pending={pending}
        release={() => void command('release-selection')}
      />
      <div className="avulso-card request-card">
        <HelpRequestForm
          key={request.draftRevision}
          initial={request.draft}
          readonly={readonly || pending}
          reload={reload}
          save={async (draft, preview) => {
            const result = await apiJson<OwnRequest>(`${own}/${request.id}`, {
              method: 'PUT',
              body: { expectedRevision: request.revision, draft },
            });
            setRequest(result);
            if (preview) navigate(`/app/requests/${request.id}/preview`);
          }}
        />
      </div>
      {!readonly && (
        <section className="avulso-card request-card">
          <h2>Publicação no mural</h2>
          <div className="avulso-actions">
            {state === 'open' && (
              <button
                className="button button-secondary"
                disabled={pending}
                onClick={() => void command('pause')}
              >
                Pausar pedido
              </button>
            )}
            {state === 'paused' && (
              <button
                className="button button-secondary"
                disabled={pending}
                onClick={() => void command('resume')}
              >
                Retomar pedido
              </button>
            )}
            <button className="button button-text" disabled={pending} onClick={() => setCancel(true)}>
              Encerrar pedido
            </button>
          </div>
          {state === 'expired' && (
            <p>Para abrir uma nova janela, salve e confira o resumo antes de republicar.</p>
          )}
          {cancel && (
            <div className="request-notice">
              <p>
                Encerrar este pedido impede novas propostas e envios. O histórico privado continua
                consultável; este pedido não poderá ser reaberto.
              </p>
              <div className="avulso-actions">
                <button
                  className="button button-secondary"
                  disabled={pending}
                  onClick={() => setCancel(false)}
                >
                  Voltar sem encerrar
                </button>
                <button
                  className="button button-primary"
                  disabled={pending}
                  onClick={() => void command('cancel')}
                >
                  Confirmar encerramento
                </button>
              </div>
            </div>
          )}
        </section>
      )}
      <MentorError error={error} conflict={conflict} reload={reload} />
      {request.published && (
        <details className="avulso-card request-card">
          <summary>Ver resumo publicado</summary>
          <RequestSummary summary={request.published.summary} />
        </details>
      )}
    </>
  );
}
export function HelpRequestPreviewPage() {
  return (
    <ClientArea>
      <PreviewRequest />
    </ClientArea>
  );
}
function PreviewRequest() {
  const { id } = useParams(),
    navigate = useNavigate();
  const request = useJourneyRead<RequestPreview>(`${own}/${encodeURIComponent(id ?? '')}/preview`);
  const [confirmed, setConfirmed] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (request.data) title.current?.focus();
  }, [request.data]);
  async function publish() {
    if (!request.data?.publishable || !confirmed || pending) return;
    setPending(true);
    setError(null);
    try {
      await apiJson(`${own}/${id}/publish`, {
        method: 'POST',
        body: { expectedRevision: request.data.expectedRevision, previewConfirmed: true },
      });
      navigate(`/app/requests/${id}`, { replace: true });
    } catch (cause) {
      setError(mentorError(cause));
      setPending(false);
    }
  }
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to={`/app/requests/${id}`}>
        Voltar ao pedido
      </Link>
      <h1 ref={title} tabIndex={-1}>
        Confira o resumo para mentores
      </h1>
      <p>
        Somente este resumo aparece no mural de mentores aprovados. Suas anotações privadas ficam fora dele.
      </p>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="a prévia do pedido" />
      ) : (
        <>
          {request.data.issues.length > 0 && (
            <div className="avulso-card" role="status">
              <h2>Complete o resumo antes de publicar</h2>
              <ul>
                {request.data.issues.map((issue, index) => (
                  <li key={index}>{issue.message}</li>
                ))}
              </ul>
            </div>
          )}
          {request.data.summary && <RequestSummary summary={request.data.summary} />}
          {request.data.proposedExpiresAt && (
            <p>
              Prazo previsto desta publicação: {mentorDate(request.data.proposedExpiresAt)}. O servidor
              confirma o prazo ao publicar.
            </p>
          )}
          {request.data.publishable && (
            <div className="request-form request-card">
              <label className="request-checkbox">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                Conferi o resumo e autorizo sua publicação para mentores aprovados
              </label>
              <button
                className="button button-primary"
                disabled={!confirmed || pending || Boolean(error)}
                onClick={() => void publish()}
              >
                Publicar pedido de ajuda
              </button>
            </div>
          )}
          <MentorError error={error} />
          {error && (
            <button
              className="button button-secondary"
              onClick={() => {
                setConfirmed(false);
                setError(null);
                request.retry();
              }}
            >
              Carregar nova prévia
            </button>
          )}
        </>
      )}
    </section>
  );
}
