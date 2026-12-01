import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import type { ReportCategory } from '../server/marketplace-conversation-contract';
import {
  MARKETPLACE_REPUTATION_TEXT_LIMIT, type MarketplaceOrderReputationView, type MarketplaceReputationContent,
  type MarketplaceReputationModeration, type MarketplaceReputationModerationAction, type MarketplaceReputationReportsPage,
  type PublicMarketplaceReputation,
} from '../server/marketplace-reputation-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea, useAuth } from './auth';
import { RequestState, useVisibleJourneyRead } from './avulso-journey';
import { Pagination } from './mentor-offers';
import { MentorError, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { reportCategories, useCommandKey } from './proposal-conversation';
import './marketplace-reputation.css';

const labels = { write: 'Publicar avaliação', reply: 'Publicar resposta', report: 'Enviar denúncia' };
const textLabels = { write: 'Comentário público (opcional)', reply: 'Resposta pública', report: 'O que a operação deve verificar?' };
const limit = MARKETPLACE_REPUTATION_TEXT_LIMIT;
type Mode = keyof typeof labels;

export function MarketplaceOrderReputation({ orderId, refreshRevision = 0 }: { orderId: string; refreshRevision?: number }) {
  const path = `/api/marketplace/orders/${encodeURIComponent(orderId)}/reputation`;
  const { data, error, status, retry } = useVisibleJourneyRead<MarketplaceOrderReputationView>(path);
  const [draft, setDraft] = useState<{ mode: Mode; revision: number; rating: string; text: string; category: ReportCategory } | null>(null);
  const [pending, setPending] = useState(false), busy = useRef(false), observedRefresh = useRef(refreshRevision);
  const [message, setMessage] = useState(''), [failure, setFailure] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const command = useCommandKey();
  const review = data?.review;
  const revision = review?.revision ?? 0;
  useEffect(() => {
    if (observedRefresh.current === refreshRevision) return;
    observedRefresh.current = refreshRevision;
    retry();
  }, [refreshRevision, retry]);

  function start(mode: Mode) {
    setFailure(null);
    setMessage('');
    setConflict(false);
    setDraft({ mode, revision, rating: review?.rating?.toString() ?? '',
      text: (mode === 'write' ? review?.comment : mode === 'reply' ? review?.reply : null) ?? '', category: 'privacy' });
  }
  const allowed = !!data && (draft?.mode === 'write' ? data.canReview : draft?.mode === 'reply' ? data.canReply : data.canReport);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || !draft || !allowed || draft.revision !== revision) return;
    const { mode, text, rating, category } = draft;
    const payload = { expectedRevision: revision, ...(mode === 'write' ? { rating: Number(rating), comment: text.trim() || null }
      : mode === 'reply' ? { reply: text.trim() } : { category, description: text.trim() }) };
    busy.current = true;
    setPending(true);
    setFailure(null);
    setConflict(false);
    try {
      const destination = mode === 'write' ? path : path + (mode === 'reply' ? '/reply' : '/reports');
      await apiJson(destination, { method: mode === 'report' ? 'POST' : 'PUT', body: { ...payload, clientKey: command.forPayload([mode, payload]) } });
      command.acknowledged();
      setDraft(null);
      setMessage(mode === 'report' ? 'Denúncia enviada para análise.' : mode === 'reply' ? 'Resposta salva.' : 'Avaliação salva.');
      retry();
    } catch (cause) {
      setFailure(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  if (status === 404 || (!data && !error && !draft)) return null;
  if (data && !review && !data.canReview && !draft && !message) return null;
  return (
    <section className="avulso-card marketplace-reputation-section" aria-label="Avaliação do atendimento">
      <h2>Avaliação do atendimento</h2>
      {message && <p role="status">{message}</p>}
      {error && <RequestState error={error} retry={retry} label="a avaliação deste atendimento" />}
      {review && <>
        <ReviewText rating={review.rating} comment={review.comment} reply={review.reply} />
        {review.hidden && <p>Esta avaliação está oculta no perfil público por decisão da moderação.</p>}
        {review.replyHidden && <p>A resposta está oculta por decisão da moderação.</p>}
      </>}
      <div className="avulso-actions">
        {data?.canReview && <button type="button" className="button button-secondary" disabled={pending}
          onClick={() => start('write')}>{review ? 'Editar avaliação' : 'Avaliar atendimento'}</button>}
        {data?.canReply && <button type="button" className="button button-secondary" disabled={pending}
          onClick={() => start('reply')}>{review?.reply ? 'Editar resposta' : 'Responder à avaliação'}</button>}
        {data?.canReport && <button type="button" className="button button-text" disabled={pending}
          onClick={() => start('report')}>{data.viewer === 'client' ? 'Denunciar resposta' : 'Denunciar avaliação'}</button>}
      </div>
      {draft && <form className="marketplace-reputation-form" onSubmit={submit}>
        {draft.mode === 'write' && <label>Nota do atendimento
          <select aria-label="Nota do atendimento" required value={draft.rating} disabled={pending}
            onChange={(event) => setDraft({ ...draft, rating: event.target.value })}>
            <option value="">Selecione uma nota</option>
            {[1, 2, 3, 4, 5].map(rating => <option key={rating} value={rating}>{rating} de 5</option>)}
          </select>
        </label>}
        {draft.mode === 'report' && <label>Motivo da denúncia
          <select aria-label="Motivo da denúncia" value={draft.category} disabled={pending}
            onChange={event => setDraft({ ...draft, category: event.target.value as ReportCategory })}>
            {Object.entries(reportCategories).map(([category, name]) => <option key={category} value={category}>{name}</option>)}
          </select>
        </label>}
        <label>{textLabels[draft.mode]}
          <textarea aria-label={textLabels[draft.mode]} maxLength={limit} required={draft.mode !== 'write'} disabled={pending} value={draft.text}
            onChange={event => setDraft({ ...draft, text: event.target.value })} />
        </label>
        {draft.mode !== 'report' && <p className="avulso-muted">Este texto aparece no perfil do mentor. Evite dados pessoais e detalhes privados do atendimento.</p>}
        <MentorError error={failure} conflict={conflict} reload={retry} />
        {data && draft.revision !== revision && <div role="status">
          <p>A avaliação mudou enquanto você editava. Confira a versão exibida antes de salvar.</p>
          <button type="button" className="button button-text"
            onClick={() => { setDraft({ ...draft, revision }); setFailure(null); setConflict(false); }}>Usar a versão atual</button>
        </div>}
        <div className="avulso-actions">
          <button type="submit" className="button button-primary" disabled={pending || !allowed || draft.revision !== revision}>
            {pending ? 'Enviando…' : labels[draft.mode]}
          </button>
          <button type="button" className="button button-text" disabled={pending} onClick={() => setDraft(null)}>Cancelar</button>
        </div>
      </form>}
    </section>
  );
}

function ReviewText({ rating, comment, reply }: { rating: number | null; comment: string | null; reply: string | null }) {
  return <>
    {rating !== null && <p><strong>{rating} de 5</strong></p>}
    {comment && <p className="marketplace-reputation-text">{comment}</p>}
    {reply && <blockquote className="marketplace-reputation-reply"><strong>Resposta do mentor</strong>
      <p className="marketplace-reputation-text">{reply}</p>
    </blockquote>}
  </>;
}

export function PublicMentorReputation({ mentorId }: { mentorId: string }) {
  const [page, setPage] = useState(1);
  const { data, error, status, retry } = useVisibleJourneyRead<PublicMarketplaceReputation>(
    `/api/marketplace/mentors/${encodeURIComponent(mentorId)}/reputation?page=${page}&pageSize=10`,
  );
  if (status === 404) return null;
  return <section className="marketplace-reputation-section" aria-label="Avaliações de clientes">
    <h2>Avaliações de clientes</h2>
    {!data || error ? <RequestState error={error} retry={retry} label="as avaliações" /> : <>
      {data.average === null ? <p>Nenhuma avaliação publicada.</p> : <>
        <p><strong>{new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 }).format(data.average)} de 5</strong> em {data.count}
          {data.count === 1 ? ' avaliação' : ' avaliações'}</p>
        <ol className="marketplace-reputation-list">{data.reviews.map(review => <li key={review.id} className="avulso-card">
          <h3>{mentorServices[review.serviceType]}</h3>
          <ReviewText {...review} />
        </li>)}</ol>
        {(page > 1 || data.hasMore) && <Pagination page={page} hasMore={data.hasMore} label="Páginas de avaliações" change={setPage} />}
      </>}
    </>}
  </section>;
}

