import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, ClipboardList, Clock3, Play, Printer } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router';
import type { EvaluationCriterion, EvaluationReport, EvaluationScenario } from '../server/evaluation/provider';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea, useAuth } from './auth';
import './evaluations.css';

type EvaluationCapabilities = {
  provider: 'mock' | 'openai';
  maximumSeconds: number;
  enabled: boolean;
  availableCredits?: number;
  consent?: { version: string; text: string };
  includeExperience?: boolean;
};

type EvaluationStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';
interface EvaluationSummary {
  simulated: boolean;
  id: string;
  recordingId: string;
  status: EvaluationStatus;
  credits: number;
  purpose: 'free' | 'diagnostic' | 'course';
  objective: string;
  durationMicroseconds: number;
  createdAt: string;
  attempts: number;
  hasAudio: boolean;
  hasVideo: boolean;
  mediaAvailable: boolean;
  errorMessage: string | null;
  overallLevel: number | null;
}
interface EvaluationDetail extends EvaluationSummary {
  updatedAt: string;
  criteria: EvaluationCriterion[] | null;
  activity: { title: string; instructionMarkdown: string } | null;
  audienceScenario: 'one_on_one' | 'executive' | 'audience' | null;
  report: EvaluationReport | null;
}
interface EvaluationList {
  items: EvaluationSummary[];
  total: number;
  page: number;
  pageSize: number;
}

const statusLabels: Record<EvaluationStatus, string> = {
  queued: 'Na fila', processing: 'Em processamento', completed: 'Concluída', failed: 'Falhou', cancelled: 'Cancelada',
};
const audienceLabels = { one_on_one: 'Conversa individual', executive: 'Reunião executiva', audience: 'Grande plateia' };
const scenarios: [EvaluationScenario, string][] = [
  ['success', 'Resposta normal'], ['delay', 'Resposta demorada'], ['transient', 'Falha recuperável'],
  ['permanent', 'Falha definitiva'], ['timeout', 'Tempo excedido'], ['invalid', 'Resposta inválida'],
];

function isActive(status: EvaluationStatus) {
  return status === 'queued' || status === 'processing';
}

