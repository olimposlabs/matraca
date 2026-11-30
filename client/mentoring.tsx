import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, CheckCircle2, ChevronLeft, ChevronRight, Clock3, MessageSquare, Plus, RefreshCw, Search, Target, X } from 'lucide-react';
import type { EvaluationCriterion, EvaluationReport } from '../server/evaluation/provider';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea, LogoutButton, useAuth } from './auth';
import './mentoring.css';

type Page<T> = { items: T[]; total: number; page: number; pageSize: number };
type Student = { id: string; name: string; email: string; lastMentoringAt: string | null; pendingItems: number; latestLevel: number | null };
type Detail = { student: { id: string; name: string; email: string }; permissions: { authorTeacher: boolean; managePlan: boolean; ownProgress: boolean } };
type Plan = { id: string; studentId: string; kind: 'task' | 'goal'; title: string; description: string; status: string; dueOn: string | null; mentoringSessionId: string | null; revision: number; createdAt: string };
type Session = { id: string; teacherId: string; teacherName?: string; occurredAt: string; evaluationId: string | null; difficulties: string[]; guidance: string; actions: string[]; followUpOn: string | null; supersedesId: string | null };
type Observation = { criterionId: string; note: string; level?: number | null; startUs?: number; endUs?: number };
type Review = { id: string; teacherId: string; teacherName?: string; evaluationId: string; summary: string; observations: Observation[]; supersedesId: string | null; createdAt: string };
type Evaluation = { simulated: boolean; id: string; recordingId: string; status: string; objective: string; createdAt: string; hasAudio: boolean; hasVideo: boolean; mediaAvailable: boolean; durationMicroseconds: number; overallLevel: number | null };
type EvaluationDetail = Evaluation & { criteria: EvaluationCriterion[] | null; report: EvaluationReport | null };
type History = { revision: number; snapshot: Plan; response: string; actorName: string; actorRoles: string[]; createdAt: string };
type Tab = 'plan' | 'sessions' | 'reviews' | 'evaluations';
type Action = { kind: 'session'; initial?: Session; evaluationId?: string } | { kind: 'plan'; initial?: Plan } | { kind: 'review'; evaluationId: string; initial?: Review; readOnly?: boolean } | { kind: 'history'; item: Plan };
const labels: Record<Tab, string> = { plan: 'Plano individual', sessions: 'Mentorias', reviews: 'Revisões humanas', evaluations: 'Avaliações e gravações' };
const statusLabels: Record<string, string> = { planned: 'A fazer', in_progress: 'Em prática', completed: 'Concluído', cancelled: 'Cancelado', queued: 'Na fila', processing: 'Em avaliação', failed: 'Não concluída' };
const errorMessage = (error: unknown) => error instanceof ApiError ? error.message : 'Não foi possível concluir esta ação. Tente novamente.';
const date = (value?: string | null) => value ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: value.length === 10 ? 'UTC' : undefined }).format(new Date(value.length === 10 ? `${value}T12:00:00Z` : value)) : 'Sem prazo';
const localDateTime = (value = new Date().toISOString()) => { const instant = new Date(value); return new Date(instant.getTime() - instant.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };
const lines = (value: string) => value.split('\n').map(item => item.trim()).filter(Boolean);

function Pager({ data, onChange }: { data: { page: number; pageSize: number; total: number }; onChange: (page: number) => void }) {
  return <div className="mentoring-pagination"><span>Página {data.page} de {Math.max(1, Math.ceil(data.total / data.pageSize))} · {data.total} registros</span><div><button className="button button-secondary" type="button" disabled={data.page <= 1} onClick={() => onChange(data.page - 1)}><ChevronLeft size={15} />Anterior</button><button className="button button-secondary" type="button" disabled={data.page * data.pageSize >= data.total} onClick={() => onChange(data.page + 1)}>Próxima<ChevronRight size={15} /></button></div></div>;
}
function State({ error, retry }: { error?: string | null; retry?: () => void }) {
  return <div className="mentoring-state" role={error ? 'alert' : 'status'}>{!error && <RefreshCw className="spinning" size={24} />}<p>{error ?? 'Carregando acompanhamento…'}</p>{error && retry && <button type="button" className="button button-secondary" onClick={retry}>Tentar novamente</button>}</div>;
}
function Modal({ title, children, onClose, pending = false }: { title: string; children: ReactNode; onClose: () => void; pending?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => dialog?.close(); }, []);
  return <dialog className="mentoring-dialog" ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); if (!pending) onClose(); }}><header><h2>{title}</h2><button type="button" className="icon-button" aria-label="Fechar janela" disabled={pending} onClick={onClose}><X size={22} /></button></header>{children}</dialog>;
}

