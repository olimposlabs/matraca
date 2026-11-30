import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { OwnOffer, OwnOfferSummary, OfferPreview } from '../server/mentor-offers';
import type { OfferDraft } from '../server/mentor-offer-schema';
import { newOfferDraft } from '../server/mentor-offer-schema';
import type { MentorProfileView } from '../server/mentor-profiles';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, MentorHeading, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { OfferDocument, offerStatusLabels } from './offer-content';
import { OfferForm } from './offer-form';

const own = '/api/marketplace/me/offers';
const offerFieldLabels: Record<string, string> = {
  title: 'Título',
  description: 'Descrição',
  objectives: 'Objetivos',
  included: 'O que está incluído',
  requiredInputs: 'O que o cliente precisa fornecer',
  excluded: 'O que não está incluído',
  language: 'Idioma',
  format: 'Formato',
  priceCents: 'Preço',
  capacity: 'Capacidade declarada',
  availableFrom: 'Disponibilidade declarada',
  'details.durationMinutes': 'Duração da aula',
  'details.maxRecordingSeconds': 'Duração máxima da gravação',
  'details.supportedMedia': 'Materiais aceitos',
  'details.deliveryHours': 'Prazo de entrega',
  'details.durationWeeks': 'Duração do programa',
  'details.meetingCount': 'Quantidade de encontros',
  'details.meetingMinutes': 'Duração dos encontros',
  'details.checkInsPerWeek': 'Contatos por semana',
  'details.responseBusinessDays': 'Prazo de resposta',
};
const offerFieldName = (path: string) => offerFieldLabels[path.replace(/\.\d+$/, '')] ?? 'Condição da oferta';