const moderationPath = '/api/backoffice/marketplace/reputation';
const decisions: Record<MarketplaceReputationModerationAction, string> = {
  keep: 'Manter a visibilidade atual', hide: 'Ocultar conteúdo denunciado', restore: 'Restaurar visibilidade',
};

export function MarketplaceReputationModerationPage() {
  const { org, user } = useAuth();
  return <AuthenticatedArea area="backoffice"><ReputationModeration key={`${org?.id}:${user?.id}`} /></AuthenticatedArea>;
}

function ReputationModeration() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') === 'resolved' ? 'resolved' : 'open';
  const candidate = Number(params.get('page'));
  const page = Number.isInteger(candidate) && candidate >= 1 && candidate <= 1000 ? candidate : 1;
  const reportId = params.get('report');
  const { data, error, status: requestStatus, retry } = useVisibleJourneyRead<MarketplaceReputationReportsPage>(`${moderationPath}?status=${status}&page=${page}`);
  if (requestStatus === 404) return <section className="avulso-page container">
    <h1>Moderação de avaliações</h1>
    <p>O recurso de avaliações do marketplace está desativado.</p>
  </section>;
  return <section className="avulso-page container">
    <h1>Moderação de avaliações</h1>
    <div className="avulso-actions" aria-label="Estado da denúncia">
      <button type="button" className="button button-secondary" aria-pressed={status === 'open'}
        onClick={() => setParams({ status: 'open' })}>Em análise</button>
      <button type="button" className="button button-secondary" aria-pressed={status === 'resolved'}
        onClick={() => setParams({ status: 'resolved' })}>Resolvidas</button>
    </div>
    {!data || error ? <RequestState error={error} retry={retry} label="as denúncias de avaliações" /> : <>
      {!data.reports.length && <p className="avulso-card">Nenhuma denúncia nesta página.</p>}
      <ol className="marketplace-reputation-list">{data.reports.map(report => <li className="avulso-card" key={report.id}>
        <h2>{reportCategories[report.category]}</h2>
        <p>{mentorServices[report.serviceType]} · {mentorDate(report.createdAt)}</p>
        <button type="button" className="button button-secondary" aria-current={reportId === report.id ? 'true' : undefined}
          onClick={() => setParams({ status, page: String(page), report: report.id })}>Consultar denúncia</button>
      </li>)}</ol>
      <Pagination page={page} hasMore={data.hasMore} label="Páginas de denúncias"
        change={next => setParams({ status, page: String(next) })} />
    </>}
    {reportId && <ModerationDetail key={reportId} reportId={reportId} refreshList={retry} />}
  </section>;
}