export function MentoringPage({ view = 'teacher' }: { view?: 'teacher' | 'manage' | 'student' }) {
  return <AuthenticatedArea area={view === 'manage' ? 'admin' : view === 'student' ? 'learner' : 'teacher'}><MentoringConsole view={view} /></AuthenticatedArea>;
}
function MentoringConsole({ view }: { view: 'teacher' | 'manage' | 'student' }) {
  const { user, org } = useAuth();
  const [selected, setSelected] = useState<string | null>(view === 'student' ? user!.id : null);
  const [search, setSearch] = useState(''), [page, setPage] = useState(1), [version, setVersion] = useState(0);
  const [students, setStudents] = useState<Page<Student> | null>(null), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (view === 'student' || selected) return;
    const controller = new AbortController(); setStudents(null); setError(null);
    const timer = window.setTimeout(() => { void apiJson<Page<Student>>(`/api/mentoring/students?page=${page}&pageSize=10&search=${encodeURIComponent(search)}`, { signal: controller.signal }).then(setStudents).catch(problem => { if (!controller.signal.aborted) setError(errorMessage(problem)); }); }, 160);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [view, selected, search, page, version]);
  return <section className="mentoring-page container"><div className="organization-heading"><div><span className="eyebrow">{org?.name}</span><h1>{view === 'student' ? 'Seu próximo passo, acompanhado.' : 'Cada conversa faz avançar.'}</h1><p>{view === 'student' ? 'Orientações, práticas e conversas que acompanham sua evolução.' : 'Acompanhe alunos, registre orientações e transforme feedback em prática.'}</p></div><LogoutButton /></div>
    {selected ? <><div className="mentoring-back">{view !== 'student' && <button type="button" className="button button-text" onClick={() => setSelected(null)}><ArrowLeft size={16} />Voltar aos alunos</button>}</div><StudentWorkspace key={selected} studentId={selected} /></> : <div className="mentoring-panel"><div className="mentoring-panel-heading"><h2>Alunos acompanhados</h2><label className="mentoring-search"><Search size={17} /><input type="search" aria-label="Buscar aluno por nome ou e-mail" placeholder="Buscar aluno…" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} /></label></div>
      {!students || error ? <State error={error} retry={() => setVersion(value => value + 1)} /> : <><div className="mentoring-roster">{students.items.map(student => <article key={student.id}><div className="mentoring-student-icon"><MessageSquare size={23} /></div><div><h3>{student.name}</h3><p>{student.email}</p><small>{student.pendingItems} {student.pendingItems === 1 ? 'prática pendente' : 'práticas pendentes'} · {student.lastMentoringAt ? `Última mentoria: ${date(student.lastMentoringAt)}` : 'Primeira mentoria a registrar'}</small></div><button type="button" className="button button-secondary" onClick={() => setSelected(student.id)} aria-label={`Acompanhar ${student.name}`}>Acompanhar<ArrowRight size={16} /></button></article>)}</div>{students.items.length === 0 && <p className="mentoring-empty">Nenhum aluno disponível nesta busca. A atuação docente depende de aprovação e atribuição à turma.</p>}<Pager data={students} onChange={setPage} /></>}
    </div>}
  </section>;
}