function clock(microseconds: number) {
  const seconds = Math.floor(microseconds / 1_000_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function dateLabel(date: string) {
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(new Date(date));
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Não foi possível concluir. Tente novamente.';
}

export function EvaluationAction({ recording }: { recording: {
  id: string; estimatedCredits: number; durationMicroseconds: number; maximumSeconds: number;
} }) {
  const navigate = useNavigate();
  const { user, org } = useAuth();
  const [scenario, setScenario] = useState<EvaluationScenario | 'configured'>('configured');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [confirmedNotice, setConfirmedNotice] = useState<string | null>(null);
  const [approvedExperience, setApprovedExperience] = useState<string | null>(null);
  const [needsConfirmation, setNeedsConfirmation] = useState<string | null>(null);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const sessionKeys = useRef(new Map<string, string>());
  const [resumable, setResumable] = useState<string | null>(null);
  const [availability, setAvailability] = useState<{
    revision: number; capabilities: EvaluationCapabilities | null; error: string;
  } | null>(null);
  const currentAvailability = availability?.revision === refresh ? availability : null;
  const capabilities = currentAvailability?.capabilities;
  const availabilityError = currentAvailability?.error;
  useEffect(() => {
    const controller = new AbortController();
    apiJson<EvaluationCapabilities>('/api/evaluation-capabilities', { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted) setAvailability({ revision: refresh, capabilities: result, error: '' });
      })
      .catch(cause => {
        if (!controller.signal.aborted) setAvailability({ revision: refresh, capabilities: null, error: errorText(cause) });
      });
    return () => controller.abort();
  }, [refresh]);
  const singular = recording.estimatedCredits === 1;
  const customLabel = singular ? org?.branding.creditSingular : org?.branding.creditPlural;
  const label = typeof customLabel === 'string' ? customLabel : singular ? 'crédito' : 'créditos';
  const maximumSeconds = Math.min(recording.maximumSeconds, capabilities?.maximumSeconds ?? recording.maximumSeconds);

  const key = capabilities ? `matraca-evaluation:${org?.id}:${user?.id}:${recording.id}:${capabilities.provider}:${scenario}` : null;
  useEffect(() => {
    try {
      setResumable(key && (sessionStorage.getItem(key) || sessionKeys.current.has(key)) ? key : null);
    } catch { setResumable(key && sessionKeys.current.has(key) ? key : null); }
  }, [key]);
  const canResume = !!key && resumable === key;
  const showConsent = capabilities?.provider === 'openai' && (!canResume || needsConfirmation === key);
  const consentKey = key && capabilities?.consent ? `${key}:${capabilities.consent.version}` : null;
  const hasConsent = !!consentKey && confirmedNotice === consentKey;
  const creditAvailable = capabilities?.provider !== 'openai' || (capabilities.availableCredits ?? 0) >= recording.estimatedCredits;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !capabilities || !key || (!canResume && (!capabilities.enabled || !creditAvailable))
      || (showConsent && !hasConsent)) return;
    pending.current = true;
    setBusy(true);
    setError('');
    let clientKey = sessionKeys.current.get(key) ?? crypto.randomUUID();
    try {
      clientKey = sessionStorage.getItem(key) ?? clientKey;
      sessionStorage.setItem(key, clientKey);
    } catch { /* The in-memory key still protects repeat clicks in this tab. */ }
    sessionKeys.current.set(key, clientKey);
    setResumable(key);
    try {
      const { evaluation } = await apiJson<{ evaluation: { id: string } }>('/api/evaluations', {
        method: 'POST', body: { recordingId: recording.id, clientKey, expectedProvider: capabilities.provider,
          ...(capabilities.provider === 'openai' && capabilities.consent && hasConsent ? {
            consent: {
              accepted: true, version: capabilities.consent.version,
              includeExperience: capabilities.includeExperience === true && approvedExperience === consentKey,
            },
          } : {}),
          ...(capabilities.provider === 'mock' && scenario !== 'configured' ? { scenario } : {}) },
      });
      sessionKeys.current.delete(key);
      setResumable(null);
      try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
      navigate(`/app/evaluations/${evaluation.id}`);
    } catch (cause) {
      if (cause instanceof ApiError && (cause.status === 428 || cause.status === 412)) {
        setNeedsConfirmation(key);
        setConfirmedNotice(null);
        setApprovedExperience(null);
        setRefresh(value => value + 1);
      }
      setError(errorText(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  let heading = availabilityError ? 'Avaliação' : 'Preparando avaliação…';
  if (capabilities) heading = capabilities.provider === 'mock' ? 'Avaliação simulada' : 'Avaliação com OpenAI';

  return <form className="evaluation-action" onSubmit={submit}>
    <div>
      <h3>{heading}</h3>
      <p>Duração verificada: {clock(recording.durationMicroseconds)}. Limite: {clock(maximumSeconds * 1_000_000)}.</p>
      <p>Esta solicitação reserva {recording.estimatedCredits} {label}. O saldo é debitado quando o relatório fica pronto.</p>
      {capabilities?.provider === 'openai' && <p>A análise visual usa quadros amostrados.</p>}
    </div>
    {capabilities?.provider === 'openai' && <p role="status">{!capabilities.enabled
      ? 'Esta conta ainda não tem acesso à avaliação real.'
      : `Saldo habilitado para avaliação real: ${capabilities.availableCredits ?? 0}.`}</p>}
    {availabilityError && <p className="evaluation-error" role="alert">{availabilityError}</p>}
    {(availabilityError || (capabilities?.provider === 'openai' && (!capabilities.enabled || !creditAvailable))) && <button type="button"
      className="button button-secondary" disabled={busy} onClick={() => { setError(''); setRefresh(value => value + 1); }}>
      Atualizar disponibilidade
    </button>}
    {showConsent && capabilities?.enabled && capabilities.consent && <fieldset disabled={busy}>
      <label><input type="checkbox" checked={hasConsent} onChange={event => setConfirmedNotice(event.target.checked ? consentKey : null)} /> {capabilities.consent.text}</label>
      {capabilities.includeExperience && <label><input type="checkbox" checked={!!consentKey && approvedExperience === consentKey}
        onChange={event => setApprovedExperience(event.target.checked ? consentKey : null)} /> Incluir também o nível de experiência que declarei.</label>}
    </fieldset>}
    {capabilities?.provider === 'mock' && <label>Cenário do simulador
      <select value={scenario} onChange={event => setScenario(event.target.value as EvaluationScenario | 'configured')} disabled={busy}>
        <option value="configured">Padrão da organização</option>
        {scenarios.map(([value, title]) => <option key={value} value={value}>{title}</option>)}
      </select>
    </label>}
    {error && <p className="evaluation-error" role="alert">{error}</p>}
    <button type="submit" className="button button-primary" disabled={busy || !capabilities || (!canResume && (!capabilities.enabled || !creditAvailable)) || (showConsent && !hasConsent)}>
      {busy ? 'Enviando…' : canResume ? 'Retomar solicitação' : 'Solicitar avaliação'} <ArrowRight size={16} aria-hidden="true" />
    </button>
  </form>;
}

export function EvaluationsPage() {
  const { evaluationId } = useParams();
  return <AuthenticatedArea area="learner">
    {evaluationId ? <EvaluationDetailPage key={evaluationId} id={evaluationId} /> : <EvaluationHistory />}
  </AuthenticatedArea>;
}

function EvaluationHistory() {
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<{ data: EvaluationList | null; error: string }>({ data: null, error: '' });

  useEffect(() => {
    const controller = new AbortController();
    apiJson<EvaluationList>(`/api/evaluations?page=${page}&pageSize=12`, { signal: controller.signal })
      .then(data => setState({ data, error: '' }))
      .catch(error => {
        if (!controller.signal.aborted) setState({ data: null, error: errorText(error) });
      });
    return () => controller.abort();
  }, [page, reload]);

  const changePage = (next: number) => {
    setState({ data: null, error: '' });
    setPage(next);
  };

  return <section className="container evaluation-page">
    <header className="evaluation-heading">
      <div><h1>Minhas avaliações</h1><p>Acompanhe o andamento e consulte seus relatórios.</p></div>
      <Link className="button button-primary" to="/app/recordings">Gravar ou enviar <ArrowRight size={16} aria-hidden="true" /></Link>
    </header>
    {state.error && <div role="alert" className="evaluation-panel"><p>{state.error}</p><button className="button button-secondary" onClick={() => setReload(value => value + 1)}>Tentar novamente</button></div>}
    {!state.data && !state.error && <p role="status">Carregando avaliações…</p>}
    {state.data && state.data.items.length === 0 && <div className="evaluation-panel">Suas avaliações vão aparecer aqui. Envie uma gravação para começar.</div>}
    {state.data && state.data.items.length > 0 && <>
      <ul className="evaluation-list">
        {state.data.items.map(item => <li key={item.id}>
          <Link to={`/app/evaluations/${item.id}`}>
            <span className="evaluation-list-icon"><ClipboardList size={21} aria-hidden="true" /></span>
            <span className="evaluation-list-title"><strong>{item.objective}</strong><small>{dateLabel(item.createdAt)} · {clock(item.durationMicroseconds)} · {item.simulated ? 'Simulação' : 'OpenAI'}</small></span>
            <span className={`evaluation-status evaluation-status-${item.status}`}>{statusLabels[item.status]}</span>
            <ArrowRight size={17} aria-hidden="true" />
          </Link>
        </li>)}
      </ul>
      {state.data.total > state.data.pageSize && <nav className="evaluation-pagination" aria-label="Páginas de avaliações">
        <button className="button button-secondary" disabled={page === 1} onClick={() => changePage(page - 1)}>Anterior</button>
        <span>Página {page}</span>
        <button className="button button-secondary" disabled={page * state.data.pageSize >= state.data.total} onClick={() => changePage(page + 1)}>Próxima</button>
      </nav>}
    </>}
  </section>;
}

function EvaluationDetailPage({ id }: { id: string }) {
  const { org, user } = useAuth();
  const [detail, setDetail] = useState<EvaluationDetail | null>(null);
  const [error, setError] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const audio = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let next: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 2000;
    const opened = Date.now();
    setReconnecting(false);
    async function refresh() {
      try {
        const { evaluation } = await apiJson<{ evaluation: EvaluationDetail }>(`/api/evaluations/${id}`, {
          signal: controller.signal, timeoutMs: 35_000,
        });
        if (controller.signal.aborted) return;
        setDetail(evaluation);
        setError('');
        setReconnecting(false);
        retryDelay = 2000;
        if (isActive(evaluation.status)) next = setTimeout(refresh, Date.now() - opened < 15_000 ? 1500 : 5000);
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && (cause.status === 0 || cause.status === 429 || cause.status >= 500)) {
          setReconnecting(true);
          next = setTimeout(refresh, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 15_000);
          return;
        }
        setReconnecting(false);
        setDetail(null);
        setError(errorText(cause));
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(next); };
  }, [id, reload]);

  async function cancel() {
    if (cancelBusy) return;
    setCancelBusy(true);
    setCancelError('');
    try {
      await apiJson(`/api/evaluations/${id}/cancel`, { method: 'POST' });
    } catch (cause) {
      setCancelError(errorText(cause));
    } finally {
      setCancelBusy(false);
      setReload(value => value + 1);
    }
  }

  function seek(startUs: number) {
    const player = video.current ?? audio.current;
    if (!player) return;
    player.currentTime = startUs / 1_000_000;
    void player.play().catch(() => {});
  }

  const canRepeat = detail && org?.kind === 'matraca' && user?.roles.includes('student')
    && detail.purpose !== 'course' && !isActive(detail.status);
  const retrySearch = canRepeat ? new URLSearchParams({
    previousRecordingId: detail.recordingId,
    ...(detail.purpose === 'diagnostic' && org.settings.diagnosticEnabled !== false ? { purpose: 'diagnostic' } : {}),
  }) : null;
  const focusSearch = canRepeat && detail.report ? new URLSearchParams({
    sourceRecordingId: detail.recordingId, sourceEvaluationId: detail.id,
  }) : null;

  return <section className="container evaluation-page">
    <Link className="evaluation-back" to="/app/evaluations"><ArrowLeft size={16} aria-hidden="true" /> Minhas avaliações</Link>
    {error && <div role="alert" className="evaluation-panel"><p>{error}</p><button className="button button-secondary" onClick={() => setReload(value => value + 1)}>Atualizar</button></div>}
    {reconnecting && <p role="status">Reconectando para atualizar o andamento…</p>}
    {!detail && !error && !reconnecting && <p role="status">Carregando avaliação…</p>}
    {detail && <>
      <header className="evaluation-heading">
        <div>
          <h1>{detail.objective}</h1>
          <p>{detail.simulated ? 'Simulação local' : 'Avaliação com OpenAI'} · {clock(detail.durationMicroseconds)} · {dateLabel(detail.createdAt)}</p>
          {detail.activity && <p>Atividade do curso: {detail.activity.title}</p>}
          {detail.audienceScenario && <p>Cenário: {audienceLabels[detail.audienceScenario]}</p>}
        </div>
        <span className={`evaluation-status evaluation-status-${detail.status}`} role="status">{statusLabels[detail.status]}</span>
      </header>
      {isActive(detail.status) && <div className="evaluation-panel evaluation-progress">
        <Clock3 size={22} aria-hidden="true" />
        <div><h2>{detail.status === 'queued' ? 'Aguardando processamento' : 'Gerando relatório'}</h2>
          <p>{detail.credits} {detail.credits === 1 ? 'crédito reservado' : 'créditos reservados'}.{detail.attempts > 0 ? ` Tentativa ${detail.attempts} de 3.` : ''}</p>
          <p>Você pode sair e voltar por Minhas avaliações. Última atualização {dateLabel(detail.updatedAt)}.</p>
          {cancelError && <p role="alert" className="evaluation-error">{cancelError}</p>}
        </div>
        <button className="button button-secondary" onClick={() => void cancel()} disabled={cancelBusy}>{cancelBusy ? 'Cancelando…' : 'Cancelar avaliação'}</button>
      </div>}
      {detail.status === 'failed' && <div role="alert" className="evaluation-panel"><p>{detail.errorMessage}</p><Link to="/app/recordings">Voltar às gravações</Link></div>}
      {detail.status === 'cancelled' && <div role="status" className="evaluation-panel"><p>A avaliação foi cancelada e a reserva foi liberada.</p><Link to="/app/recordings">Voltar às gravações</Link></div>}
      {detail.status === 'completed' && !detail.report && <p role="status" className="evaluation-panel">O relatório foi removido pela política de retenção.</p>}
      {detail.report && <>
        {detail.mediaAvailable ? <div className="evaluation-panel evaluation-player">
          {detail.hasVideo
            ? <video ref={video} src={`/api/recordings/${detail.recordingId}/media`} controls playsInline preload="metadata" aria-label="Gravação avaliada" />
            : <audio ref={audio} src={`/api/recordings/${detail.recordingId}/media`} controls preload="metadata" aria-label="Gravação avaliada" />}
        </div> : <p role="status" className="evaluation-panel">A gravação foi removida pela política de retenção.</p>}
        <EvaluationReportContent detail={detail} onSeek={seek} />
      </>}
      {retrySearch && <section className="evaluation-panel" aria-labelledby="evaluation-next-heading">
        <h2 id="evaluation-next-heading">Próxima prática</h2>
        <p>Você pode repetir a fala ou escolher o que quer exercitar na próxima tentativa.</p>
        <div className="evaluation-next-actions">
          <Link className="button button-primary" to={`/app/recordings?${retrySearch}`}>Gravar nova tentativa <ArrowRight size={16} aria-hidden="true" /></Link>
          {focusSearch && <Link className="button button-secondary" to={`/app/routine?${focusSearch}`}>Definir meu próximo foco</Link>}
        </div>
      </section>}
    </>}
  </section>;
}

function EvaluationReportContent({ detail, onSeek }: { detail: EvaluationDetail; onSeek: (startUs: number) => void }) {
  const report = detail.report;
  if (!report) return null;
  return <div className="evaluation-report">
    <div className="evaluation-panel evaluation-summary">
      <div>
        <h2>{report.simulated ? 'Relatório simulado' : 'Relatório de oratória'}</h2>
        <p>{report.summary}</p>
        <p>{detail.activity ? `Rubrica da atividade · versão ${report.rubricVersion.match(/:v(\d+)$/)?.[1] ?? 'registrada'}` : 'Rubrica Matraca · versão 1'}</p>
        {report.overallLevel !== null && <p><strong>{report.simulated ? 'Nível simulado' : 'Nível observado'} {report.overallLevel.toLocaleString('pt-BR')}</strong> de 4</p>}
        {report.provider === 'openai' && <ul>{report.limitations.map(item => <li key={item}>{item}</li>)}</ul>}
      </div>
      <button className="button button-secondary evaluation-print" onClick={() => window.print()}><Printer size={16} aria-hidden="true" /> Imprimir</button>
    </div>
    <section>
      <h2>Critérios avaliados</h2>
      <ul className="evaluation-criteria">
        {report.observations.map(observation => {
          const criterion = detail.criteria?.find(item => item.id === observation.criterionId);
          return <li className="evaluation-panel" key={observation.criterionId}>
            <div className="evaluation-criterion-title">
              <h3>{criterion?.title ?? observation.criterionId}</h3>
              <span>{observation.level === null ? 'Sem nota neste formato' : `Nível ${observation.level} de 4 · peso ${criterion?.weight ?? 0}`}</span>
            </div>
            <p>{observation.rationale}</p>
            <p><strong>Próxima prática</strong> {observation.recommendation}</p>
            {detail.mediaAvailable && observation.evidence.map((segment, index) => <button className="button button-secondary evaluation-evidence" key={index} onClick={() => onSeek(segment.startUs)}>
              <Play size={14} aria-hidden="true" /> {clock(segment.startUs)}–{clock(segment.endUs)} <span>{segment.label}</span>
            </button>)}
          </li>;
        })}
      </ul>
    </section>
    {report.strengths.length > 0 && <section className="evaluation-panel">
      <h2>{report.simulated ? 'Destaques simulados' : 'Destaques'}</h2><ul>{report.strengths.map(item => <li key={item}>{item}</li>)}</ul>
    </section>}
    <section className="evaluation-panel">
      <h2>Plano de prática</h2><ol>{report.practicePlan.map(item => <li key={item}>{item}</li>)}</ol>
    </section>
  </div>;
}