function ModerationDetail({ reportId, refreshList }: { reportId: string; refreshList: () => void }) {
  const path = `${moderationPath}/${encodeURIComponent(reportId)}`;
  const { data, error, retry } = useVisibleJourneyRead<MarketplaceReputationModeration>(path);
  const [decision, setDecision] = useState<{ action: MarketplaceReputationModerationAction; revision: number } | null>(null);
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<string | null>(null), [conflict, setConflict] = useState(false);
  const [success, setSuccess] = useState(false), [pending, setPending] = useState(false), busy = useRef(false);
  const command = useCommandKey();
  const currentDecision = !!data && !!decision && decision.revision === data.expectedRevision && data.allowedActions.includes(decision.action);
  const selected = currentDecision ? decision.action : '';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || !data || !selected || !reason.trim()) return;
    const input = { expectedRevision: data.expectedRevision, action: selected, reason: reason.trim() };
    busy.current = true;
    setPending(true);
    setFailure(null);
    setConflict(false);
    setSuccess(false);
    try {
      await apiJson(path + '/decision', { method: 'POST', body: { ...input, clientKey: command.forPayload(input) } });
      command.acknowledged();
      setDecision(null);
      setReason('');
      setSuccess(true);
      retry();
      refreshList();
    } catch (cause) {
      setFailure(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return <section className="avulso-card marketplace-reputation-section" aria-label="Detalhes da denúncia">
    <h2>Detalhes da denúncia</h2>
    {success && <p role="status">Decisão registrada.</p>}
    {!data || error ? <RequestState error={error} retry={retry} label="esta denúncia" /> : <>
      <p className="marketplace-reputation-text">{data.description}</p>
      <ModerationContent title={data.report.side === 'client' ? 'Resposta denunciada' : 'Avaliação denunciada'}
        content={data.reported} side={data.report.side} />
      {data.current.revision !== data.reported.revision &&
        <ModerationContent title="Versão vigente do conteúdo" content={data.current} side={data.report.side} />}
      {!!data.decisions.length && <ul>{data.decisions.map(decision => <li key={decision.createdAt}>
        <strong>{decisions[decision.action]}</strong> · {mentorDate(decision.createdAt)}
        <p className="marketplace-reputation-text">{decision.reason}</p>
      </li>)}</ul>}
      {!!data.allowedActions.length && <form className="marketplace-reputation-form" onSubmit={submit}>
        <label>Decisão
          <select aria-label="Decisão" value={selected} required disabled={pending} onChange={event => {
            const action = data.allowedActions.find(option => option === event.target.value);
            setDecision(action ? { action, revision: data.expectedRevision } : null);
          }}>
            <option value="">Selecione a decisão</option>
            {data.allowedActions.map(option => <option key={option} value={option}>{decisions[option]}</option>)}
          </select>
        </label>
        {decision && !currentDecision && <p role="status">A denúncia mudou. Confira a versão atual e escolha a decisão para esta revisão.</p>}
        <label>Justificativa da decisão
          <textarea aria-label="Justificativa da decisão" required disabled={pending} maxLength={limit} value={reason}
            onChange={event => setReason(event.target.value)} />
        </label>
        <MentorError error={failure} conflict={conflict} reload={retry} />
        <button type="submit" className="button button-primary" disabled={pending || !selected}>{pending ? 'Registrando…' : 'Registrar decisão'}</button>
      </form>}
    </>}
  </section>;
}

function ModerationContent({
  title, content, side,
}: { title: string; content: MarketplaceReputationContent; side: 'client' | 'mentor' }) {
  return <div>
    <h3>{title}</h3>
    {side === 'client' && !content.reply ? <p>Sem resposta nesta versão.</p> :
      <ReviewText rating={side === 'mentor' ? content.rating : null} comment={side === 'mentor' ? content.comment : null}
        reply={side === 'client' ? content.reply : null} />}
  </div>;
}