function StudentWorkspace({ studentId }: { studentId: string }) {
  const { user } = useAuth();
  const [detail, setDetail] = useState<Detail | null>(null), [tab, setTab] = useState<Tab>('plan'), [page, setPage] = useState(1), [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState<{ tab: Tab; page: number; version: number; data: Page<Plan | Session | Review | Evaluation> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = loaded?.tab === tab && loaded.page === page && loaded.version === version ? loaded.data : null;
  const [action, setAction] = useState<Action | null>(null), [notice, setNotice] = useState('');
  const base = `/api/mentoring/students/${studentId}`;
  useEffect(() => {
    const controller = new AbortController(); setDetail(null); setError(null);
    void apiJson<Detail>(base, { signal: controller.signal }).then(setDetail).catch(problem => { if (!controller.signal.aborted) setError(errorMessage(problem)); });
    return () => controller.abort();
  }, [base, version]);
  useEffect(() => {
    const controller = new AbortController(); setError(null);
    const path = tab === 'evaluations' ? `/api/evaluations?studentId=${studentId}&page=${page}&pageSize=10` : `${base}/${tab}?page=${page}&pageSize=10`;
    void apiJson<Page<Plan | Session | Review | Evaluation>>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setLoaded({ tab, page, version, data });
    }).catch(problem => { if (!controller.signal.aborted) setError(errorMessage(problem)); });
    return () => controller.abort();
  }, [base, studentId, tab, page, version]);
  const saved = () => { setNotice('Acompanhamento salvo. O histórico foi preservado.'); setVersion(value => value + 1); setAction(null); };
  if (!detail || error) return <State error={error} retry={() => setVersion(value => value + 1)} />;
  const permissions = detail.permissions;
  return <div className="mentoring-workspace"><div className="mentoring-student-heading"><div><span className="eyebrow">ACOMPANHAMENTO INDIVIDUAL</span><h2>{detail.student.name}</h2><p>{detail.student.email}</p></div><div className="mentoring-actions">{permissions.authorTeacher && <button className="button button-secondary" type="button" onClick={() => setAction({ kind: 'session' })}><MessageSquare size={17} />Registrar mentoria</button>}{permissions.managePlan && <button className="button button-primary" type="button" onClick={() => setAction({ kind: 'plan' })}><Plus size={17} />Criar tarefa ou meta</button>}</div></div>
    {notice && <p className="mentoring-notice" role="status"><CheckCircle2 size={17} />{notice}</p>}
    <nav className="mentoring-tabs" aria-label="Seções de acompanhamento">{(Object.keys(labels) as Tab[]).map(key => <button type="button" key={key} aria-pressed={tab === key} onClick={() => { setTab(key); setPage(1); }}>{labels[key]}</button>)}</nav>
    {!list ? <State /> : <><div className="mentoring-cards">{list.items.map(item => {
      if (tab === 'plan') { const plan = item as Plan; return <article key={plan.id} className="mentoring-card"><div className="mentoring-card-heading"><span className="mentoring-kind"><Target size={17} />{plan.kind === 'goal' ? 'Meta' : 'Tarefa'}</span><span className={`mentoring-badge ${plan.status}`}>{statusLabels[plan.status]}</span></div><h3>{plan.title}</h3><p className="mentoring-prose">{plan.description || 'Prática definida no acompanhamento.'}</p><small><Clock3 size={14} />{date(plan.dueOn)} · Revisão {plan.revision}</small><div className="mentoring-actions">{(permissions.managePlan || permissions.ownProgress && plan.status !== 'cancelled') && <button type="button" className="button button-secondary" onClick={() => setAction({ kind: 'plan', initial: plan })}>{permissions.managePlan ? 'Editar orientação' : 'Atualizar progresso'}</button>}<button type="button" className="button button-text" onClick={() => setAction({ kind: 'history', item: plan })}>Histórico e respostas</button></div></article>; }
      if (tab === 'sessions') { const session = item as Session; return <article key={session.id} className="mentoring-card"><div className="mentoring-card-heading"><span className="mentoring-kind">Mentoria · {date(session.occurredAt)}</span>{session.supersedesId && <span className="mentoring-badge">Correção registrada</span>}</div><h3>{session.teacherName ?? 'Professor responsável'}</h3><h4>Dificuldades observadas</h4><ul>{session.difficulties.map((value, index) => <li key={index}>{value}</li>)}</ul><h4>Orientações</h4><p className="mentoring-prose">{session.guidance}</p><h4>Próximas ações</h4><ul>{session.actions.map((value, index) => <li key={index}>{value}</li>)}</ul><small>Retorno: {date(session.followUpOn)}</small><div className="mentoring-actions">{session.evaluationId && <button className="button button-secondary" type="button" onClick={() => setAction({ kind: 'review', evaluationId: session.evaluationId!, readOnly: true })}>Ver gravação de referência</button>}{permissions.authorTeacher && session.teacherId === user?.id && <button className="button button-text" type="button" onClick={() => setAction({ kind: 'session', initial: session })}>Adicionar correção</button>}</div></article>; }
      if (tab === 'reviews') { const review = item as Review; return <article key={review.id} className="mentoring-card"><div className="mentoring-card-heading"><span className="mentoring-kind">Apreciação humana</span><small>{date(review.createdAt)}</small></div><h3>{review.teacherName ?? 'Professor responsável'}</h3><p className="mentoring-prose">{review.summary}</p><small>{review.observations.length} observações{review.supersedesId ? ' · Correção de revisão anterior' : ''}</small><div className="mentoring-actions"><button className="button button-secondary" type="button" onClick={() => setAction({ kind: 'review', evaluationId: review.evaluationId, initial: review, readOnly: true })}>Ver observações e trechos</button>{permissions.authorTeacher && review.teacherId === user?.id && <button className="button button-text" type="button" onClick={() => setAction({ kind: 'review', evaluationId: review.evaluationId, initial: review })}>Adicionar correção</button>}</div></article>; }
      const evaluation = item as Evaluation; return <article key={evaluation.id} className="mentoring-card"><div className="mentoring-card-heading"><span className="mentoring-kind">{evaluation.simulated ? 'Avaliação de IA simulada' : 'Avaliação com OpenAI'}</span><span className="mentoring-badge">{statusLabels[evaluation.status] ?? evaluation.status}</span></div><h3>{evaluation.objective}</h3><p>{date(evaluation.createdAt)} · {(evaluation.durationMicroseconds / 1_000_000).toFixed(1)} segundos</p>{evaluation.status === 'completed' && <div className="mentoring-actions"><button className="button button-secondary" type="button" onClick={() => setAction({ kind: 'review', evaluationId: evaluation.id, readOnly: !permissions.authorTeacher })}>{permissions.authorTeacher ? 'Revisar gravação' : 'Ver gravação e relatório'}</button>{permissions.authorTeacher && <button className="button button-text" type="button" onClick={() => setAction({ kind: 'session', evaluationId: evaluation.id })}>Registrar mentoria sobre ela</button>}</div>}</article>;
    })}</div>{list.items.length === 0 && <p className="mentoring-empty">Ainda não há registros nesta seção. As práticas e orientações aparecerão aqui.</p>}<Pager data={list} onChange={setPage} /></>}
    {action?.kind === 'session' && <SessionForm studentId={studentId} initial={action.initial} evaluationId={action.evaluationId} onClose={() => setAction(null)} saved={saved} />}
    {action?.kind === 'plan' && <PlanForm studentId={studentId} initial={action.initial} manage={permissions.managePlan} onClose={() => setAction(null)} saved={saved} />}
    {action?.kind === 'history' && <PlanHistory item={action.item} onClose={() => setAction(null)} />}
    {action?.kind === 'review' && <ReviewForm evaluationId={action.evaluationId} initial={action.initial} readOnly={action.readOnly} onClose={() => setAction(null)} saved={saved} />}
  </div>;
}

