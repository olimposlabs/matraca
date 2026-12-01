import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { ArrowRight, AudioLines, Check, Compass, RefreshCw, Target, Users, Wallet } from 'lucide-react';
import type { ClientOnboarding, PracticeGoal } from '../server/practice-goals';
import type { MarketplaceUpcomingService } from '../server/marketplace-order-attention-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea, LogoutButton, useAuth } from './auth';
import { journeyIntents, readJourneyIntent, type JourneyIntent } from './journey-intent';
import type { PracticeNextAction } from '../server/client-practice-insights';
import { NextPractice } from './practice-next-action';
import { mentorServices } from './mentor-shared';
import { ServiceAttention } from './service-attention';
import './avulso-journey.css';

type Onboarding = Omit<ClientOnboarding, 'completedAt'> & { completedAt: string | null };
type Goal = Omit<PracticeGoal, 'createdAt' | 'updatedAt'> & { createdAt: string; updatedAt: string };
type JourneyDraft = { onboarding: Onboarding; goal: Goal | null };
type Today = JourneyDraft & {
  nextAction: PracticeNextAction;
  marketplaceSuggestionsEnabled: boolean;
  wallet: { balance: number; reserved: number; available: number };
  courses: { enabled: boolean; state: 'disabled' | 'none' | 'available'; activeCount: number };
  lastEvaluation: { id: string; recordingId: string; goalId: string | null; status: string; provider: 'mock' | 'openai'; reportState: 'none' | 'available' | 'removed'; createdAt: string } | null;
};
const failureMessage = (cause: unknown) => cause instanceof ApiError ? cause.message : 'Não foi possível salvar agora. Tente novamente.';
const goalDate = (value: string) => new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${value}T12:00:00Z`));
const practicePath = (goal: Goal | null, diagnostic = false) => {
  const params = new URLSearchParams(diagnostic ? { purpose: 'diagnostic' } : {});
  if (goal?.objective) params.set('goalId', goal.id);
  return `/app/recordings${params.size ? `?${params}` : ''}`;
};
function NativeRealm({ children }: { children: ReactNode }) {
  const { org } = useAuth();
  return org?.kind === 'matraca' ? children : <Navigate to="/app/journey" replace />;
}
export function ClientArea({ children }: { children: ReactNode }) {
  return <AuthenticatedArea area="learner"><NativeRealm>{children}</NativeRealm></AuthenticatedArea>;
}
export function RequestState({ error, retry, label }: { error: string | null; retry: () => void; label: string }) {
  return <div className="avulso-request-state" role={error ? 'alert' : 'status'}><RefreshCw size={24} className={error ? '' : 'spinning'} aria-hidden="true" /><h2>{error ? `Não foi possível consultar ${label}.` : `Preparando ${label}…`}</h2>{error && <><p>{error}</p><button className="button button-secondary" type="button" onClick={retry}>Tentar novamente</button></>}</div>;
}
export function useJourneyRead<Value>(path: string) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    path: string; revision: number; data: Value | null; error: string | null; status: number | null;
  } | null>(null);
  const retry = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    void apiJson<Value>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ path, revision, data, error: null, status: null });
    }).catch(cause => {
      if (!controller.signal.aborted) setResult({ path, revision, data: null, error: failureMessage(cause),
        status: cause instanceof ApiError ? cause.status : null });
    });
    return () => controller.abort();
  }, [path, revision]);
  const current = result?.path === path && result.revision === revision ? result : null;
  return { data: current?.data ?? null, error: current?.error ?? null, status: current?.status ?? null, retry };
}

export function useVisibleJourneyRead<Value>(path: string) {
  const read = useJourneyRead<Value>(path);
  const [visible, setVisible] = useState(() => !document.hidden);
  const retry = read.retry;
  useEffect(() => {
    function onFocus() { if (!document.hidden) retry(); }
    function onVisibility() {
      const shown = !document.hidden;
      if (shown) retry();
      setVisible(shown);
    }
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [retry]);
  return visible ? read : { ...read, data: null, error: null, status: null };
}

export function TodayPage() { return <ClientArea><TodayContent /></ClientArea>; }
function TodayContent() {
  const { org, user } = useAuth();
  const { data, error, retry } = useJourneyRead<{ today: Today }>('/api/me/today');
  const today = data?.today;
  const goal = today?.goal ?? null;
  const report = today?.lastEvaluation;
  return <section className="avulso-page container"><header className="avulso-heading"><div><span className="eyebrow">UM PASSO QUE CABE NO SEU DIA</span><h1>Hoje</h1><p>Olá, {user?.name.split(' ')[0]}. Escolha o que você quer colocar em prática.</p></div><Link className="button button-primary" to={practicePath(goal)}>Praticar<AudioLines size={17} aria-hidden="true" /></Link></header>
    {!today || error ? <><RequestState error={error} retry={retry} label="seu próximo passo" /><p className="avulso-muted">Você pode abrir o estúdio e fazer uma prática livre enquanto isso.</p></> : <>
      <div className="avulso-today-grid"><article className="avulso-next-card"><span className="feature-icon icon-peach"><Target size={25} aria-hidden="true" /></span><span className="eyebrow">{today.onboarding.intent ? journeyIntents[today.onboarding.intent].title : 'O QUE IMPORTA PARA VOCÊ'}</span>
        <h2>{goal?.objective || 'Qual fala você quer preparar?'}</h2>
        {goal?.objective ? <><p>{goal.situation || 'Seu objetivo está pronto para orientar uma prática.'}{goal.audience ? ` · Público: ${goal.audience}` : ''}</p>{goal.targetDate && <p className="avulso-target-date">Data prevista: {goalDate(goal.targetDate)}</p>}<div className="avulso-actions"><Link className="button button-primary" to={practicePath(goal)}>Praticar este objetivo<ArrowRight size={16} aria-hidden="true" /></Link><Link className="button button-text" to="/app/onboarding?step=goal">Editar objetivo</Link></div></>
          : <><p>Descreva uma situação real ou comece com uma prática livre. Você não precisa estar em uma turma nem comprar um curso.</p><Link className="button button-primary" to="/app/onboarding">{today.onboarding.stage === 'not_started' ? 'Preparar meu objetivo' : 'Continuar meu objetivo'}<ArrowRight size={16} aria-hidden="true" /></Link></>}
        {goal?.objective && today.onboarding.stage !== 'completed' && <Link className="avulso-inline-link" to="/app/onboarding?step=preferences">Continuar minha preparação</Link>}
      </article><aside className="avulso-wallet-card"><Wallet size={23} aria-hidden="true" /><h2>Saldo disponível</h2><strong data-testid="today-available">{today.wallet.available.toLocaleString('pt-BR')}</strong><p>{today.wallet.available === 1 ? 'crédito para avaliação' : 'créditos para avaliação'}</p>{today.wallet.reserved > 0 && <p>{today.wallet.reserved} {today.wallet.reserved === 1 ? 'crédito reservado' : 'créditos reservados'} em avaliações.</p>}<p>{today.wallet.available === 0 ? 'Você pode praticar e salvar sua gravação sem pedir uma avaliação.' : 'Salvar a gravação não usa créditos. Confira o consumo antes de avaliar.'}</p><Link className="avulso-inline-link" to="/app/wallet">Minha carteira<ArrowRight size={15} aria-hidden="true" /></Link>{today.wallet.available === 0 && <Link className="avulso-inline-link" to={practicePath(goal)}>Praticar sem avaliação<ArrowRight size={15} aria-hidden="true" /></Link>}</aside></div>
      {today.nextAction && <NextPractice action={today.nextAction} />}
      <TodayService key={`${org?.id}:${user?.id}`} />
      {today.onboarding.intent === 'build_habit' && <div className="avulso-callout"><Compass size={22} aria-hidden="true" /><div><h2>Uma prática de cada vez.</h2><p>{today.onboarding.availableMinutes ? `Você reservou ${today.onboarding.availableMinutes} minutos para praticar. ` : ''}Escolha uma fala curta, grave e ouça o que gostaria de melhorar.</p></div></div>}
      {today.marketplaceSuggestionsEnabled && today.onboarding.marketplaceSuggestions && today.onboarding.intent === 'find_mentor' && <HumanHelp />}
      <nav className="avulso-practice-shortcuts" aria-label="Organizar minha prática"><Link to="/app/routine">Minha rotina<ArrowRight size={15} aria-hidden="true" /></Link><Link to="/app/practice-models">Modelos de prática<ArrowRight size={15} aria-hidden="true" /></Link><Link to="/app/weekly-review">Revisão da semana<ArrowRight size={15} aria-hidden="true" /></Link></nav>
      <div className="avulso-secondary-grid"><article className="avulso-card"><span className="eyebrow">SUAS TENTATIVAS</span><h2>{report?.reportState === 'removed' ? 'O relatório anterior não está mais disponível.' : report ? 'Retome sua última avaliação.' : 'Sua primeira prática começa aqui.'}</h2>
        {report ? <><p>{report.reportState === 'removed' ? 'O conteúdo foi removido conforme a retenção. O histórico continua registrado; faça uma nova prática quando quiser.' : report.status === 'completed' && report.reportState === 'available' ? `Consulte as observações da sua ${report.provider === 'mock' ? 'avaliação simulada' : 'avaliação por IA'} antes da próxima tentativa.` : ['queued', 'processing'].includes(report.status) ? 'Sua avaliação está em andamento. Você pode acompanhar o estado do pedido.' : 'Consulte o estado da avaliação para decidir seu próximo passo.'}</p><Link className="avulso-inline-link" to={`/app/evaluations/${report.id}`}>{report.reportState === 'available' ? 'Abrir relatório' : 'Ver estado da avaliação'}<ArrowRight size={15} aria-hidden="true" /></Link></>
          : <><p>Grave uma fala e confira a prévia. Você escolhe depois se quer solicitar uma avaliação.</p>{org?.settings.diagnosticEnabled !== false && <Link className="avulso-inline-link" to={practicePath(goal, true)}>Conhecer meu ponto de partida<ArrowRight size={15} aria-hidden="true" /></Link>}</>}
      </article><article className="avulso-card"><span className="eyebrow">CONTEÚDO PARA APOIAR</span><h2>{today.courses.state === 'available' ? 'Seus materiais continuam aqui.' : today.courses.state === 'disabled' ? 'Seu espaço de prática está aberto.' : 'Comece sem depender de um curso.'}</h2><p>{today.courses.state === 'available' ? today.courses.activeCount > 0 ? `${today.courses.activeCount} ${today.courses.activeCount === 1 ? 'curso em andamento' : 'cursos em andamento'} para você retomar.` : 'Seus cursos concluídos continuam disponíveis para revisão.' : today.courses.state === 'disabled' ? 'Os cursos estão desativados neste espaço. Seu objetivo, suas gravações e sua evolução continuam acessíveis.' : 'Você ainda não tem cursos. Prepare seu objetivo e pratique uma situação do seu dia a dia.'}</p>{today.courses.enabled && <Link className="avulso-inline-link" to="/app/courses">Meus cursos<ArrowRight size={15} aria-hidden="true" /></Link>}<Link className="avulso-inline-link" to="/account">Ver minha conta<ArrowRight size={15} aria-hidden="true" /></Link></article></div>
    </>}
  </section>;
}
function TodayService() {
  const { data, error, retry } = useJourneyRead<{ service: MarketplaceUpcomingService | null }>('/api/marketplace/me/orders/attention');
  useEffect(() => {
    function onVisibility() { if (!document.hidden) retry(); }
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [retry]);
  if (error) return <RequestState error={error} retry={retry} label="seu próximo atendimento" />;
  if (!data?.service) return null;
  const { orderId, serviceType, attention } = data.service;
  const orderPath = `/app/services/${orderId}`;
  return <article className="avulso-card">
    <h2>Próximo passo em {mentorServices[serviceType].toLocaleLowerCase('pt-BR')}</h2>
    <ServiceAttention attention={attention} />
    <div className="avulso-actions">
      <Link className="button button-secondary" to={orderPath}>Acompanhar pedido<ArrowRight size={16} aria-hidden="true" /></Link>
      {(attention.state === 'operation' || attention.overdue) && (
        <Link className="button button-text" to={`${orderPath}#service-cases`}>Ajuda com este atendimento</Link>
      )}
    </div>
  </article>;
}
function HumanHelp() {
  return <section className="avulso-human-help"><Users size={24} aria-hidden="true" /><div><span className="eyebrow">AJUDA PARA O SEU OBJETIVO</span><h2>Existem formas diferentes de acompanhar você.</h2><p>Aula particular para preparar uma ocasião, avaliação humana de uma gravação ou mentoria com um plano de desenvolvimento.</p><Link className="avulso-inline-link" to="/offers">Conhecer os serviços dos mentores<ArrowRight size={15} aria-hidden="true" /></Link><Link className="avulso-inline-link" to="/app/requests/new">Publicar meu pedido de ajuda<ArrowRight size={15} aria-hidden="true" /></Link></div></section>;
}

