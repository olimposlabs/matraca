import { useEffect, useRef, useState } from 'react';
import { SelectionCheckoutLink } from './service-shared';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { MarketplaceProposal, ProposalPage, ProposalPreview } from '../server/marketplace-proposals';
import type { BoardRequest, OwnRequest } from '../server/marketplace-requests';
import type { MentorProfileView } from '../server/mentor-profiles';
import { newOfferDraft, type OfferDraft, type PublishedOfferDocument } from '../server/mentor-offer-schema';
import { apiJson } from './api';
import { AuthenticatedArea } from './auth';
import { ClientArea, RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { Pagination } from './mentor-offers';
import { OfferDocument, offerMoney } from './offer-content';
import { OfferForm } from './offer-form';
import { ProposalBackLink, RequestClosedNotice, RequestSummary, SelectionNotice } from './request-shared';
import { ProposalConversation, useCommandKey } from './proposal-conversation';

const proposals = '/api/marketplace/proposals';
const statusLabels = {
  submitted: 'Enviada',
  withdrawn: 'Retirada',
  expired: 'Expirada',
  outdated: 'Precisa de revisão',
  selected: 'Selecionada temporariamente',
  accepted: 'Contratada',
  not_selected: 'Outra proposta foi contratada',
};
const unavailableLabels: Record<string, string> = {
  request_changed: 'O resumo do pedido mudou. O mentor precisa revisar a proposta.',
  request_unavailable: 'O pedido não está disponível para esta ação.',
  proposal_expired: 'O prazo desta proposta terminou.',
  proposal_withdrawn: 'O mentor retirou esta proposta.',
  selection_reserved: 'Há uma seleção temporária vigente neste pedido.',
  interaction_unavailable: 'Esta interação está indisponível no momento.',
};
const unavailable = (reason: string | null) =>
  reason
    ? (unavailableLabels[reason] ?? 'Esta proposta não está disponível para seleção nas condições atuais.')
    : null;
const pageNumber = (value: string | null) => {
  const page = Number(value ?? 1);
  return Number.isInteger(page) && page >= 1 && page <= 1000 ? page : 1;
};
function draftFrom(document: PublishedOfferDocument): OfferDraft {
  const draft = newOfferDraft(document.serviceType);
  return Object.fromEntries(
    Object.keys(draft).map((key) => [key, document[key as keyof PublishedOfferDocument]]),
  ) as OfferDraft;
}
export function MentorProposalsPage() {
  return (
    <AuthenticatedArea area="mentor">
      <MyProposals />
    </AuthenticatedArea>
  );
}
function MyProposals() {
  const [params, setParams] = useSearchParams(),
    page = pageNumber(params.get('page'));
  const request = useJourneyRead<ProposalPage>(`/api/marketplace/me/proposals?page=${page}&pageSize=20`);
  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div>
          <h1>Minhas propostas</h1>
          <p>Condições enviadas e conversas privadas, inclusive depois que o pedido sai do mural.</p>
        </div>
        <Link to="/mentor/requests">Mural de pedidos de ajuda</Link>
      </header>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="suas propostas" />
      ) : (
        <>
          <div className="offer-list">
            {request.data.proposals.map((proposal) => (
              <ProposalCard key={proposal.id} proposal={proposal} mentor />
            ))}
          </div>
          {!request.data.proposals.length && <p className="avulso-card">Você ainda não enviou propostas.</p>}
          <Pagination
            page={page}
            hasMore={request.data.hasMore}
            change={(next) => setParams({ page: String(next) })}
            label="Páginas das minhas propostas"
          />
        </>
      )}
    </section>
  );
}
function ProposalCard({ proposal, mentor = false }: { proposal: MarketplaceProposal; mentor?: boolean }) {
  return (
    <article className="avulso-card proposal-card">
      <span className="eyebrow">{mentorServices[proposal.document.serviceType]}</span>
      <h2>{mentor ? (proposal.requestTitle ?? 'Pedido de ajuda') : proposal.mentor.displayName}</h2>
      <h3>{proposal.document.title}</h3>
      <p className="offer-price">{offerMoney(proposal.document.priceCents)}</p>
      <p>
        {statusLabels[proposal.status]} · Versão {proposal.version} · Resumo respondido{' '}
        {proposal.requestVersion}
      </p>
      <p>Válida até {mentorDate(proposal.validUntil)}.</p>
      <p>
        {proposal.document.language} · {proposal.document.format === 'online' ? 'On-line' : 'Presencial'}
      </p>
      {proposal.unavailableReason && <p>{unavailable(proposal.unavailableReason)}</p>}
      <Link className="button button-primary" to={`/${mentor ? 'mentor' : 'app'}/proposals/${proposal.id}`}>
        Ver condições e conversar
      </Link>
    </article>
  );
}
export function RequestProposalsPage() {
  return (
    <ClientArea>
      <Comparison />
    </ClientArea>
  );
}
function Comparison() {
  const { id } = useParams(),
    [params, setParams] = useSearchParams(),
    page = pageNumber(params.get('page'));
  const request = useJourneyRead<OwnRequest>(`/api/marketplace/me/requests/${encodeURIComponent(id ?? '')}`);
  const list = useJourneyRead<ProposalPage>(
    `/api/marketplace/me/requests/${encodeURIComponent(id ?? '')}/proposals?page=${page}&pageSize=20`,
  );
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to={`/app/requests/${id}`}>
        Meu pedido de ajuda
      </Link>
      <h1>Compare as propostas</h1>
      <p>Confira o escopo completo, a versão respondida e a validade antes de escolher.</p>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="seu pedido" />
      ) : (
        <>
          <h2>{request.data.draft.title || 'Pedido de ajuda'}</h2>
          <SelectionNotice selection={request.data.selection} />
          {request.data.selection?.status === 'reserved' && (
            <Link to={`/app/requests/${id}`}>Gerenciar seleção</Link>
          )}
        </>
      )}
      {!list.data || list.error ? (
        <RequestState error={list.error} retry={list.retry} label="as propostas deste pedido" />
      ) : (
        <>
          <div className="request-comparison">
            {list.data.proposals.map((proposal) => (
              <ProposalCard key={proposal.id} proposal={proposal} />
            ))}
          </div>
          {!list.data.proposals.length && (
            <p className="avulso-card">
              Ainda não há propostas neste pedido. Mantenha um resumo claro e confira o estado da publicação.
            </p>
          )}
          <Pagination
            page={page}
            hasMore={list.data.hasMore}
            change={(next) => setParams({ page: String(next) })}
            label="Páginas das propostas"
          />
        </>
      )}
      <RequestClosedNotice />
    </section>
  );
}
export function ProposalComposePage({ revising = false }: { revising?: boolean }) {
  return (
    <AuthenticatedArea area="mentor">
      <ComposeLoader revising={revising} />
    </AuthenticatedArea>
  );
}
function ComposeLoader({ revising }: { revising: boolean }) {
  const { id } = useParams();
  return revising ? <ExistingComposition id={id ?? ''} /> : <CompositionRequest requestId={id ?? ''} />;
}
function ExistingComposition({ id }: { id: string }) {
  const request = useJourneyRead<{ proposal: MarketplaceProposal }>(`${proposals}/${encodeURIComponent(id)}`);
  if (!request.data || request.error)
    return (
      <section className="avulso-page container">
        <RequestState error={request.error} retry={request.retry} label="a proposta" />
      </section>
    );
  if (!request.data.proposal.canRevise)
    return (
      <section className="avulso-page container">
        <h1>Revisão indisponível</h1>
        <p>Esta proposta não permite alterações nas condições atuais.</p>
        <Link to={`/mentor/proposals/${id}`}>Voltar à proposta</Link>
      </section>
    );
  return <CompositionRequest requestId={request.data.proposal.requestId} proposal={request.data.proposal} />;
}
function CompositionRequest({ requestId, proposal }: { requestId: string; proposal?: MarketplaceProposal }) {
  const board = useJourneyRead<{ request: BoardRequest }>(
    `/api/marketplace/requests/${encodeURIComponent(requestId)}`,
  );
  const profile = useJourneyRead<MentorProfileView>('/api/marketplace/me/mentor-profile');
  return (
    <section className="avulso-page container">
      <Link
        className="button button-text"
        to={proposal ? `/mentor/proposals/${proposal.id}` : `/mentor/requests/${requestId}`}
      >
        Voltar ao contexto
      </Link>
      <h1>{proposal ? 'Revisar proposta' : 'Preparar proposta'}</h1>
      {!board.data || board.error || !profile.data ? (
        <RequestState
          error={board.error || profile.error}
          retry={() => {
            board.retry();
            profile.retry();
          }}
          label="o pedido e seu perfil aprovado"
        />
      ) : (
        <ProposalComposer
          key={requestId}
          initial={board.data.request}
          profile={profile.data}
          proposal={proposal}
        />
      )}
    </section>
  );
}
function ProposalComposer({
  initial,
  profile,
  proposal,
}: {
  initial: BoardRequest;
  profile: MentorProfileView;
  proposal?: MarketplaceProposal;
}) {
  const [request, setRequest] = useState(initial),
    [preview, setPreview] = useState<ProposalPreview | null>(null);
  const [draft, setDraft] = useState<OfferDraft>(() => {
    if (proposal) return draftFrom(proposal.document);
    const value = newOfferDraft(initial.serviceType);
    value.language = initial.summary.language;
    if (value.serviceType !== 'human_review') value.format = initial.summary.format;
    return value;
  });
  const [hours, setHours] = useState(48),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState(''),
    navigate = useNavigate(),
    key = useCommandKey();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (preview) heading.current?.focus();
  }, [preview]);
  async function reloadRequest() {
    setPending(true);
    setError(null);
    try {
      const result = await apiJson<{ request: BoardRequest }>(`/api/marketplace/requests/${request.id}`);
      setRequest(result.request);
      setPreview(null);
      setNotice('Pedido atualizado. Confira o resumo e revise sua composição antes de enviar.');
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      setPending(false);
    }
  }
  async function send() {
    if (!preview || pending) return;
    setPending(true);
    setError(null);
    const payload = {
      expectedRequestVersion: preview.requestVersion,
      draft,
      validForHours: preview.validForHours,
      policyVersion: preview.policyVersion,
    };
    try {
      const result = await apiJson<{ proposal: MarketplaceProposal }>(
        proposal ? `${proposals}/${proposal.id}` : `/api/marketplace/requests/${request.id}/proposals`,
        {
          method: proposal ? 'PUT' : 'POST',
          body: proposal
            ? { ...payload, expectedRevision: proposal.revision }
            : { ...payload, clientKey: key.forPayload(payload) },
        },
      );
      key.acknowledged();
      navigate(`/mentor/proposals/${result.proposal.id}`, { replace: true });
    } catch (cause) {
      setError(mentorError(cause));
      setPending(false);
    }
  }
  return (
    <div className="proposal-composition">
      <RequestSummary summary={request.summary} />
      <p>
        Respondendo ao resumo {request.version}. Publicado até {mentorDate(request.expiresAt)}.
      </p>
      {notice && <p role="status">{notice}</p>}
      {preview ? (
        <>
          <h2 ref={heading} tabIndex={-1}>
            Confira a proposta antes de enviar
          </h2>
          <OfferDocument document={preview.document} availabilityNote="terms" />
          <p>
            A validade solicitada é de {preview.validForHours} horas após o envio, limitada pelo prazo do
            pedido. O horário final será confirmado pelo servidor.
          </p>
          <MentorError error={error} />
          <div className="avulso-actions">
            <button
              className="button button-primary"
              disabled={pending || Boolean(error)}
              onClick={() => void send()}
            >
              {proposal ? 'Atualizar proposta' : 'Enviar proposta'}
            </button>
            <button
              className="button button-secondary"
              disabled={pending}
              onClick={() => {
                setPreview(null);
                setError(null);
              }}
            >
              Voltar à composição
            </button>
            {error && (
              <button
                className="button button-secondary"
                disabled={pending}
                onClick={() => void reloadRequest()}
              >
                Carregar pedido atual e revisar novamente
              </button>
            )}
          </div>
          {error && proposal && (
            <button className="button button-text" onClick={() => window.location.reload()}>
              Recarregar e descartar esta composição
            </button>
          )}
        </>
      ) : (
        <div className="avulso-card">
          <OfferForm
            mode="proposal"
            initial={draft}
            profile={profile.published}
            readonly={pending}
            reload={() => void reloadRequest()}
            extraFields={
              <label className="request-input">
                Validade da proposta em horas
                <input
                  aria-label="Validade da proposta em horas"
                  type="number"
                  min={1}
                  max={720}
                  step={1}
                  value={hours}
                  onChange={(event) => setHours(Number(event.target.value))}
                />
                <small>Entre 1 e 720 horas, limitada pelo prazo do pedido.</small>
              </label>
            }
            save={async (composed) => {
              const result = await apiJson<ProposalPreview>(
                `/api/marketplace/requests/${request.id}/proposals/preview`,
                {
                  method: 'POST',
                  body: { expectedRequestVersion: request.version, draft: composed, validForHours: hours },
                },
              );
              setDraft(composed);
              setPreview(result);
              setError(null);
            }}
          />
        </div>
      )}
    </div>
  );
}
export function MarketplaceProposalPage({ mentor = false }: { mentor?: boolean }) {
  return mentor ? (
    <AuthenticatedArea area="mentor">
      <ProposalDetail />
    </AuthenticatedArea>
  ) : (
    <ClientArea>
      <ProposalDetail />
    </ClientArea>
  );
}
function ProposalDetail() {
  const { id } = useParams(),
    request = useJourneyRead<{ proposal: MarketplaceProposal }>(
      `${proposals}/${encodeURIComponent(id ?? '')}`,
    );
  const [cached, setCached] = useState<MarketplaceProposal | null>(null),
    [history, setHistory] = useState(false);
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [confirmWithdraw, setConfirmWithdraw] = useState(false);
  useEffect(() => {
    if (request.data) setCached(request.data.proposal);
  }, [request.data]);
  const proposal = request.data?.proposal ?? (cached?.id === id ? cached : null);
  async function withdraw() {
    if (!proposal || pending) return;
    setPending(true);
    setError(null);
    try {
      await apiJson(`${proposals}/${proposal.id}/withdraw`, {
        method: 'POST',
        body: { expectedRevision: proposal.revision },
      });
      setConfirmWithdraw(false);
      request.retry();
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="avulso-page container">
      {!proposal || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="esta proposta privada" />
      ) : (
        <>
          <ProposalBackLink requestId={proposal.requestId} mentor={proposal.viewer === 'mentor'} />
          <h1>Proposta privada</h1>
          <p>
            {proposal.requestTitle ?? 'Pedido de ajuda'} · {statusLabels[proposal.status]}
          </p>
          <p>
            {proposal.mentor.displayName} · Versão {proposal.version} · Resumo respondido{' '}
            {proposal.requestVersion}
          </p>
          <p>Válida até {mentorDate(proposal.validUntil)} (horário de São Paulo).</p>
          <OfferDocument document={proposal.document} availabilityNote="terms" />
          {proposal.unavailableReason && (
            <p className="request-notice">{unavailable(proposal.unavailableReason)}</p>
          )}
          {proposal.viewer === 'client' ? (
            <ClientSelection proposal={proposal} refresh={request.retry} />
          ) : (
            <>
              <SelectionNotice selection={proposal.selection} />
              <div className="avulso-actions">
                {proposal.canRevise && (
                  <Link className="button button-primary" to={`/mentor/proposals/${proposal.id}/revise`}>
                    Revisar proposta
                  </Link>
                )}
                {proposal.canWithdraw && (
                  <button
                    className="button button-secondary"
                    disabled={pending}
                    onClick={() => setConfirmWithdraw(true)}
                  >
                    Retirar proposta
                  </button>
                )}
              </div>
              {confirmWithdraw && (
                <div className="request-notice">
                  <p>Retirar impede novas seleções desta proposta e conserva seu histórico.</p>
                  <button
                    className="button button-primary"
                    disabled={pending}
                    onClick={() => void withdraw()}
                  >
                    Confirmar retirada
                  </button>
                  <button
                    className="button button-text"
                    disabled={pending}
                    onClick={() => setConfirmWithdraw(false)}
                  >
                    Voltar sem retirar
                  </button>
                </div>
              )}
            </>
          )}
          <MentorError error={error} />
          <button
            className="button button-text"
            aria-expanded={history}
            onClick={() => setHistory((value) => !value)}
          >
            Versões desta proposta
          </button>
          {history && <ProposalVersions id={proposal.id} />}
          <ProposalConversation
            proposalId={proposal.id}
            version={proposal.version}
            refreshProposal={request.retry}
          />
        </>
      )}
    </section>
  );
}
function ClientSelection({ proposal, refresh }: { proposal: MarketplaceProposal; refresh: () => void }) {
  const path = `/api/marketplace/me/requests/${proposal.requestId}`;
  const request = useJourneyRead<OwnRequest>(path),
    key = useCommandKey();
  const [confirmedVersion, setConfirmedVersion] = useState<string | null>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const currentVersion = `${proposal.id}:${proposal.version}:${proposal.revision}:${request.data?.revision ?? 'loading'}`;
  const confirmed = confirmedVersion === currentVersion;
  async function select() {
    if (!request.data || !confirmed || pending) return;
    const payload = {
      expectedRequestRevision: request.data.revision,
      proposalId: proposal.id,
      expectedProposalRevision: proposal.revision,
      proposalVersion: proposal.version,
    };
    setPending(true);
    setError(null);
    try {
      await apiJson(`${path}/select`, {
        method: 'POST',
        body: { ...payload, clientKey: key.forPayload(payload) },
      });
      key.acknowledged();
      setConfirmedVersion(null);
      request.retry();
      refresh();
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="avulso-card request-card">
      <h2>Sua escolha temporária</h2>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="o estado da escolha" />
      ) : (
        <>
          <SelectionNotice selection={request.data.selection} />
          {request.data.selection?.status === 'converted' ? null : request.data.selection?.status ===
            'reserved' ? (
            <div className="avulso-actions">
              <Link to={`/app/requests/${proposal.requestId}`}>Gerenciar seleção</Link>
              {request.data.selection.proposalId === proposal.id && (
                <SelectionCheckoutLink
                  serviceType={proposal.document.serviceType}
                  source={{
                    kind: 'selection',
                    requestId: proposal.requestId,
                    requestRevision: request.data.revision,
                    selectionId: request.data.selection.id,
                    proposalId: request.data.selection.proposalId,
                    proposalVersion: request.data.selection.proposalVersion,
                  }}
                />
              )}
            </div>
          ) : proposal.eligibleForSelection ? (
            <>
              <p>
                Você pode reservar uma escolha por até 15 minutos, limitada à validade da proposta e do
                pedido. Isso não cria contratação nem pagamento.
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmedVersion(event.target.checked ? currentVersion : null)}
                />{' '}
                Conferi o escopo, o preço e a validade desta versão
              </label>
              <div className="avulso-actions">
                <button
                  className="button button-primary"
                  disabled={pending || !confirmed || Boolean(error)}
                  onClick={() => void select()}
                >
                  Selecionar por até 15 minutos
                </button>
              </div>
            </>
          ) : (
            <p>A seleção desta proposta está indisponível nas condições atuais.</p>
          )}
        </>
      )}
      <MentorError error={error} />
      <button
        className="button button-text"
        onClick={() => {
          setError(null);
          setConfirmedVersion(null);
          request.retry();
          refresh();
        }}
      >
        Atualizar estado da escolha
      </button>
    </section>
  );
}
function ProposalVersions({ id }: { id: string }) {
  const [page, setPage] = useState(1);
  const request = useJourneyRead<{
    versions: {
      version: number;
      requestVersion: number;
      document: PublishedOfferDocument;
      validUntil: string;
    }[];
    page: number;
    pageSize: number;
    hasMore: boolean;
  }>(`${proposals}/${id}/versions?page=${page}&pageSize=10`);
  return !request.data || request.error ? (
    <RequestState error={request.error} retry={request.retry} label="as versões da proposta" />
  ) : (
    <>
      {request.data.versions.map((version) => (
        <details className="avulso-card request-card" key={version.version}>
          <summary>
            Versão {version.version} · Resumo {version.requestVersion}
          </summary>
          <OfferDocument document={version.document} heading="h3" />
          <p>Validade original: {mentorDate(version.validUntil)}</p>
        </details>
      ))}
      <Pagination page={page} hasMore={request.data.hasMore} change={setPage} label="Versões da proposta" />
    </>
  );
}