function SessionForm({ studentId, initial, evaluationId, onClose, saved }: { studentId: string; initial?: Session; evaluationId?: string; onClose: () => void; saved: () => void }) {
  const [clientKey] = useState(() => crypto.randomUUID()), [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
  const [occurredAt, setOccurredAt] = useState(() => localDateTime(initial?.occurredAt)), [difficulties, setDifficulties] = useState(initial?.difficulties.join('\n') ?? ''), [guidance, setGuidance] = useState(initial?.guidance ?? ''), [actions, setActions] = useState(initial?.actions.join('\n') ?? ''), [followUpOn, setFollowUpOn] = useState(initial?.followUpOn ?? '');
  async function submit(event: FormEvent) {
    event.preventDefault(); if (pending) return; setPending(true); setError(null);
    try { await apiJson(`/api/mentoring/students/${studentId}/sessions`, { method: 'POST', body: { clientKey, occurredAt: new Date(occurredAt).toISOString(), difficulties: lines(difficulties), guidance, actions: lines(actions), followUpOn: followUpOn || null,
      ...(evaluationId ?? initial?.evaluationId ? { evaluationId: evaluationId ?? initial?.evaluationId } : {}), ...(initial ? { supersedesId: initial.id } : {}) } }); saved(); } catch (problem) { setError(errorMessage(problem)); setPending(false); }
  }
  return <Modal title={initial ? 'Adicionar correção de mentoria' : 'Registrar mentoria'} onClose={onClose} pending={pending}><form className="mentoring-form" onSubmit={submit}>{initial && <p>A correção cria um novo registro e mantém o original no histórico.</p>}<label>Data e horário<input type="datetime-local" required value={occurredAt} onChange={event => setOccurredAt(event.target.value)} disabled={pending} /></label><label>Dificuldades observadas<textarea required maxLength={10000} rows={3} value={difficulties} onChange={event => setDifficulties(event.target.value)} disabled={pending} /><small>Uma dificuldade por linha.</small></label><label>Orientações<textarea required maxLength={10000} rows={4} value={guidance} onChange={event => setGuidance(event.target.value)} disabled={pending} /></label><label>Ações combinadas<textarea required maxLength={10000} rows={3} value={actions} onChange={event => setActions(event.target.value)} disabled={pending} /><small>Uma ação por linha. As tarefas do plano podem ser cadastradas após a conversa.</small></label><label>Prazo de acompanhamento<input type="date" value={followUpOn} onChange={event => setFollowUpOn(event.target.value)} disabled={pending} /></label>{error && <p role="alert" className="form-error">{error}</p>}<button className="button button-primary" type="submit" disabled={pending}>{pending ? 'Registrando…' : 'Registrar mentoria'}</button></form></Modal>;
}

function PlanForm({ studentId, initial, manage, onClose, saved }: { studentId: string; initial?: Plan; manage: boolean; onClose: () => void; saved: () => void }) {
  const [clientKey] = useState(() => crypto.randomUUID()), [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null), [conflict, setConflict] = useState(false);
  const [revision, setRevision] = useState(initial?.revision ?? 1), [kind, setKind] = useState(initial?.kind ?? 'task'), [title, setTitle] = useState(initial?.title ?? ''), [description, setDescription] = useState(initial?.description ?? ''), [dueOn, setDueOn] = useState(initial?.dueOn ?? ''), [status, setStatus] = useState(initial?.status ?? 'planned'), [response, setResponse] = useState('');
  async function reloadCurrent() {
    if (!initial) return; setPending(true);
    try { const current = (await apiJson<Page<History>>(`/api/mentoring/plan/${initial.id}/history?pageSize=1`)).items[0].snapshot; setRevision(current.revision); setTitle(current.title); setDescription(current.description); setDueOn(current.dueOn ?? ''); setStatus(current.status); setConflict(false); setError(null); } catch (problem) { setError(errorMessage(problem)); } finally { setPending(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (pending || conflict) return; setPending(true); setError(null);
    try { await apiJson(initial ? `/api/mentoring/plan/${initial.id}` : `/api/mentoring/students/${studentId}/plan`, { method: initial ? 'PATCH' : 'POST', body: initial
      ? { expectedRevision: revision, status, response, ...(manage ? { title, description, dueOn: dueOn || null } : {}) }
      : { clientKey, kind, title, description, dueOn: dueOn || null } }); saved(); }
    catch (problem) { setError(errorMessage(problem)); setConflict(problem instanceof ApiError && problem.status === 409); setPending(false); }
  }
  return <Modal title={initial ? manage ? 'Editar orientação' : 'Atualizar progresso' : 'Criar tarefa ou meta'} onClose={onClose} pending={pending}><form className="mentoring-form" onSubmit={submit}>{!manage && initial && <div><h3>{initial.title}</h3><p>{initial.description}</p></div>}{manage && <>{!initial && <label>Tipo<select value={kind} onChange={event => setKind(event.target.value as Plan['kind'])} disabled={pending}><option value="task">Tarefa de prática</option><option value="goal">Meta de desenvolvimento</option></select></label>}<label>Título<input required maxLength={180} value={title} onChange={event => setTitle(event.target.value)} disabled={pending} /></label><label>Orientação<textarea rows={4} maxLength={5000} value={description} onChange={event => setDescription(event.target.value)} disabled={pending} /></label><label>Prazo<input type="date" value={dueOn} onChange={event => setDueOn(event.target.value)} disabled={pending} /></label></>}{initial && <><label>Estado<select value={status} onChange={event => setStatus(event.target.value)} disabled={pending}>{['planned', 'in_progress', 'completed', ...(manage ? ['cancelled'] : [])].map(value => <option key={value} value={value}>{statusLabels[value]}</option>)}</select></label><label>{manage ? 'Comentário sobre a atualização' : 'Como foi a prática?'}<textarea rows={4} maxLength={5000} value={response} onChange={event => setResponse(event.target.value)} disabled={pending} /></label></>}{error && <p className="form-error" role="alert">{error}</p>}{conflict && <div className="mentoring-conflict"><p>Seu texto permanece nesta janela. Recarregar substitui os campos pela versão atual; a resposta digitada é preservada.</p><button className="button button-secondary" type="button" disabled={pending} onClick={() => void reloadCurrent()}>Recarregar versão atual</button></div>}<button className="button button-primary" type="submit" disabled={pending || conflict}>{pending ? 'Salvando…' : initial ? 'Salvar atualização' : 'Criar item do plano'}</button></form></Modal>;
}

function PlanHistory({ item, onClose }: { item: Plan; onClose: () => void }) {
  const [data, setData] = useState<Page<History> | null>(null), [page, setPage] = useState(1), [attempt, setAttempt] = useState(0), [error, setError] = useState<string | null>(null);
  useEffect(() => { const controller = new AbortController(); setData(null); setError(null); void apiJson<Page<History>>(`/api/mentoring/plan/${item.id}/history?page=${page}&pageSize=10`, { signal: controller.signal }).then(setData).catch(problem => { if (!controller.signal.aborted) setError(errorMessage(problem)); }); return () => controller.abort(); }, [item.id, page, attempt]);
  return <Modal title={`Histórico: ${item.title}`} onClose={onClose}>{!data || error ? <State error={error} retry={() => setAttempt(value => value + 1)} /> : <><ol className="mentoring-timeline">{data.items.map(entry => <li key={entry.revision}><div><strong>{entry.actorName}</strong><small>{date(entry.createdAt)} · Revisão {entry.revision}</small></div><h3>{entry.snapshot.title}</h3><p>{statusLabels[entry.snapshot.status]} · {date(entry.snapshot.dueOn)}</p><p className="mentoring-prose">{entry.snapshot.description}</p>{entry.response && <blockquote>{entry.response}</blockquote>}</li>)}</ol><Pager data={data} onChange={setPage} /></>}</Modal>;
}

function ReviewForm({ evaluationId, initial, readOnly = false, onClose, saved }: { evaluationId: string; initial?: Review; readOnly?: boolean; onClose: () => void; saved: () => void }) {
  const [evaluation, setEvaluation] = useState<EvaluationDetail | null>(null);
  const [error, setError] = useState<string | null>(null), [attempt, setAttempt] = useState(0), [pending, setPending] = useState(false);
  const [clientKey] = useState(() => crypto.randomUUID());
  const [summary, setSummary] = useState(initial?.summary ?? ''), [observations, setObservations] = useState<Observation[]>(initial?.observations ?? []);
  const player = useRef<HTMLMediaElement | null>(null);
  const criteria = evaluation?.criteria ?? [];
  const report = evaluation?.report;
  const hasMedia = evaluation?.mediaAvailable && (evaluation.hasVideo || evaluation.hasAudio);
  const canReview = !readOnly && evaluation?.status === 'completed' && !!report && criteria.length > 0;

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void apiJson<{ evaluation: EvaluationDetail }>(`/api/evaluations/${evaluationId}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setEvaluation(result.evaluation);
        const firstCriterion = result.evaluation.criteria?.[0];
        if (!initial && firstCriterion) setObservations([{ criterionId: firstCriterion.id, note: '' }]);
      })
      .catch(problem => { if (!controller.signal.aborted) setError(errorMessage(problem)); });
    return () => controller.abort();
  }, [evaluationId, initial, attempt]);

  const criterionTitle = (id: string) => criteria.find(criterion => criterion.id === id)?.title ?? id;
  const change = (index: number, patch: Partial<Observation>) =>
    setObservations(current => current.map((item, position) => position === index ? { ...item, ...patch } : item));
  function seek(microseconds: number) {
    if (!player.current) return;
    player.current.currentTime = microseconds / 1_000_000;
    player.current.focus();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !canReview) return;
    setPending(true);
    setError(null);
    try {
      await apiJson(`/api/mentoring/evaluations/${evaluationId}/reviews`, { method: 'POST', body: { clientKey, summary, observations, ...(initial ? { supersedesId: initial.id } : {}) } });
      saved();
    } catch (problem) {
      setError(errorMessage(problem));
      setPending(false);
    }
  }

  const title = readOnly ? 'Gravação e apreciação' : initial ? 'Adicionar correção de revisão' : 'Revisar gravação';
  const mediaSource = evaluation ? `/api/recordings/${evaluation.recordingId}/media` : undefined;
  return <Modal title={title} onClose={onClose} pending={pending}>
    {!evaluation ? <State error={error} retry={() => setAttempt(value => value + 1)} /> : <>
      <div className="mentoring-media">
        <h3>{evaluation.objective}</h3>
        {hasMedia ? <>
          {evaluation.hasVideo
            ? <video controls preload="metadata" ref={node => { player.current = node; }} src={mediaSource} />
            : <audio controls preload="metadata" ref={node => { player.current = node; }} src={mediaSource} />}
          <small>Duração verificada: {(evaluation.durationMicroseconds / 1_000_000).toFixed(3)} segundos</small>
        </> : <p>Gravação indisponível.</p>}
        {!report && <p>Relatório original indisponível.</p>}
        {!readOnly && !canReview && <p>Uma nova revisão exige o relatório e os critérios originais.</p>}
      </div>
      {report && <details className="mentoring-ai">
        <summary>Relatório original da IA · {report.simulated ? 'simulação' : 'OpenAI'}</summary>
        <p>{report.summary}</p>
        <small>Rubrica: {report.rubricVersion}</small>
        {report.observations.map((item, index) => <p key={index}><strong>{criterionTitle(item.criterionId)}: </strong>{item.rationale}</p>)}
      </details>}
      {initial && !canReview && <div className="mentoring-form">
        <h3>Apreciação humana · {initial.teacherName ?? 'Professor responsável'}</h3>
        <p className="mentoring-prose">{initial.summary}</p>
        {initial.observations.map((item, index) => <article className="mentoring-observation" key={index}>
          <strong>{criterionTitle(item.criterionId)}{item.level != null ? ` · Nível ${item.level}` : ''}</strong>
          <p>{item.note}</p>
          {item.startUs !== undefined && item.endUs !== undefined && (
            hasMedia ? <button type="button" className="button button-secondary" onClick={() => seek(item.startUs!)}>Ir para {(item.startUs / 1_000_000).toFixed(3)}s – {(item.endUs / 1_000_000).toFixed(3)}s</button>
              : <small>Trecho registrado: {(item.startUs / 1_000_000).toFixed(3)}s – {(item.endUs / 1_000_000).toFixed(3)}s</small>
          )}
        </article>)}
      </div>}
      {canReview && <form className="mentoring-form" onSubmit={submit}>
        <p>A revisão é assinada por você e preserva o relatório original da IA.</p>
        <label>Apreciação geral<textarea required maxLength={10000} rows={3} value={summary} onChange={event => setSummary(event.target.value)} disabled={pending} /></label>
        {observations.map((item, index) => <fieldset className="mentoring-observation" key={index}>
          <legend>Observação {index + 1}</legend>
          <div className="mentoring-form-columns">
            <label>Critério<select value={item.criterionId} onChange={event => change(index, { criterionId: event.target.value, level: undefined })} disabled={pending}>
              {criteria.map(criterion => <option key={criterion.id} value={criterion.id}>{criterion.title}</option>)}
            </select></label>
            <label>Nível observado<select value={item.level ?? ''} onChange={event => change(index, { level: event.target.value ? Number(event.target.value) : null })} disabled={pending}>
              <option value="">Sem atribuir nível</option>
              {[1, 2, 3, 4].map(level => <option value={level} key={level}>{level} · {criteria.find(criterion => criterion.id === item.criterionId)?.descriptors[level - 1]}</option>)}
            </select></label>
          </div>
          <label>Observação<textarea required maxLength={5000} rows={3} value={item.note} onChange={event => change(index, { note: event.target.value })} disabled={pending} /></label>
          {hasMedia ? <div className="mentoring-form-columns">
            <label>Início do trecho (segundos)<input type="number" min="0" max={evaluation.durationMicroseconds / 1_000_000} step="0.001" value={item.startUs === undefined ? '' : item.startUs / 1_000_000} onChange={event => change(index, { startUs: event.target.value === '' ? undefined : Math.round(Number(event.target.value) * 1_000_000) })} disabled={pending} /></label>
            <label>Fim do trecho (segundos)<input type="number" min="0.001" max={evaluation.durationMicroseconds / 1_000_000} step="0.001" value={item.endUs === undefined ? '' : item.endUs / 1_000_000} onChange={event => change(index, { endUs: event.target.value === '' ? undefined : Math.round(Number(event.target.value) * 1_000_000) })} disabled={pending} /></label>
          </div> : item.startUs !== undefined && item.endUs !== undefined && <small>Trecho registrado: {(item.startUs / 1_000_000).toFixed(3)}s – {(item.endUs / 1_000_000).toFixed(3)}s</small>}
          <div className="mentoring-actions">
            {hasMedia && <button type="button" className="button button-text" disabled={pending} onClick={() => change(index, { startUs: Math.round((player.current?.currentTime ?? 0) * 1000) * 1000 })}>Usar instante atual como início</button>}
            {(hasMedia || item.startUs !== undefined) && <button type="button" className="button button-text" disabled={pending} onClick={() => change(index, { startUs: undefined, endUs: undefined })}>Sem trecho específico</button>}
            {observations.length > 1 && <button type="button" className="button button-text" disabled={pending} onClick={() => setObservations(current => current.filter((_, position) => position !== index))}>Remover observação</button>}
          </div>
        </fieldset>)}
        <button type="button" className="button button-secondary" disabled={pending || observations.length >= 80} onClick={() => setObservations(current => [...current, { criterionId: criteria[0].id, note: '' }])}><Plus size={16} />Adicionar observação</button>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button button-primary" type="submit" disabled={pending}>{pending ? 'Registrando…' : 'Registrar revisão humana'}</button>
      </form>}
    </>}
  </Modal>;
}
