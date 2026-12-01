import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { MentorProfileView, MentorQueue, MentorDecision } from '../server/mentor-profiles';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import {
  MentorError,
  MentorHeading,
  MentorHistory,
  MentorStatus,
  applicationLabels,
  mentorDate,
  mentorError,
  mentorFormats,
  mentorServices,
  reviewLabels,
} from './mentor-shared';
const operatorProfiles = '/api/backoffice/marketplace/mentor-profiles';
export function MentorReviewPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReviewQueue />
    </AuthenticatedArea>
  );
}
function ReviewQueue() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('status') ?? 'pending',
    status = Object.hasOwn(applicationLabels, raw) ? raw : 'pending';
  const n = Number(params.get('page') ?? 1),
    page = Number.isInteger(n) && n > 0 && n <= 1000 ? n : 1;
  const request = useJourneyRead<MentorQueue>(
    `${operatorProfiles}?status=${status}&page=${page}&pageSize=20`,
  );
  return (
    <section className="avulso-page container">
      <MentorHeading title="Candidaturas de mentores">
        Revise a versão enviada e registre sua decisão. Aprovação de perfil não é certificação profissional.
      </MentorHeading>
      <div className="avulso-actions">
        <Link className="button button-secondary" to="/backoffice/marketplace/curation">Curadoria do marketplace</Link>
        <Link className="button button-secondary" to="/backoffice/marketplace/reputation">Moderação de avaliações</Link>
      </div>
      <label className="mentor-queue-filter">
        Estado da candidatura
        <select
          aria-label="Estado da candidatura"
          value={status}
          onChange={(event) => setParams({ status: event.target.value })}
        >
          {Object.entries(applicationLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="as candidaturas" />
      ) : (
        <>
          {request.data.applications.length === 0 ? (
            <p className="avulso-card">Nenhuma candidatura neste estado.</p>
          ) : (
            <div className="mentor-queue">
              {request.data.applications.map((item) => (
                <Link
                  className="avulso-card mentor-queue-row"
                  to={`/backoffice/mentors/${item.mentorId}`}
                  key={item.mentorId}
                >
                  <h2>{item.displayName || 'Perfil em rascunho'}</h2>
                  <p>
                    {applicationLabels[item.applicationStatus]} · {reviewLabels[item.reviewStatus]}
                  </p>
                  <small>
                    Revisão {item.revision} · Atualizado em {mentorDate(item.updatedAt)}
                  </small>
                </Link>
              ))}
            </div>
          )}
          <nav className="practice-pagination" aria-label="Páginas de candidaturas">
            <button
              className="button button-text"
              disabled={page === 1}
              onClick={() => setParams({ status, page: String(page - 1) })}
            >
              Página anterior
            </button>
            <span>
              Página {page} · {request.data.total} candidaturas
            </span>
            <button
              className="button button-text"
              disabled={page * request.data.pageSize >= request.data.total}
              onClick={() => setParams({ status, page: String(page + 1) })}
            >
              Próxima página
            </button>
          </nav>
        </>
      )}
    </section>
  );
}
export function MentorReviewDetailPage() {
  return (
    <AuthenticatedArea area="backoffice">
      <ReviewDetail />
    </AuthenticatedArea>
  );
}
type OperatorProfile = MentorProfileView & { mentorId: string; orgId: string };
function ReviewDetail() {
  const { id } = useParams();
  const path = `${operatorProfiles}/${encodeURIComponent(id ?? '')}`;
  const request = useJourneyRead<OperatorProfile>(path);
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/backoffice/mentors">
        Voltar à fila
      </Link>
      <MentorHeading title="Revisar perfil de mentor">
        A decisão se aplica à versão exibida. Alterações concorrentes exigem uma nova leitura.
      </MentorHeading>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="a candidatura" />
      ) : (
        <ReviewForm
          key={`${request.data.profile.revision}:${request.data.application.revision}`}
          initial={request.data}
          path={path}
          reload={request.retry}
        />
      )}
    </section>
  );
}
function ReviewForm({
  initial,
  path,
  reload,
}: {
  initial: OperatorProfile;
  path: string;
  reload: () => void;
}) {
  const [data, setData] = useState(initial),
    [reason, setReason] = useState(''),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false),
    [notice, setNotice] = useState('');
  const profile = data.profile,
    draft = profile.draft,
    suspended = data.application.status === 'suspended';
  async function decide(action: MentorDecision) {
    if (pending) return;
    setPending(true);
    setError(null);
    setConflict(false);
    setNotice('');
    try {
      const result = await apiJson<MentorProfileView>(`${path}/decisions`, {
        method: 'POST',
        body: {
          expectedRevision: profile.revision,
          expectedApplicationRevision: data.application.revision,
          action,
          reason: reason.trim(),
        },
      });
      setData((current) => ({ ...current, ...result }));
      setReason('');
      setNotice('Decisão registrada.');
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <MentorStatus data={data} showPublicLink={false} />
      <article className="avulso-card mentor-review-content">
        <h2>{draft.displayName || 'Perfil sem nome profissional'}</h2>
        <p>
          Revisão do perfil: {profile.revision}
          {profile.submittedRevision !== null ? ` · Versão enviada: ${profile.submittedRevision}` : ''}
        </p>
        <p className="mentor-preserve-text">{draft.bio}</p>
        <p>
          <b>Especialidades:</b> {draft.specialties.join(', ')}
        </p>
        <p>
          <b>Idiomas:</b> {draft.languages.join(', ')}
        </p>
        <p>
          <b>Formatos:</b> {draft.formats.map((item) => mentorFormats[item]).join(', ')}
        </p>
        <p>
          <b>Áreas declaradas:</b> {draft.serviceCapabilities.map((item) => mentorServices[item]).join(', ')}
        </p>
        <h3>Experiência declarada</h3>
        <p className="mentor-preserve-text">{draft.declaredExperience || 'Não informada.'}</p>
        <section className="mentor-review-assets">
          <h3>Imagens privadas para esta análise</h3>
          {profile.reviewStatus !== 'pending' ? (
            <p>
              A leitura de imagens da candidatura fica disponível somente durante a análise da versão enviada.
            </p>
          ) : data.assets.filter(
              (asset) => asset.id === profile.avatarAssetId || profile.proofAssetIds.includes(asset.id),
            ).length === 0 ? (
            <p>Nenhuma imagem anexada. Comprovações são opcionais.</p>
          ) : (
            <ul>
              {data.assets
                .filter(
                  (asset) => asset.id === profile.avatarAssetId || profile.proofAssetIds.includes(asset.id),
                )
                .map((asset, index) => (
                  <li key={asset.id}>
                    {asset.available ? (
                      <a href={`${path}/assets/${asset.id}`} target="_blank" rel="noreferrer">
                        Abrir {asset.kind === 'avatar' ? 'foto profissional' : `comprovação ${index + 1}`}
                      </a>
                    ) : (
                      <span>Arquivo indisponível</span>
                    )}
                    {asset.expiresAt && <small>Disponível até {mentorDate(asset.expiresAt)}</small>}
                  </li>
                ))}
            </ul>
          )}
        </section>
      </article>
      <section className="avulso-card mentor-decision">
        <h2>Registrar decisão</h2>
        <label>
          Motivo da decisão
          <textarea
            aria-label="Motivo da decisão"
            rows={4}
            maxLength={1000}
            value={reason}
            disabled={pending}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        <p>
          O motivo será mostrado ao mentor e permanecerá no histórico privado. Não inclua dados de terceiros.
        </p>
        <div className="avulso-actions">
          {profile.reviewStatus === 'pending' && !suspended && (
            <>
              <button
                className="button button-primary"
                type="button"
                disabled={pending || !reason.trim()}
                onClick={() => void decide('approve')}
              >
                Aprovar perfil
              </button>
              <button
                className="button button-secondary"
                type="button"
                disabled={pending || !reason.trim()}
                onClick={() => void decide('reject')}
              >
                Solicitar correção
              </button>
            </>
          )}
          {suspended ? (
            <button
              className="button button-secondary"
              type="button"
              disabled={pending || !reason.trim()}
              onClick={() => void decide('reopen')}
            >
              Reabrir candidatura
            </button>
          ) : (
            <button
              className="button button-secondary"
              type="button"
              disabled={pending || !reason.trim()}
              onClick={() => void decide('suspend')}
            >
              Suspender mentor
            </button>
          )}
        </div>
        {suspended && <p>Reabrir exige uma nova submissão. Não republica automaticamente a versão antiga.</p>}
        <MentorError error={error} conflict={conflict} reload={reload} />
        {notice && <p role="status">{notice}</p>}
      </section>
      <MentorHistory key={`${profile.revision}:${data.application.revision}`} path={`${path}/history`} />
    </>
  );
}