function Area({ children }: { children: ReactNode }) {
  return <AuthenticatedArea area="mentor">{children}</AuthenticatedArea>;
}
function usePermission() {
  const profile = useJourneyRead<MentorProfileView>('/api/marketplace/me/mentor-profile');
  const capabilities = useJourneyRead<{ capabilities: { publishOffers: boolean } }>(
    '/api/marketplace/capabilities',
  );
  return { profile, capabilities, allowed: capabilities.data?.capabilities.publishOffers === true };
}
function Eligibility({ allowed }: { allowed: boolean }) {
  return !allowed ? (
    <div className="offer-availability-note">
      <p>
        Para criar ou publicar ofertas, seu cadastro precisa estar aprovado e seu perfil profissional
        publicado. Você pode consultar as ofertas já registradas.
      </p>
      <Link to="/mentor/profile">Acompanhar meu perfil</Link>
    </div>
  ) : null;
}
export function MentorOffersPage() {
  return (
    <Area>
      <OffersList />
    </Area>
  );
}
function OffersList() {
  const [params, setParams] = useSearchParams();
  const parsedPage = Number(params.get('page') ?? 1);
  const page = Number.isInteger(parsedPage) && parsedPage > 0 && parsedPage <= 1000 ? parsedPage : 1;
  const status = params.get('status') ?? '';
  const filter = Object.hasOwn(offerStatusLabels, status) ? status : '';
  const request = useJourneyRead<{
    offers: OwnOfferSummary[];
    page: number;
    pageSize: number;
    total: number;
  }>(`${own}?page=${page}&pageSize=20${filter ? `&status=${filter}` : ''}`);
  const permission = usePermission();
  return (
    <section className="avulso-page container">
      <MentorHeading title="Minhas ofertas">
        Descreva seus serviços, confira as condições e escolha quando aparecem no catálogo.
      </MentorHeading>
      {permission.capabilities.error ? (
        <RequestState
          error={permission.capabilities.error}
          retry={permission.capabilities.retry}
          label="sua autorização"
        />
      ) : (
        permission.capabilities.data && <Eligibility allowed={permission.allowed} />
      )}
      <div className="avulso-actions">
        {permission.allowed && (
          <Link className="button button-primary" to="/mentor/offers/new">
            Criar oferta
          </Link>
        )}
        <Link className="button button-secondary" to="/offers">
          Conhecer o catálogo
        </Link>
      </div>
      <form className="offer-filter avulso-card" onSubmit={(event) => event.preventDefault()}>
        <label>
          Estado da oferta
          <select
            aria-label="Estado da oferta"
            value={filter}
            onChange={(event) => setParams(event.target.value ? { status: event.target.value } : {})}
          >
            <option value="">Todos os estados</option>
            {Object.entries(offerStatusLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </form>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="suas ofertas" />
      ) : (
        <>
          <div className="offer-list">
            {request.data.offers.length ? (
              request.data.offers.map((offer) => (
                <article className="avulso-card offer-card" key={offer.id}>
                  <span className="eyebrow">{mentorServices[offer.serviceType]}</span>
                  <h2>
                    <Link to={`/mentor/offers/${offer.id}`}>{offer.title || 'Oferta sem título'}</Link>
                  </h2>
                  <p>
                    {offerStatusLabels[offer.status]}
                    {offer.publishedVersion ? ` · Versão ${offer.publishedVersion}` : ''}
                  </p>
                  <p>{offer.publicVisible ? 'Visível no catálogo' : 'Fora do catálogo'}</p>
                  {offer.status === 'published' &&
                    !offer.publicVisible &&
                    offer.visibilityIssues.map((issue) => <p key={issue.code}>{issue.message}</p>)}
                  {offer.pendingChanges && offer.publishedVersion && (
                    <p>Há alterações no rascunho. A versão publicada permanece a mesma.</p>
                  )}
                </article>
              ))
            ) : (
              <div className="avulso-card">
                <h2>Nenhuma oferta neste estado.</h2>
                <p>Crie uma oferta quando seu perfil estiver aprovado ou escolha outro estado.</p>
              </div>
            )}
          </div>
          <Pagination
            page={page}
            hasMore={page * request.data.pageSize < request.data.total}
            change={(next) => setParams({ ...(filter ? { status: filter } : {}), page: String(next) })}
            label="Páginas das minhas ofertas"
          />
        </>
      )}
    </section>
  );
}
export function OfferCreatePage() {
  return (
    <Area>
      <CreateOffer />
    </Area>
  );
}
function CreateOffer() {
  const permission = usePermission(),
    navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const service = params.get('service');
  const selected = Object.hasOwn(mentorServices, service ?? '')
    ? (service as OfferDraft['serviceType'])
    : null;
  const key = useRef(crypto.randomUUID());
  useEffect(() => {
    key.current = crypto.randomUUID();
  }, [selected]);
  const profile = permission.profile.data?.published ?? null;
  const error = permission.profile.error || permission.capabilities.error;
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/mentor/offers">
        Minhas ofertas
      </Link>
      <MentorHeading title="Criar oferta">
        Escolha um serviço do seu perfil aprovado. O preço começa em branco para você definir.
      </MentorHeading>
      {error || !permission.profile.data || !permission.capabilities.data ? (
        <RequestState
          error={error}
          retry={() => {
            permission.profile.retry();
            permission.capabilities.retry();
          }}
          label="seu perfil aprovado"
        />
      ) : !permission.allowed ? (
        <Eligibility allowed={false} />
      ) : (
        <>
          <label className="offer-filter avulso-card">
            Tipo de serviço
            <select
              aria-label="Tipo de serviço"
              value={selected ?? ''}
              onChange={(event) => setParams(event.target.value ? { service: event.target.value } : {})}
            >
              <option value="">Escolha o serviço</option>
              {profile?.serviceCapabilities.map((value) => (
                <option key={value} value={value}>
                  {mentorServices[value]}
                </option>
              ))}
            </select>
          </label>
          {selected && profile?.serviceCapabilities.includes(selected) && (
            <div className="avulso-card">
              <OfferForm
                key={selected}
                initial={newOfferDraft(selected)}
                profile={profile}
                readonly={false}
                reload={() => permission.profile.retry()}
                save={async (draft, review) => {
                  const result = await apiJson<{ offer: OwnOffer }>(own, {
                    method: 'POST',
                    body: { clientKey: key.current, draft },
                  });
                  navigate(`/mentor/offers/${result.offer.id}${review ? '/preview' : ''}`, { replace: true });
                }}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}
export function OfferEditPage() {
  return (
    <Area>
      <EditOffer />
    </Area>
  );
}
function EditOffer() {
  const { id } = useParams();
  const request = useJourneyRead<{ offer: OwnOffer }>(`${own}/${encodeURIComponent(id ?? '')}`);
  const permission = usePermission();
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/mentor/offers">
        Minhas ofertas
      </Link>
      <MentorHeading title="Minha oferta">
        Salvar alterações conserva a publicação anterior. Confira a prévia para publicar uma nova versão.
      </MentorHeading>
      {!request.data || request.error || !permission.profile.data || !permission.capabilities.data ? (
        <RequestState
          error={request.error || permission.profile.error || permission.capabilities.error}
          retry={() => {
            request.retry();
            permission.profile.retry();
            permission.capabilities.retry();
          }}
          label="esta oferta"
        />
      ) : (
        <OfferEditor
          key={`${request.data.offer.id}:${request.data.offer.revision}`}
          initial={request.data.offer}
          allowed={permission.allowed}
          profile={permission.profile.data.published}
          reload={request.retry}
        />
      )}
    </section>
  );
}
function OfferEditor({
  initial,
  allowed,
  profile,
  reload,
}: {
  initial: OwnOffer;
  allowed: boolean;
  profile: MentorProfileView['published'];
  reload: () => void;
}) {
  const [offer, setOffer] = useState(initial),
    navigate = useNavigate();
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false),
    [archive, setArchive] = useState(false),
    [history, setHistory] = useState(false);
  const readonly = !allowed || offer.status === 'archived';
  async function command(action: 'pause' | 'resume' | 'archive') {
    if (pending) return;
    setPending(true);
    setError(null);
    setConflict(false);
    try {
      const result = await apiJson<{ offer: OwnOffer }>(`${own}/${offer.id}/${action}`, {
        method: 'POST',
        body: {
          expectedRevision: offer.revision,
          ...(action === 'resume' ? { policyVersion: offer.published?.document.policyVersion } : {}),
        },
      });
      setOffer(result.offer);
      setArchive(false);
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Eligibility allowed={allowed} />
      <div className="offer-state">
        <strong>{offerStatusLabels[offer.status]}</strong>
        <span>{offer.publicVisible ? 'Visível no catálogo' : 'Fora do catálogo'}</span>
        {offer.published && <span>Versão publicada: {offer.published.version}</span>}
      </div>
      {offer.visibilityIssues
        .filter((issue) => issue.code !== 'not_published')
        .map((issue) => (
          <p key={issue.code} role="status">
            {issue.message}
          </p>
        ))}
      {offer.pendingChanges && offer.published && (
        <p>Há alterações salvas no rascunho. Retomar a oferta conserva a versão publicada anterior.</p>
      )}
      {offer.publicVisible && (
        <Link className="button button-text" to={`/offers/${offer.id}`}>
          Ver oferta no catálogo
        </Link>
      )}
      <div className="avulso-card">
        <OfferForm
          key={offer.draftRevision}
          initial={offer.draft}
          profile={profile}
          readonly={readonly || pending}
          reload={reload}
          save={async (draft, review) => {
            const result = await apiJson<{ offer: OwnOffer }>(`${own}/${offer.id}`, {
              method: 'PUT',
              body: { expectedRevision: offer.revision, draft },
            });
            setOffer(result.offer);
            if (review) navigate(`/mentor/offers/${offer.id}/preview`);
          }}
        />
      </div>
      {!readonly && (
        <section className="avulso-card">
          <h2>Publicação</h2>
          <div className="avulso-actions">
            {offer.status === 'published' && (
              <button
                className="button button-secondary"
                disabled={pending}
                onClick={() => void command('pause')}
              >
                Pausar oferta
              </button>
            )}
            {offer.status === 'paused' && (
              <button
                className="button button-secondary"
                disabled={pending}
                onClick={() => void command('resume')}
              >
                Retomar versão publicada
              </button>
            )}
            <button className="button button-text" disabled={pending} onClick={() => setArchive(true)}>
              Arquivar oferta
            </button>
          </div>
          {archive && (
            <div className="offer-availability-note">
              <p>
                Arquivar encerra esta oferta. Ela não poderá ser editada nem retomada. As versões anteriores
                continuam consultáveis.
              </p>
              <div className="avulso-actions">
                <button
                  className="button button-secondary"
                  disabled={pending}
                  onClick={() => setArchive(false)}
                >
                  Cancelar arquivo
                </button>
                <button
                  className="button button-primary"
                  disabled={pending}
                  onClick={() => void command('archive')}
                >
                  Confirmar arquivo
                </button>
              </div>
            </div>
          )}
          <MentorError error={error} conflict={conflict} reload={reload} />
        </section>
      )}
      {offer.published && (
        <section className="offer-history">
          <button
            className="button button-text"
            aria-expanded={history}
            onClick={() => setHistory((value) => !value)}
          >
            {history ? 'Ocultar versões publicadas' : 'Ver versões publicadas'}
          </button>
          {history && <OfferVersions id={offer.id} />}
        </section>
      )}
    </>
  );
}
export function OfferPreviewPage() {
  return (
    <Area>
      <PreviewOffer />
    </Area>
  );
}
function PreviewOffer() {
  const { id } = useParams(),
    navigate = useNavigate();
  const request = useJourneyRead<OfferPreview>(`${own}/${encodeURIComponent(id ?? '')}/preview`);
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (request.data) heading.current?.focus();
  }, [request.data]);
  async function publish() {
    if (pending || !request.data?.publishable) return;
    setPending(true);
    setError(null);
    try {
      await apiJson(`${own}/${id}/publish`, {
        method: 'POST',
        body: { expectedRevision: request.data.expectedRevision, policyVersion: request.data.policyVersion },
      });
      navigate(`/mentor/offers/${id}`, { replace: true });
    } catch (cause) {
      setError(mentorError(cause));
      setPending(false);
    }
  }
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to={`/mentor/offers/${id}`}>
        Voltar à edição
      </Link>
      <h1 ref={heading} tabIndex={-1}>
        Confira sua oferta
      </h1>
      <p>Esta é a versão preparada pelo servidor. Confira preço, escopo e condições antes de publicar.</p>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="a prévia da oferta" />
      ) : (
        <>
          {request.data.issues.length > 0 && (
            <div className="avulso-card" role="status">
              <h2>Confira os campos pendentes</h2>
              <ul>
                {request.data.issues.map((issue, index) => (
                  <li key={`${issue.path}:${index}`}>
                    {offerFieldName(issue.path)}: {issue.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {request.data.document && <OfferDocument document={request.data.document} />}
          <MentorError error={error} />
          <div className="avulso-actions offer-preview-actions">
            {request.data.publishable && (
              <button
                className="button button-primary"
                disabled={pending || Boolean(error)}
                onClick={() => void publish()}
              >
                {pending ? 'Publicando…' : 'Publicar oferta'}
              </button>
            )}
            {error && (
              <button
                className="button button-secondary"
                onClick={() => {
                  setError(null);
                  request.retry();
                }}
              >
                Carregar nova prévia
              </button>
            )}
            <Link className="button button-secondary" to={`/mentor/offers/${id}`}>
              Voltar à edição
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
function OfferVersions({ id }: { id: string }) {
  const [page, setPage] = useState(1);
  const request = useJourneyRead<{
    versions: NonNullable<OwnOffer['published']>[];
    page: number;
    pageSize: number;
    hasMore: boolean;
  }>(`${own}/${id}/versions?page=${page}&pageSize=10`);
  return !request.data || request.error ? (
    <RequestState error={request.error} retry={request.retry} label="as versões publicadas" />
  ) : (
    <>
      {request.data.versions.map((version) => (
        <details key={version.version} className="avulso-card offer-history">
          <summary>
            Versão {version.version} · {mentorDate(version.createdAt)}
          </summary>
          <OfferDocument document={version.document} heading="h3" />
        </details>
      ))}
      <Pagination page={page} hasMore={request.data.hasMore} change={setPage} label="Versões da oferta" />
    </>
  );
}
export function Pagination({
  page,
  hasMore,
  change,
  label,
}: {
  page: number;
  hasMore: boolean;
  change: (page: number) => void;
  label: string;
}) {
  return (
    <nav className="practice-pagination" aria-label={label}>
      <button className="button button-text" disabled={page === 1} onClick={() => change(page - 1)}>
        Página anterior
      </button>
      <span>Página {page}</span>
      <button
        className="button button-text"
        disabled={!hasMore || page >= 1000}
        onClick={() => change(page + 1)}
      >
        Próxima página
      </button>
    </nav>
  );
}
