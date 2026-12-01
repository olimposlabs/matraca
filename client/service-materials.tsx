import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  MarketplaceMaterialsView,
  MaterialCandidate,
  MaterialCandidatesPage,
  MaterialCommandResult,
  MaterialGrantView,
  MaterialKind,
  MaterialPreview,
  MaterialReason,
} from '../server/marketplace-material-contract';
import type { MarketplaceOrder } from '../server/marketplace-order-contract';
import type { MarketSharedReportResponse } from '../server/marketplace-material-report-contract';
import { ApiError, apiJson } from './api';
import { useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { Pagination } from './mentor-offers';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { useCommandKey } from './proposal-conversation';
import './service-materials.css';

const reasons: Record<MaterialReason, string> = {
  order_unavailable: 'Este pedido não permite compartilhar materiais agora.',
  service_unavailable: 'O compartilhamento deste serviço não está disponível.',
  client_unavailable: 'A conta do cliente não permite este compartilhamento agora.',
  mentor_unavailable: 'O mentor não está disponível para receber este material.',
  pair_blocked: 'A interação entre as partes está indisponível.',
  recording_unavailable: 'A gravação não está mais disponível para compartilhar.',
  report_unavailable: 'O relatório não está disponível para compartilhar.',
  parent_unavailable: 'Autorize primeiro a gravação principal correspondente.',
  media_incompatible: 'O formato da gravação não corresponde ao escopo contratado.',
  duration_exceeded: 'A gravação ultrapassa a duração prevista no serviço.',
  insufficient_retention: 'A disponibilidade do material não cobre todos os prazos deste serviço.',
  expired: 'O prazo desta autorização terminou.',
  revoked: 'Esta autorização foi revogada.',
};
const labels: Record<MaterialKind, string> = {
  recording: 'Gravação principal',
  evaluation_report: 'Relatório de IA opcional',
};
const states = {
  active: 'Autorizado',
  revoked: 'Revogado',
  expired: 'Expirado',
  unavailable: 'Indisponível',
};
const duration = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0')}`;
const candidateReference = (candidate: MaterialCandidate) =>
  (candidate.resource.kind === 'recording'
    ? candidate.resource.recordingId
    : candidate.resource.evaluationId
  ).slice(0, 8);

/** Receipt access alone does not authorize requesting or displaying client materials. */
export function ServiceMaterials({
  order,
  orderChanged,
  onRecordingGrants,
}: {
  order: MarketplaceOrder;
  orderChanged?: () => void;
  onRecordingGrants?: (available: string[] | null) => void;
}) {
  const { user } = useAuth();
  if (!order.contractedAt) return null;
  const allowed =
    order.viewer === 'operator' || user?.roles.includes(order.viewer === 'client' ? 'student' : 'mentor');
  if (!allowed) return null;
  return (
    <Materials
      key={`${order.id}:${order.viewer}:${order.status}:${user?.id}`}
      order={order}
      orderChanged={orderChanged}
      onRecordingGrants={onRecordingGrants}
    />
  );
}

function Materials({
  order, orderChanged, onRecordingGrants,
}: {
  order: MarketplaceOrder;
  orderChanged?: () => void;
  onRecordingGrants?: (available: string[] | null) => void;
}) {
  const isProgram = order.serviceType === 'development_mentoring';
  const path = `${order.viewer === 'operator' ? '/api/backoffice/marketplace/orders' : '/api/marketplace/orders'}/${order.id}/materials`;
  const [data, setData] = useState<MarketplaceMaterialsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<MaterialKind | null>(null);
  const [notice, setNotice] = useState('');
  const generation = useRef(0);
  const publishMaterials = useCallback((result: MarketplaceMaterialsView | null) => {
    setData(result);
    onRecordingGrants?.(result?.grants.filter(grant => grant.kind === 'recording' && grant.available)
      .map(grant => grant.id) ?? null);
  }, [onRecordingGrants]);
  const refresh = useCallback(
    async (clear = false) => {
      const version = ++generation.current;
      if (clear) publishMaterials(null);
      setError(null);
      try {
        const result = await apiJson<MarketplaceMaterialsView>(path);
        if (generation.current === version) publishMaterials(result);
      } catch (cause) {
        if (generation.current === version) {
          publishMaterials(null);
          setError(mentorError(cause));
        }
      }
    },
    [path, publishMaterials],
  );
  useEffect(() => {
    void refresh(true);
    const focus = () => {
      if (!document.hidden) void refresh(true);
    };
    const visibility = () => {
      if (document.hidden) {
        generation.current++;
        publishMaterials(null);
      } else void refresh(true);
    };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visibility);
    const poll = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    return () => {
      generation.current++;
      window.clearInterval(poll);
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [refresh, publishMaterials]);
  function changed(result: MaterialCommandResult, message: string) {
    generation.current++;
    publishMaterials(result.materials);
    setEditor(null);
    setNotice(message);
    orderChanged?.();
  }
  return (
    <section className="service-materials" aria-labelledby="service-materials-title">
      <header className="avulso-heading">
        <div>
          <h2 id="service-materials-title">Materiais deste serviço</h2>
          <p>
            {order.viewer === 'operator'
              ? 'A operação acompanha o estado das autorizações, sem abrir arquivos ou relatórios.'
              : isProgram
                ? 'Gravações e relatórios são opcionais para os check-ins. Cada material tem autorização própria.'
                : 'Compartilhar um material exige uma autorização própria para este pedido e para este mentor.'}
          </p>
        </div>
        <button className="button button-secondary" onClick={() => void refresh(true)}>
          Atualizar materiais
        </button>
      </header>
      {notice && (
        <p role="status" className="request-notice">
          {notice}
        </p>
      )}
      {!data || error ? (
        <RequestState error={error} retry={() => void refresh(true)} label="as autorizações deste pedido" />
      ) : (
        <>
          <p className="request-notice" role="status">
            {data.state === 'ready'
              ? 'Gravação principal disponível para este serviço.'
              : data.state === 'missing'
                ? isProgram ? 'Nenhuma gravação foi compartilhada.' : 'Aguardando uma gravação autorizada pelo cliente.'
                : 'Os materiais deste serviço estão indisponíveis.'}
            {data.reason && <> {reasons[data.reason]}</>}
          </p>
          <div className="service-material-list">
            {data.grants.map((grant) => (
              <MaterialCard
                key={`${grant.id}:${grant.status}`}
                grant={grant}
                path={path}
                revision={data.materialsRevision}
                viewer={data.viewer}
                refresh={() => void refresh(true)}
                changed={changed}
              />
            ))}
          </div>
          {data.canGrant && data.viewer === 'client' && (
            <>
              <p>
                A gravação e o relatório de IA têm autorizações separadas. Você pode compartilhar a gravação
                sem gerar ou enviar um relatório de IA.
              </p>
              <div className="avulso-actions">
                <button
                  className="button button-primary"
                  onClick={() => {
                    setEditor('recording');
                    setNotice('');
                  }}
                >
                  Escolher gravação
                </button>
                {data.grants.some((grant) => grant.kind === 'recording' && grant.available) && (
                  <button
                    className="button button-secondary"
                    onClick={() => {
                      setEditor('evaluation_report');
                      setNotice('');
                    }}
                  >
                    Escolher relatório de IA, opcional
                  </button>
                )}
              </div>
              {editor && (
                <ConsentEditor
                  key={`${editor}:${data.materialsRevision}`}
                  kind={editor}
                  path={path}
                  revision={data.materialsRevision}
                  replacing={data.grants.some((grant) => grant.kind === editor && grant.available)}
                  close={() => setEditor(null)}
                  refresh={() => void refresh(true)}
                  changed={changed}
                />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function ConsentEditor({
  kind,
  path,
  revision,
  replacing,
  close,
  refresh,
  changed,
}: {
  kind: MaterialKind;
  path: string;
  revision: number;
  replacing: boolean;
  close: () => void;
  refresh: () => void;
  changed: (result: MaterialCommandResult, message: string) => void;
}) {
  const [page, setPage] = useState(1);
  const candidates = useJourneyRead<MaterialCandidatesPage>(
    `${path}/candidates?kind=${kind}&page=${page}&pageSize=10`,
  );
  const [selected, setSelected] = useState<MaterialCandidate | null>(null);
  const [preview, setPreview] = useState<MaterialPreview | null>(null);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [pending, setPending] = useState(false),
    busy = useRef(false);
  const [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false);
  const key = useCommandKey(),
    heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, [preview, candidates.data]);
  async function inspect() {
    if (!selected || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    setConfirmed(null);
    try {
      const value = await apiJson<MaterialPreview>(`${path}/preview`, {
        method: 'POST',
        body: { resource: selected.resource, expectedMaterialsRevision: revision },
      });
      setPreview(value);
      setConflict(false);
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  async function grant() {
    if (
      !preview?.available ||
      !preview.previewFingerprint ||
      confirmed !== preview.previewFingerprint ||
      busy.current
    )
      return;
    busy.current = true;
    setPending(true);
    setError(null);
    const payload = {
      resource: preview.resource,
      expectedMaterialsRevision: revision,
      previewFingerprint: preview.previewFingerprint,
      noticeVersion: preview.noticeVersion,
      consentConfirmed: true,
    };
    try {
      const result = await apiJson<MaterialCommandResult>(`${path}/grants`, {
        method: 'POST',
        body: { ...payload, clientKey: key.forPayload(payload) },
      });
      key.acknowledged();
      changed(
        result,
        kind === 'recording'
          ? 'Autorização da gravação registrada. O relatório de IA não foi compartilhado automaticamente.'
          : 'Autorização do relatório de IA registrada separadamente.',
      );
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <section className="avulso-card service-material-consent" aria-labelledby="material-consent-title">
      <h3 id="material-consent-title" ref={heading} tabIndex={-1}>
        {preview
          ? 'Confira esta autorização'
          : kind === 'recording'
            ? 'Escolha sua gravação'
            : 'Escolha um relatório existente'}
      </h3>
      {kind === 'evaluation_report' && (
        <p>
          O relatório precisa pertencer à gravação principal. Ao revogar ou substituir a gravação, a
          autorização deste relatório também termina.
        </p>
      )}
      {kind === 'recording' && replacing && (
        <p className="request-notice">
          Substituir a gravação revoga a autorização anterior e qualquer relatório ligado a ela. Um relatório
          da nova gravação exige outra confirmação.
        </p>
      )}
      {!preview ? (
        <>
          {!candidates.data || candidates.error ? (
            <RequestState
              error={candidates.error}
              retry={candidates.retry}
              label="seus materiais disponíveis"
            />
          ) : (
            <>
              <fieldset disabled={pending}>
                <legend>{labels[kind]}</legend>
                {candidates.data.candidates.map((candidate, index) => (
                  <label className="material-candidate" key={JSON.stringify(candidate.resource)}>
                    <input
                      type="radio"
                      name="material-candidate"
                      aria-label={`${candidate.label}, referência ${candidateReference(candidate)}`}
                      checked={selected?.resource === candidate.resource}
                      disabled={!candidate.available}
                      onChange={() => {
                        setSelected(candidate);
                        setError(null);
                      }}
                    />
                    <span>
                      <strong>{candidate.label}</strong>
                      <span>Referência {candidateReference(candidate)}</span>
                      <span>
                        Criado em {mentorDate(candidate.createdAt)}
                        {candidate.durationSeconds !== null
                          ? ` · ${duration(candidate.durationSeconds)}`
                          : ''}
                        . Disponível até {mentorDate(candidate.expiresAt)}.
                      </span>
                      {candidate.reason && (
                        <span id={`material-candidate-reason-${index}`}>{reasons[candidate.reason]}</span>
                      )}
                    </span>
                  </label>
                ))}
                {!candidates.data.candidates.length && <p>Nenhum material compatível nesta página.</p>}
              </fieldset>
              <Pagination
                page={page}
                hasMore={candidates.data.hasMore}
                label="Páginas dos materiais"
                change={(next) => {
                  setPage(next);
                  setSelected(null);
                }}
              />
              <button
                className="button button-primary"
                disabled={pending || !selected || conflict}
                onClick={() => void inspect()}
              >
                Conferir autorização
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <p>
            <strong>{selected?.label}</strong>
          </p>
          <dl className="service-facts">
            <div>
              <dt>Quem receberá acesso</dt>
              <dd>{preview.recipientLabel}</dd>
            </div>
            <div>
              <dt>Finalidade</dt>
              <dd>{preview.purposeLabel}</dd>
            </div>
            <div>
              <dt>Autorização até</dt>
              <dd>{preview.expiresAt ? mentorDate(preview.expiresAt) : 'Indisponível'}</dd>
            </div>
          </dl>
          {preview.coverageUntil && (
            <p>
              Os prazos deste serviço precisam estar cobertos até {mentorDate(preview.coverageUntil)} (horário
              de São Paulo).
            </p>
          )}
          <p className="request-notice">{preview.noticeText}</p>
          {preview.reason && <p role="alert">{reasons[preview.reason]}</p>}
          {preview.available && preview.previewFingerprint && (
            <form
              className="service-confirmation"
              onSubmit={(event) => {
                event.preventDefault();
                void grant();
              }}
            >
              <label>
                <input
                  type="checkbox"
                  checked={confirmed === preview.previewFingerprint}
                  disabled={pending || conflict}
                  onChange={(event) => setConfirmed(event.target.checked ? preview.previewFingerprint : null)}
                />
                {kind === 'recording'
                  ? 'Autorizo este mentor a acessar esta gravação para este pedido e até o prazo informado'
                  : 'Autorizo separadamente o acesso a este relatório de IA para este pedido e até o prazo informado'}
              </label>
              <button
                className="button button-primary"
                disabled={pending || conflict || confirmed !== preview.previewFingerprint}
              >
                {kind === 'recording' ? 'Autorizar gravação' : 'Autorizar relatório de IA'}
              </button>
            </form>
          )}
          <button
            className="button button-text"
            disabled={pending}
            onClick={() => {
              setPreview(null);
              setConfirmed(null);
              setConflict(false);
              setError(null);
            }}
          >
            Escolher outro material
          </button>
        </>
      )}
      <MentorError error={error} />
      {conflict && (
        <p>
          As autorizações mudaram.{' '}
          <button className="button button-text" onClick={refresh}>
            Atualizar autorizações e conferir novamente
          </button>
        </p>
      )}
      <button className="button button-secondary" disabled={pending} onClick={close}>
        Fechar seleção de material
      </button>
    </section>
  );
}

function MaterialCard({
  grant,
  path,
  revision,
  viewer,
  refresh,
  changed,
}: {
  grant: MaterialGrantView;
  path: string;
  revision: number;
  viewer: MarketplaceMaterialsView['viewer'];
  refresh: () => void;
  changed: (result: MaterialCommandResult, message: string) => void;
}) {
  const [confirming, setConfirming] = useState<number | null>(null),
    [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false);
  const key = useCommandKey(),
    busy = useRef(false);
  async function revoke() {
    if (busy.current || confirming !== revision) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const payload = { expectedMaterialsRevision: revision };
    try {
      const result = await apiJson<MaterialCommandResult>(`${path}/${grant.id}/revoke`, {
        method: 'POST',
        body: { ...payload, clientKey: key.forPayload({ ...payload, grantId: grant.id }) },
      });
      key.acknowledged();
      changed(
        result,
        grant.kind === 'recording'
          ? 'Acesso à gravação e aos relatórios dependentes revogado.'
          : 'Acesso ao relatório revogado. A autorização da gravação permanece independente.',
      );
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <article id={'service-grant-' + grant.id} className="avulso-card service-material-card">
      <h3>{labels[grant.kind]}</h3>
      <p>
        <strong>{states[grant.status]}</strong> · Até {mentorDate(grant.expiresAt)}.
      </p>
      {grant.reason && <p>{reasons[grant.reason]}</p>}
      {viewer !== 'operator' && grant.available && grant.resource?.kind === 'recording' && (
        <MaterialPlayer grant={grant} refresh={refresh} />
      )}
      {viewer !== 'operator' && grant.available && grant.resource?.kind === 'evaluation_report' && (
        <MaterialReport grant={grant} refresh={refresh} />
      )}
      {grant.canRevoke && confirming === null && (
        <button className="button button-secondary" onClick={() => setConfirming(revision)}>
          Revogar acesso {grant.kind === 'recording' ? 'à gravação' : 'ao relatório'}
        </button>
      )}
      {confirming !== null && (
        <section className="request-notice">
          <h4>Confirme a revogação</h4>
          <p>
            {grant.kind === 'recording'
              ? 'Revogar esta gravação também encerra os relatórios autorizados a partir dela.'
              : 'Revogar este relatório não revoga a gravação principal.'}{' '}
            O material original continua sujeito à sua própria retenção.
          </p>
          <MentorError error={error} />
          {conflict || confirming !== revision ? (
            <button className="button button-text" onClick={refresh}>
              Atualizar autorizações e conferir novamente
            </button>
          ) : (
            <button className="button button-primary" disabled={pending} onClick={() => void revoke()}>
              Confirmar revogação {grant.kind === 'recording' ? 'da gravação' : 'do relatório'}
            </button>
          )}
          <button
            className="button button-secondary"
            disabled={pending}
            onClick={() => {
              setConfirming(null);
              setError(null);
            }}
          >
            Manter autorização
          </button>
        </section>
      )}
    </article>
  );
}

function MaterialPlayer({ grant, refresh }: { grant: MaterialGrantView; refresh: () => void }) {
  const [failed, setFailed] = useState(false);
  if (grant.resource?.kind !== 'recording' || failed)
    return (
      <p role="alert">
        O acesso à gravação mudou.{' '}
        <button className="button button-text" onClick={refresh}>
          Conferir acesso à gravação
        </button>
      </p>
    );
  const resource = grant.resource;
  return (
    <div className="service-material-player">
      {resource.mediaKind === 'video' ? (
        <video
          key={grant.id}
          controls
          playsInline
          preload="metadata"
          src={resource.mediaUrl}
          aria-label="Gravação autorizada neste pedido"
          onError={() => {
            setFailed(true);
          }}
        />
      ) : (
        <audio
          key={grant.id}
          controls
          preload="metadata"
          src={resource.mediaUrl}
          aria-label="Áudio autorizado neste pedido"
          onError={() => {
            setFailed(true);
          }}
        />
      )}
      <p>
        {duration(resource.durationSeconds)} ·{' '}
        <a href={resource.mediaUrl} download>
          Baixar gravação autorizada
        </a>
      </p>
    </div>
  );
}

function MaterialReport({ grant, refresh }: { grant: MaterialGrantView; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  if (grant.resource?.kind !== 'evaluation_report') return null;
  return (
    <div>
      {!open ? (
        <button className="button button-secondary" onClick={() => setOpen(true)}>
          Abrir relatório de IA autorizado
        </button>
      ) : (
        <>
          <AuthorizedReport
            key={grant.id}
            url={grant.resource.reportUrl}
            exportUrl={grant.resource.exportUrl}
          />
          <button className="button button-secondary" onClick={() => setOpen(false)}>
            Fechar relatório autorizado
          </button>
          <button className="button button-text" onClick={refresh}>
            Conferir acesso ao relatório
          </button>
        </>
      )}
    </div>
  );
}

function AuthorizedReport({ url, exportUrl }: { url: string; exportUrl: string }) {
  const read = useJourneyRead<MarketSharedReportResponse>(url);
  if (!read.data || read.error)
    return <RequestState error={read.error} retry={read.retry} label="o relatório autorizado" />;
  const { report, criteria } = read.data;
  return (
    <section className="service-material-report">
      <h4>{report.simulated ? 'Relatório de IA simulado autorizado' : 'Relatório de IA autorizado'}</h4>
      <p>
        {report.simulated ? 'Simulação local de avaliação por IA.' : 'Avaliação produzida com OpenAI.'} Este é
        um relatório existente, compartilhado separadamente; ele não é a avaliação humana deste serviço.
      </p>
      <p>{report.summary}</p>
      <p>
        Rubrica: {report.rubricVersion}.
        {report.overallLevel !== null && (
          <>
            {' '}
            Nível {report.simulated ? 'simulado' : 'observado'}: {report.overallLevel.toLocaleString('pt-BR')}{' '}
            de 4.
          </>
        )}
      </p>
      {report.limitations.length > 0 && (
        <ul>
          {report.limitations.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}
      <h5>Critérios do relatório</h5>
      <ul>
        {report.observations.map((observation) => {
          const criterion = criteria.find((item) => item.id === observation.criterionId);
          return (
            <li key={observation.criterionId}>
              <strong>{criterion?.title ?? observation.criterionId}</strong>
              <p>
                {observation.level === null
                  ? 'Sem nota neste formato.'
                  : `Nível ${observation.level} de 4${criterion ? ` · peso ${criterion.weight}` : ''}.`}
              </p>
              <p>{observation.rationale}</p>
              <p>Próxima prática: {observation.recommendation}</p>
              {observation.evidence.length > 0 && (
                <ul>
                  {observation.evidence.map((evidence, index) => (
                    <li key={index}>
                      {duration(evidence.startUs / 1_000_000)}–{duration(evidence.endUs / 1_000_000)} ·{' '}
                      {evidence.label}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      {report.strengths.length > 0 && (
        <>
          <h5>Destaques do relatório</h5>
          <ul>
            {report.strengths.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </>
      )}
      <h5>Plano de prática do relatório</h5>
      <ol>
        {report.practicePlan.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ol>
      <a href={exportUrl} download>
        Exportar relatório autorizado em JSON
      </a>
    </section>
  );
}