export function OnboardingPage() { return <ClientArea><OnboardingContent /></ClientArea>; }
function OnboardingContent() {
  const { data, error, retry } = useJourneyRead<JourneyDraft>('/api/me/onboarding');
  return <section className="avulso-page container"><header className="avulso-heading"><div><span className="eyebrow">NO SEU RITMO</span><h1>Prepare seu próximo passo.</h1><p>Preencha o que fizer sentido agora. Você pode salvar, sair e continuar depois.</p></div><Link className="button button-text" to="/app/today">Ir para Hoje</Link></header>{!data || error ? <RequestState error={error} retry={retry} label="sua preparação" /> : <OnboardingForm initial={data} reload={retry} />}</section>;
}
const steps = ['intent', 'goal', 'preferences'] as const;
type Step = typeof steps[number];
const stepTitles: Record<Step, string> = { intent: 'Por onde começar', goal: 'Sua próxima fala', preferences: 'Seu jeito de praticar' };
function OnboardingForm({ initial, reload }: { initial: JourneyDraft; reload: () => void }) {
  const [params, setParams] = useSearchParams(), navigate = useNavigate();
  const [onboarding, setOnboarding] = useState(initial.onboarding), [goal, setGoal] = useState(initial.goal);
  const [intent, setIntent] = useState<JourneyIntent | null>(readJourneyIntent(params.toString()) ?? initial.onboarding.intent);
  const [objective, setObjective] = useState(initial.goal?.objective ?? ''), [situation, setSituation] = useState(initial.goal?.situation ?? '');
  const [audience, setAudience] = useState(initial.goal?.audience ?? ''), [message, setMessage] = useState(initial.goal?.message ?? '');
  const [desiredOutcome, setDesiredOutcome] = useState(initial.goal?.desiredOutcome ?? ''), [targetDate, setTargetDate] = useState(initial.goal?.targetDate ?? '');
  const [experience, setExperience] = useState(initial.onboarding.experience ?? ''), [availableMinutes, setAvailableMinutes] = useState(initial.onboarding.availableMinutes?.toString() ?? ''), [preferredMedia, setPreferredMedia] = useState(initial.onboarding.preferredMedia ?? '');
  const [marketplaceSuggestions, setMarketplaceSuggestions] = useState(initial.onboarding.marketplaceSuggestions);
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null), [conflict, setConflict] = useState(false);
  const clientKey = useRef(crypto.randomUUID());
  const stepHeading = useRef<HTMLHeadingElement>(null), errorPanel = useRef<HTMLDivElement>(null);
  const requestedStep = params.get('step');
  const step: Step = steps.includes(requestedStep as Step) ? requestedStep as Step : !onboarding.intent ? 'intent' : !goal?.objective ? 'goal' : onboarding.stage === 'completed' ? 'goal' : 'preferences';
  useEffect(() => { stepHeading.current?.focus(); }, [step]);
  useEffect(() => { if (error) errorPanel.current?.focus(); }, [error]);
  const go = (next: Step) => { setError(null); setParams({ step: next, ...(intent ? { intent } : {}) }); };
  async function save(exit: boolean, complete = false) {
    if (pending) return;
    setPending(true); setError(null); setConflict(false);
    try {
      let current = onboarding;
      if (step === 'goal') {
        const fields = { objective: objective.trim() || null, situation: situation.trim() || null, audience: audience.trim() || null, message: message.trim() || null, desiredOutcome: desiredOutcome.trim() || null, targetDate: targetDate || null };
        const result = await apiJson<{ goal: Goal; onboarding: Onboarding }>(goal ? `/api/me/goals/${goal.id}` : '/api/me/goals', { method: goal ? 'PATCH' : 'POST', body: { ...fields, ...(goal ? { expectedRevision: goal.revision } : { clientKey: clientKey.current, expectedOnboardingRevision: onboarding.revision }) } });
        setGoal(result.goal);
        if (result.onboarding.currentGoalId !== result.goal.id) throw new ApiError(409, 'Seu objetivo atual mudou em outro acesso. Recarregue para continuar.');
        // Updating a goal does not refresh the separately edited preferences.
        // Keep their original revision so another tab's changes still conflict.
        if (!goal) {
          if (result.onboarding.revision !== onboarding.revision + 1) throw new ApiError(409, 'Sua preparação mudou em outro acesso. Recarregue para continuar.');
          setOnboarding(result.onboarding);
        }
      } else {
        if (complete && (!intent || !goal?.objective)) throw new ApiError(400, 'Escolha por onde começar e descreva seu objetivo antes de concluir. Você também pode salvar e continuar depois.');
        const preferences = { experience: experience || null, availableMinutes: availableMinutes === '' ? null : Number(availableMinutes),
          preferredMedia: preferredMedia || null, marketplaceSuggestions };
        const result = await apiJson<JourneyDraft>('/api/me/onboarding', { method: 'PUT', body: {
          expectedRevision: current.revision, ...(step === 'intent' ? { intent } : preferences), ...(complete ? { complete: true } : {}),
        } });
        setOnboarding(result.onboarding); current = result.onboarding;
      }
      if (exit || complete) navigate('/app/today');
      else go(step === 'intent' ? 'goal' : 'preferences');
    } catch (cause) { setError(failureMessage(cause)); setConflict(cause instanceof ApiError && cause.status === 409); }
    finally { setPending(false); }
  }
  function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); void save(false, step === 'preferences'); }
  return <div className="avulso-onboarding"><nav className="avulso-steps" aria-label="Etapas da preparação">{steps.map((item, index) => <button type="button" key={item} onClick={() => go(item)} disabled={pending} aria-current={step === item ? 'step' : undefined}><span>{index + 1}</span>{stepTitles[item]}</button>)}</nav>
    <form onSubmit={submit} className="organization-form avulso-editor" aria-busy={pending} aria-labelledby="onboarding-step-title"><span className="eyebrow">ETAPA {steps.indexOf(step) + 1} DE 3</span><h2 id="onboarding-step-title" ref={stepHeading} tabIndex={-1}>{stepTitles[step]}</h2><fieldset disabled={pending}>
      {step === 'intent' && <><legend>O que você quer fazer agora?</legend><div className="avulso-intent-options">{Object.entries(journeyIntents).map(([key, item]) => <label className={intent === key ? 'selected' : ''} key={key}><input type="radio" name="entry-intent" checked={intent === key} onChange={() => setIntent(key as JourneyIntent)} /><span><strong>{item.title}</strong><small>{item.description}</small></span></label>)}</div><p className="avulso-muted">Esta escolha orienta os próximos passos. Você pode mudar de ideia depois.</p></>}
      {step === 'goal' && <><legend>Conte o que conseguir agora.</legend><label>Objetivo da fala<textarea aria-label="Objetivo da fala" value={objective} onChange={event => setObjective(event.target.value)} maxLength={2000} rows={3} placeholder="Ex.: apresentar uma proposta de forma clara na reunião da equipe." /></label><div className="avulso-field-grid"><label>Situação<input aria-label="Situação" value={situation} onChange={event => setSituation(event.target.value)} maxLength={120} placeholder="Ex.: reunião, entrevista ou apresentação" /></label><label>Público<input aria-label="Público" value={audience} onChange={event => setAudience(event.target.value)} maxLength={300} placeholder="Com quem você vai falar?" /></label></div><label>Mensagem principal<textarea aria-label="Mensagem principal" value={message} onChange={event => setMessage(event.target.value)} maxLength={1000} rows={2} placeholder="Qual ideia você quer que as pessoas levem?" /></label><label>Resultado desejado<textarea aria-label="Resultado desejado" value={desiredOutcome} onChange={event => setDesiredOutcome(event.target.value)} maxLength={1000} rows={2} placeholder="O que gostaria que acontecesse depois da fala?" /></label><label>Data prevista<input aria-label="Data prevista" type="date" value={targetDate} onChange={event => setTargetDate(event.target.value)} /></label><p className="avulso-muted">Você pode salvar um rascunho. Para vincular uma gravação, preencha o objetivo da fala. Os outros campos são opcionais.</p></>}
      {step === 'preferences' && <><legend>Estas preferências são opcionais.</legend><div className="avulso-field-grid"><label>Experiência<select aria-label="Experiência" value={experience} onChange={event => setExperience(event.target.value as typeof experience)}><option value="">Prefiro preencher depois</option><option value="beginner">Estou começando</option><option value="intermediate">Já tenho alguma prática</option><option value="advanced">Tenho experiência frequente</option></select></label><label>Tempo para praticar<input aria-label="Tempo para praticar" type="number" min={5} max={120} step={1} value={availableMinutes} onChange={event => setAvailableMinutes(event.target.value)} placeholder="Minutos, de 5 a 120" /></label></div><label>Formato de prática<select aria-label="Formato de prática" value={preferredMedia} onChange={event => setPreferredMedia(event.target.value as typeof preferredMedia)}><option value="">Escolher na hora</option><option value="audio">Áudio</option><option value="video">Vídeo</option></select></label><p className="avulso-muted">Suas preferências não limitam as próximas práticas. Você confere a gravação e decide se quer avaliar depois.</p></>}
      {step === 'preferences' && <label className="avulso-preference-check">
        <input type="checkbox" checked={marketplaceSuggestions} onChange={event => setMarketplaceSuggestions(event.target.checked)} />
        Mostrar sugestões de ajuda humana e de prática após um atendimento
      </label>}
    </fieldset>{error && <div className="avulso-save-error" role="alert" ref={errorPanel} tabIndex={-1}><p>{error}</p>{conflict && <><p>Seus campos foram mantidos nesta tela.</p><button type="button" className="button button-secondary" onClick={reload}>Recarregar e descartar esta edição</button></>}</div>}
      <div className="avulso-editor-actions"><button className="button button-primary" type="submit" disabled={pending}>{pending ? 'Salvando…' : step === 'preferences' ? 'Concluir preparação' : 'Salvar e continuar'}<Check size={16} aria-hidden="true" /></button><button className="button button-secondary" type="button" disabled={pending} onClick={() => void save(true)}>Salvar e sair</button>{step !== 'intent' && <button className="button button-text" type="button" disabled={pending} onClick={() => go(step === 'preferences' ? 'goal' : 'intent')}>Voltar</button>}</div>
    </form><div className="avulso-skip"><Link to="/app/today">Continuar depois sem salvar esta etapa</Link><Link to={practicePath(goal)}>Praticar agora</Link></div>
  </div>;
}

