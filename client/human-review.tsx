import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { MarketplaceOrder } from '../server/marketplace-order-contract';
import type {
  HumanReviewCommandResult,
  HumanReviewContext,
  HumanReviewDelivery,
  HumanReviewDocument,
  HumanReviewView,
} from '../server/marketplace-human-review-contract';
import { newHumanReviewDraft } from '../server/marketplace-human-review-contract';
import { ApiError, apiJson } from './api';
import { useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { useCommandKey } from './proposal-conversation';
import './human-review.css';

const states = {
  awaiting_inputs: 'Aguardando material autorizado',
  in_progress: 'Avaliação em preparação',
  delivered: 'Avaliação entregue',
  in_revision: 'Esclarecimento ou ajuste em preparação',
  completed: 'Avaliação aceita',
  removed: 'Conteúdo indisponível',
};
const attentionMessages: Record<string, string> = {
  material_unavailable:
    'O material não está acessível. Confira a autorização e a disponibilidade antes de continuar.',
  content_unavailable: 'O conteúdo desta avaliação não está mais disponível.',
  insufficient_material_window:
    'O prazo restante da autorização não cobre a entrega e o esclarecimento. Este atendimento precisa de tratamento.',
  delivery_overdue: 'O prazo de entrega terminou. Este atendimento precisa de tratamento.',
  clarification_overdue:
    'O prazo para responder ao esclarecimento terminou. Este atendimento precisa de tratamento.',
};
const time = (us: number) =>
  `${Math.floor(us / 60_000_000)}:${Math.floor((us / 1_000_000) % 60)
    .toString()
    .padStart(2, '0')}`;
export function HumanReview({
  order, orderChanged, recordingGrants,
}: {
  order: MarketplaceOrder;
  orderChanged: () => void;
  recordingGrants: string[] | null;
}) {
  const { user } = useAuth();
  if (
    order.serviceType !== 'human_review' ||
    !order.contractedAt ||
    order.viewer === 'operator' ||
    !user?.roles.includes(order.viewer === 'client' ? 'student' : 'mentor')
  )
    return null;
  return (
    <Review
      key={`${order.id}:${order.status}:${order.cancellationPending}:${user.id}`}
      orderId={order.id}
      orderChanged={orderChanged}
      recordingGrants={recordingGrants}
    />
  );
}
function Review({
  orderId, orderChanged, recordingGrants,
}: {
  orderId: string;
  orderChanged: () => void;
  recordingGrants: string[] | null;
}) {
  const path = `/api/marketplace/orders/${orderId}/human-review`,
    read = useJourneyRead<HumanReviewView>(path);
  return (
    <section className="human-review" aria-labelledby="human-review-title">
      <h2 id="human-review-title">Avaliação humana</h2>
      {!read.data || read.error ? (
        <RequestState error={read.error} retry={read.retry} label="a avaliação humana deste serviço" />
      ) : (
        <ReviewDetails
          key={read.data.revision}
          initial={read.data}
          path={path}
          refresh={read.retry}
          orderChanged={orderChanged}
          recordingGrants={recordingGrants}
        />
      )}
    </section>
  );
}
function ReviewDetails({
  initial,
  path,
  refresh,
  orderChanged,
  recordingGrants,
}: {
  initial: HumanReviewView;
  path: string;
  refresh: () => void;
  orderChanged: () => void;
  recordingGrants: string[] | null;
}) {
  const [review, setReview] = useState(initial),
    [pending, setPending] = useState(false),
    busy = useRef(false),
    key = useCommandKey();
  const [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState(''),
    [dirty, setDirty] = useState(false),
    [accepting, setAccepting] = useState(false);
  const [clarification, setClarification] = useState(''),
    [showClarification, setShowClarification] = useState(false),
    [version, setVersion] = useState<number | null>(null);
  const canClarify = review.canClarify && !!review.sourceGrantId && !!recordingGrants?.includes(review.sourceGrantId);
  async function command(action: 'start' | 'clarification' | 'accept', extra: object = {}) {
    if (busy.current || (action === 'clarification' && !canClarify)) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const payload = { expectedRevision: review.revision, ...extra };
    try {
      const result = await apiJson<HumanReviewCommandResult>(`${path}/${action}`, {
        method: 'POST',
        body: { ...payload, clientKey: key.forPayload({ action, ...payload }) },
      });
      key.acknowledged();
      setReview(result.review);
      setAccepting(false);
      setShowClarification(false);
      setClarification('');
      setVersion(null);
      setNotice(
        action === 'start'
          ? 'Preparação da avaliação iniciada.'
          : action === 'accept'
            ? 'Aceite registrado. Você pode continuar sua prática.'
            : 'Pedido de esclarecimento ou ajuste registrado. A entrega anterior permanece no histórico.',
      );
      if (action === 'start' || action === 'accept') orderChanged();
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  function updated(result: HumanReviewCommandResult, message: string) {
    setReview(result.review);
    setDirty(false);
    setVersion(null);
    setNotice(message);
  }
  return (
    <>
      <p className="request-notice" role="status">
        <strong>{states[review.state]}</strong>.{' '}
        {review.attentionReason && (
          <span>
            {attentionMessages[review.attentionReason] ??
              'Este atendimento precisa de atenção. Atualize o pedido para conferir seu estado.'}
          </span>
        )}
      </p>
      <p>Esta avaliação é de autoria do mentor contratado e não consome créditos de IA.</p>
      {(review.state === 'in_progress' || review.state === 'in_revision') && (
        <p>
          A avaliação usa a gravação autorizada no início do trabalho. Revogar o acesso interrompe o
          trabalho e encaminha o atendimento para tratamento.
        </p>
      )}
      {review.state === 'delivered' && canClarify && (
        <p>
          O esclarecimento usa a gravação original. Se você revogar o acesso, a versão entregue continua
          disponível para consulta e aceite.
        </p>
      )}
      {review.deliveryDueAt && (
        <p>Prazo da entrega: {mentorDate(review.deliveryDueAt)} (horário de São Paulo).</p>
      )}
      {review.clarificationDueAt && (
        <p>Prazo para responder ao esclarecimento: {mentorDate(review.clarificationDueAt)}.</p>
      )}
      <MentorError error={error} />
      {notice && <p role="status">{notice}</p>}
      {review.canStart && review.availableGrantId && (
        <section className="avulso-card">
          <h3>Começar a avaliação</h3>
          <p>
            Confira a gravação autorizada acima. Iniciar o trabalho registra sua responsabilidade pela
            entrega; pedidos de cancelamento posteriores exigem tratamento da operação.
          </p>
          <button
            className="button button-primary"
            disabled={pending}
            onClick={() => void command('start', { grantId: review.availableGrantId })}
          >
            Iniciar avaliação humana
          </button>
        </section>
      )}
      {review.context && (
        <section className="human-review-context">
          <p>
            <strong>Objetivo desta avaliação:</strong> {review.context.objective}
          </p>
          <p>
            Formato:{' '}
            {review.context.modality === 'audio_only'
              ? 'áudio'
              : review.context.modality === 'video_only'
                ? 'vídeo sem áudio'
                : 'áudio e vídeo'}{' '}
            · {time(review.context.durationSeconds * 1_000_000)} · Rubrica {review.context.rubricVersion}.
          </p>
        </section>
      )}
      {review.clarification && (
        <section className="avulso-card">
          <h3>Esclarecimento ou ajuste solicitado</h3>
          <p className="human-review-text">{review.clarification}</p>
        </section>
      )}
      {review.viewer === 'mentor' && review.canDraft && review.context && (
        <ReviewEditor
          key={review.revision}
          review={review}
          path={path}
          dirtyChanged={setDirty}
          updated={updated}
        />
      )}
      {review.latest && review.context && (
        <section className="avulso-card">
          <h3>Devolutiva do mentor · versão {review.latest.version}</h3>
          <p>
            Autoria: <strong>{review.latest.authorLabel}</strong> · Entregue em{' '}
            {mentorDate(review.latest.deliveredAt)}.
          </p>
          <ReviewContent document={review.latest.document} context={review.context} />
        </section>
      )}
      {review.versions.length > 1 && (
        <section className="avulso-card">
          <h3>Histórico de entregas</h3>
          <label>
            Versão da avaliação
            <select
              aria-label="Versão da avaliação"
              value={version ?? ''}
              onChange={(event) => setVersion(event.target.value ? Number(event.target.value) : null)}
            >
              <option value="">Escolha uma versão anterior</option>
              {review.versions.map((item) => (
                <option key={item.version} value={item.version}>
                  Versão {item.version} · {mentorDate(item.deliveredAt)}
                </option>
              ))}
            </select>
          </label>
          {version !== null && review.context && (
            <HistoricDelivery key={version} path={`${path}/versions/${version}`} context={review.context} />
          )}
        </section>
      )}
      {canClarify && (
        <section className="avulso-card">
          <h3>Esclarecer ou pedir ajuste</h3>
          <p>
            Uma rodada de esclarecimento está incluída.{' '}
            {review.clarificationUntil && <>Envie até {mentorDate(review.clarificationUntil)}.</>} Peça
            correção ou explicação sobre esta gravação; uma nova gravação exige outro serviço.
          </p>
          {!showClarification ? (
            <button className="button button-secondary" onClick={() => setShowClarification(true)}>
              Pedir esclarecimento ou ajuste
            </button>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void command('clarification', { message: clarification });
              }}
            >
              <label>
                Sua dúvida ou ajuste solicitado
                <textarea
                  aria-label="Sua dúvida ou ajuste solicitado"
                  autoFocus
                  value={clarification}
                  onChange={(event) => setClarification(event.target.value)}
                  maxLength={2000}
                  required
                  disabled={pending}
                />
              </label>
              <button className="button button-primary" disabled={pending || !clarification.trim()}>
                Enviar pedido de esclarecimento
              </button>
            </form>
          )}
        </section>
      )}
      {review.canAccept && (
        <section className="avulso-card">
          <h3>Aceitar a avaliação</h3>
          <p>O aceite é uma ação sua. O fim do prazo não representa aceite automático.</p>
          {!accepting ? (
            <button className="button button-secondary" onClick={() => setAccepting(true)}>
              Aceitar avaliação humana
            </button>
          ) : (
            <>
              <p>Confirme que conferiu a devolutiva e deseja concluir este atendimento.</p>
              <button
                className="button button-primary"
                disabled={pending}
                onClick={() => void command('accept')}
              >
                Confirmar aceite da avaliação
              </button>
              <button className="button button-text" disabled={pending} onClick={() => setAccepting(false)}>
                Continuar conferindo
              </button>
            </>
          )}
        </section>
      )}
      <div className="avulso-actions">
        {review.nextPracticePath && (
          <Link className="button button-primary" to={review.nextPracticePath}>
            Praticar a partir desta avaliação
          </Link>
        )}
        <button className="button button-secondary" disabled={pending || dirty} onClick={refresh}>
          Atualizar avaliação humana
        </button>
      </div>
      {dirty && <p>Salve ou descarte as alterações locais antes de atualizar.</p>}
    </>
  );
}
function ReviewEditor({
  review,
  path,
  dirtyChanged,
  updated,
}: {
  review: HumanReviewView;
  path: string;
  dirtyChanged: (value: boolean) => void;
  updated: (result: HumanReviewCommandResult, message: string) => void;
}) {
  const context = review.context!,
    initial = review.draft ?? newHumanReviewDraft(context);
  const [draft, setDraft] = useState<HumanReviewDocument>(initial),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false),
    [preview, setPreview] = useState(false),
    [confirmed, setConfirmed] = useState(false);
  const busy = useRef(false),
    key = useCommandKey(),
    dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const heading = useRef<HTMLHeadingElement>(null),
    previewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);
  function change(next: HumanReviewDocument) {
    setDraft(next);
    dirtyChanged(JSON.stringify(next) !== JSON.stringify(initial));
    setPreview(false);
    setConfirmed(false);
  }
  async function save() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const payload = { expectedRevision: review.revision, document: draft };
    try {
      const result = await apiJson<HumanReviewCommandResult>(`${path}/draft`, {
        method: 'PUT',
        body: { ...payload, clientKey: key.forPayload({ action: 'draft', ...payload }) },
      });
      key.acknowledged();
      updated(result, 'Rascunho privado salvo. O cliente ainda não recebeu esta edição.');
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  async function submit() {
    if (busy.current || !confirmed || dirty) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const payload = { expectedRevision: review.revision };
    try {
      const result = await apiJson<HumanReviewCommandResult>(`${path}/submit`, {
        method: 'POST',
        body: { ...payload, clientKey: key.forPayload({ action: 'submit', ...payload }) },
      });
      key.acknowledged();
      updated(result, 'Avaliação entregue com autoria e nova versão.');
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  function observation(index: number, value: Partial<HumanReviewDocument['observations'][number]>) {
    change({
      ...draft,
      observations: draft.observations.map((item, i) => (i === index ? { ...item, ...value } : item)),
    });
  }
  return (
    <section className="avulso-card human-review-editor">
      <h3 ref={heading} tabIndex={-1}>
        Rascunho privado da avaliação
      </h3>
      <p>
        O cliente só recebe a versão que você entregar. Registre evidência insuficiente quando não puder
        sustentar uma nota.
      </p>
      <fieldset disabled={pending || conflict}>
        <label>
          Resumo da avaliação
          <textarea
            aria-label="Resumo da avaliação"
            value={draft.summary}
            maxLength={2000}
            onChange={(event) => change({ ...draft, summary: event.target.value })}
          />
        </label>
        <label>
          Pontos fortes, um por linha
          <textarea
            aria-label="Pontos fortes, um por linha"
            value={draft.strengths.join('\n')}
            maxLength={2000}
            onChange={(event) => change({ ...draft, strengths: event.target.value.split('\n') })}
          />
        </label>
        <label>
          Prioridades para a próxima prática, uma por linha
          <textarea
            aria-label="Prioridades para a próxima prática, uma por linha"
            value={draft.practicePlan.join('\n')}
            maxLength={2000}
            onChange={(event) => change({ ...draft, practicePlan: event.target.value.split('\n') })}
          />
        </label>
        {draft.observations.map((item, index) => {
          const criterion = context.criteria.find((c) => c.id === item.criterionId);
          return (
            <section className="human-review-observation" key={item.criterionId}>
              <h4>{criterion?.title ?? item.criterionId}</h4>
              {criterion && !criterion.observable && (
                <p>Este critério não é observável no formato recebido e não recebe nota.</p>
              )}
              <label>
                Resultado · {criterion?.title ?? item.criterionId}
                <select
                  aria-label={`Resultado · ${criterion?.title ?? item.criterionId}`}
                  value={item.level ?? ''}
                  disabled={!criterion?.observable}
                  onChange={(event) =>
                    observation(index, { level: event.target.value ? Number(event.target.value) : null })
                  }
                >
                  <option value="">Evidência insuficiente / sem nota</option>
                  {[1, 2, 3, 4].map((level) => (
                    <option value={level} key={level}>
                      {level} · {criterion?.descriptors[level - 1] ?? ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Observação · {criterion?.title ?? item.criterionId}
                <textarea
                  aria-label={`Observação · ${criterion?.title ?? item.criterionId}`}
                  value={item.rationale}
                  maxLength={2000}
                  onChange={(event) => observation(index, { rationale: event.target.value })}
                />
              </label>
              <label>
                Próximo ajuste · {criterion?.title ?? item.criterionId}
                <textarea
                  aria-label={`Próximo ajuste · ${criterion?.title ?? item.criterionId}`}
                  value={item.recommendation}
                  maxLength={2000}
                  onChange={(event) => observation(index, { recommendation: event.target.value })}
                />
              </label>
              {item.evidence.map((segment, position) => (
                <div className="human-review-evidence" key={position}>
                  <label>
                    Início em segundos
                    <input
                      aria-label={`Início em segundos · ${criterion?.title ?? item.criterionId} · ${position + 1}`}
                      type="number"
                      min={0}
                      max={context.durationSeconds}
                      step="0.000001"
                      value={segment.startUs / 1_000_000}
                      onChange={(event) =>
                        observation(index, {
                          evidence: item.evidence.map((e, i) =>
                            i === position
                              ? { ...e, startUs: Math.round(Number(event.target.value) * 1_000_000) }
                              : e,
                          ),
                        })
                      }
                    />
                  </label>
                  <label>
                    Fim em segundos
                    <input
                      aria-label={`Fim em segundos · ${criterion?.title ?? item.criterionId} · ${position + 1}`}
                      type="number"
                      min={0.000001}
                      max={context.durationSeconds}
                      step="0.000001"
                      value={segment.endUs / 1_000_000}
                      onChange={(event) =>
                        observation(index, {
                          evidence: item.evidence.map((e, i) =>
                            i === position
                              ? { ...e, endUs: Math.round(Number(event.target.value) * 1_000_000) }
                              : e,
                          ),
                        })
                      }
                    />
                  </label>
                  <label>
                    Evidência do trecho
                    <textarea
                      aria-label={`Evidência do trecho · ${criterion?.title ?? item.criterionId} · ${position + 1}`}
                      value={segment.label}
                      maxLength={2000}
                      onChange={(event) =>
                        observation(index, {
                          evidence: item.evidence.map((e, i) =>
                            i === position ? { ...e, label: event.target.value } : e,
                          ),
                        })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="button button-text"
                    onClick={() =>
                      observation(index, { evidence: item.evidence.filter((_, i) => i !== position) })
                    }
                  >
                    Remover trecho {position + 1} · {criterion?.title ?? item.criterionId}
                  </button>
                </div>
              ))}
              {criterion?.observable && item.evidence.length < 8 && (
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() =>
                    observation(index, {
                      evidence: [
                        ...item.evidence,
                        {
                          startUs: 0,
                          endUs: Math.round(Math.min(1, context.durationSeconds) * 1_000_000),
                          label: '',
                        },
                      ],
                    })
                  }
                >
                  Adicionar trecho · {criterion.title}
                </button>
              )}
            </section>
          );
        })}
      </fieldset>
      <MentorError error={error} />
      {conflict && (
        <p>
          A avaliação mudou em outra aba. Seu texto permanece aqui; descarte as alterações locais para buscar
          a versão atual antes de tentar novamente.
        </p>
      )}
      <div className="avulso-actions">
        <button className="button button-primary" disabled={pending || conflict} onClick={() => void save()}>
          Salvar rascunho da avaliação
        </button>
        <button
          className="button button-secondary"
          disabled={pending}
          onClick={() => {
            setDraft(initial);
            dirtyChanged(false);
            setError(null);
            setConflict(false);
            setPreview(false);
            setConfirmed(false);
          }}
        >
          Descartar alterações locais
        </button>
        {review.canDeliver && (
          <button
            className="button button-secondary"
            disabled={pending || dirty || conflict || !review.draft}
            onClick={() => {
              setPreview(true);
              setConfirmed(false);
            }}
          >
            Conferir entrega da avaliação
          </button>
        )}
      </div>
      {preview && (
        <section className="request-notice">
          <h4 ref={previewHeading} tabIndex={-1}>
            Confira a versão a entregar
          </h4>
          <ReviewContent document={draft} context={context} />
          <label className="human-review-confirm">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
              disabled={pending}
            />
            Conferi as observações, os trechos e as prioridades desta versão
          </label>
          <button
            className="button button-primary"
            disabled={pending || !confirmed || dirty || conflict}
            onClick={() => void submit()}
          >
            Entregar avaliação humana
          </button>
        </section>
      )}
    </section>
  );
}
function ReviewContent({
  document,
  context,
}: {
  document: HumanReviewDocument;
  context: HumanReviewContext;
}) {
  return (
    <div className="human-review-content">
      <p className="human-review-text">{document.summary}</p>
      {document.strengths.length > 0 && (
        <>
          <h4>Pontos fortes</h4>
          <ul>
            {document.strengths.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </>
      )}
      <h4>Observações e evidências</h4>
      {document.observations.map((item) => (
        <section key={item.criterionId}>
          <h5>{context.criteria.find((c) => c.id === item.criterionId)?.title ?? item.criterionId}</h5>
          <p>
            {item.level === null
              ? 'Evidência insuficiente ou critério não observável; sem nota.'
              : `Nível observado ${item.level} de 4.`}
          </p>
          <p className="human-review-text">{item.rationale}</p>
          {item.evidence.length > 0 && (
            <ul>
              {item.evidence.map((segment, index) => (
                <li key={index}>
                  {time(segment.startUs)}–{time(segment.endUs)} · {segment.label}
                </li>
              ))}
            </ul>
          )}
          <p>Próximo ajuste: {item.recommendation}</p>
        </section>
      ))}
      <h4>Prioridades para a próxima prática</h4>
      <ol>
        {document.practicePlan.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ol>
    </div>
  );
}
function HistoricDelivery({ path, context }: { path: string; context: HumanReviewContext }) {
  const read = useJourneyRead<HumanReviewDelivery>(path);
  return !read.data || read.error ? (
    <RequestState error={read.error} retry={read.retry} label="esta versão da avaliação" />
  ) : (
    <>
      <p>
        Versão {read.data.version} · {read.data.authorLabel} · {mentorDate(read.data.deliveredAt)}.
      </p>
      <ReviewContent document={read.data.document} context={context} />
    </>
  );
}