export function ClientAccountPage() { return <ClientArea><AccountContent /></ClientArea>; }
function AccountContent() {
  const { org, user } = useAuth();
  if (!org || !user) return null;
  const links = [
    [user.roles.includes('mentor') ? '/mentor' : '/account/profiles?enable=mentor', user.roles.includes('mentor') ? 'Área de mentor' : 'Quero ser mentor', 'Sua experiência profissional na mesma conta.'],
    ['/app/onboarding?step=goal', 'Meu objetivo', 'Edite seu objetivo e suas preferências.'],
    ['/app/onboarding?step=preferences', 'Preferências de prática', 'Escolha as sugestões que deseja ver.'],
    ['/app/routine', 'Minha rotina', 'Frequência, tarefas próprias e autorrelatos.'],
    ['/app/practice-models', 'Modelos de prática', 'Situações para preparar sua próxima fala.'],
    ['/app/weekly-review', 'Revisão da semana', 'Atividade registrada e próximo passo.'],
    ['/app/wallet', 'Minha carteira', 'Saldo, reservas e histórico de consumo.'],
    ['/app/store', 'Loja', 'Cursos, pacotes e pedidos do piloto.'],
    ['/app/evaluations', 'Avaliações', 'Pedidos em andamento e relatórios.'],
    ['/app/journey', 'Minha jornada', 'Perfil educacional, diagnóstico e cursos existentes.'],
    ...(org.settings.coursesEnabled !== false ? [['/app/courses', 'Meus cursos', 'Retome seus conteúdos e atividades.']] : []),
    ['/app/classes', 'Minhas turmas', 'Seus vínculos e atividades escolares.'],
    ['/app/mentoring', 'Mentorias', 'Acompanhamentos já vinculados à sua conta.'],
    ['/app/achievements', 'Conquistas', 'Seu histórico de conquistas.'],
    ['/account/password', 'Alterar senha', 'Atualize a senha da sua conta.'],
    ...(user.roles.includes('teacher') ? [['/teacher', 'Área do professor', 'Acesse suas turmas e alunos.']] : []),
    ...(user.roles.some(role => ['org_admin', 'school'].includes(role)) ? [['/admin/education', 'Pessoas e turmas', 'Gestão da organização.']] : []),
  ];
  return <section className="avulso-page container"><header className="avulso-heading"><div><span className="eyebrow">{org.name}</span><h1>Minha conta</h1><p>{user.name} · {user.email}</p></div><LogoutButton /></header>{user.roles.includes('mentor') && <p className="avulso-callout">Seu perfil de mentor também está cadastrado. Você está na área de cliente.</p>}<div className="avulso-account-grid">{links.map(([to, title, description], index) => <Link className="avulso-card avulso-account-link" to={to} key={to} aria-labelledby={`account-title-${index}`} aria-describedby={`account-description-${index}`}><h2 id={`account-title-${index}`}>{title}</h2><p id={`account-description-${index}`}>{description}</p><ArrowRight size={18} aria-hidden="true" /></Link>)}</div></section>;
}
