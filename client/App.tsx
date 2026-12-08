import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import {
  ArrowDown,
  ArrowRight,
  AudioLines,
  BookOpen,
  Check,
  ChevronRight,
  CircleCheck,
  Compass,
  Database,
  ExternalLink,
  Layers3,
  Menu,
  Mic,
  Monitor,
  RefreshCw,
  Server,
  Sparkles,
  Sprout,
  Users,
  X,
} from 'lucide-react';
import { AccessState, AuthProvider, AuthenticatedArea, LoginPage, LoginConfirmationPage, RegistrationPage, VerificationPage, InvitationPage, EmailRequestPage, ResetPasswordPage, ChangePasswordPage, SessionExpiredPage, WorkspaceNavigation, sessionHome, useAuth } from './auth';
import { apiJson } from './api';
import { journeyIntents, readJourneyIntent, withJourneyIntent } from './journey-intent';
import './avulso-journey.css';
import { brandDisplayName, organizationTheme, prefersLightWordmark } from './organization-branding';
import matracaWordmark from './assets/matraca-wordmark.svg';
import matracaWordmarkWhite from './assets/matraca-wordmark-white.svg';
import matracaSymbol from './assets/matraca-symbol.svg';

const EducationPage = lazy(() => import('./education').then(page => ({ default: page.EducationPage })));
const OrganizationsPage = lazy(() => import('./organizations').then(page => ({ default: page.OrganizationsPage })));
const OrganizationSettingsPage = lazy(() => import('./organizations').then(page => ({ default: page.OrganizationSettingsPage })));
const WalletPage = lazy(() => import('./wallet').then(page => ({ default: page.WalletPage })));
const RecordingsPage = lazy(() => import('./recordings').then(page => ({ default: page.RecordingsPage })));
const EvaluationAction = lazy(() => import('./evaluations').then(page => ({ default: page.EvaluationAction })));
const EvaluationsPage = lazy(() => import('./evaluations').then(page => ({ default: page.EvaluationsPage })));
const MentoringPage = lazy(() => import('./mentoring').then(page => ({ default: page.MentoringPage })));
const GamificationPage = lazy(() => import('./gamification').then(page => ({ default: page.GamificationPage })));
const CommercePage = lazy(() => import('./commerce').then(page => ({ default: page.CommercePage })));
const BillingPage = lazy(() => import('./billing').then(page => ({ default: page.BillingPage })));
const OperationsPage = lazy(() => import('./operations').then(page => ({ default: page.OperationsPage })));
const LoginTipsAdminPage = lazy(() => import('./login-tips-admin'));
const CoursesManagementPage = lazy(() => import('./courses').then(page => ({ default: page.CoursesManagementPage })));
const StudentCoursesPage = lazy(() => import('./courses').then(page => ({ default: page.StudentCoursesPage })));
const TodayPage = lazy(() => import('./avulso-journey').then(page => ({ default: page.TodayPage })));
const OnboardingPage = lazy(() => import('./avulso-journey').then(page => ({ default: page.OnboardingPage })));
const ClientAccountPage = lazy(() => import('./avulso-journey').then(page => ({ default: page.ClientAccountPage })));
const JourneyPage = lazy(() => import('./journey').then(page => ({ default: page.JourneyPage })));
const EvolutionPage = lazy(() => import('./goal-evolution').then(page => ({ default: page.ClientEvolutionPage })));
const CourseEvolutionPage = lazy(() => import('./journey').then(page => ({ default: page.EvolutionPage })));
const PracticeRoutinePage = lazy(() => import('./practice-routine').then(page => ({ default: page.PracticeRoutinePage })));
const PracticeModelsPage = lazy(() => import('./practice-routine').then(page => ({ default: page.PracticeModelsPage })));
const WeeklyReviewPage = lazy(() => import('./practice-routine').then(page => ({ default: page.WeeklyReviewPage })));
const MentorHomePage = lazy(() => import('./mentor-workspace').then(page => ({ default: page.MentorHomePage })));
const MentorCalendarPage = lazy(() => import('./mentor-calendar').then(page => ({ default: page.MentorCalendarPage })));
const MentorProfilePage = lazy(() => import('./mentor-workspace').then(page => ({ default: page.MentorProfilePage })));
const MentorAccountPage = lazy(() => import('./mentor-workspace').then(page => ({ default: page.MentorAccountPage })));
const EnableProfilePage = lazy(() => import('./mentor-workspace').then(page => ({ default: page.EnableProfilePage })));
const MentorDirectoryPage = lazy(() => import('./mentor-directory').then(page => ({ default: page.MentorDirectoryPage })));
const PublicMentorPage = lazy(() => import('./mentor-directory').then(page => ({ default: page.PublicMentorPage })));
const MentorReviewPage = lazy(() => import('./mentor-review').then(page => ({ default: page.MentorReviewPage })));
const MentorReviewDetailPage = lazy(() => import('./mentor-review').then(page => ({ default: page.MentorReviewDetailPage })));

const MentorOffersPage = lazy(() => import('./mentor-offers').then(page => ({ default: page.MentorOffersPage })));
const OfferCreatePage = lazy(() => import('./mentor-offers').then(page => ({ default: page.OfferCreatePage })));
const OfferEditPage = lazy(() => import('./mentor-offers').then(page => ({ default: page.OfferEditPage })));
const OfferPreviewPage = lazy(() => import('./mentor-offers').then(page => ({ default: page.OfferPreviewPage })));
const OfferCatalogPage = lazy(() => import('./offer-catalog').then(page => ({ default: page.OfferCatalogPage })));
const PublicOfferPage = lazy(() => import('./offer-catalog').then(page => ({ default: page.PublicOfferPage })));

const ServiceCheckoutPage = lazy(() => import('./service-checkout').then(page => ({ default: page.ServiceCheckoutPage })));
const ServiceOrdersPage = lazy(() => import('./service-orders').then(page => ({ default: page.ServiceOrdersPage })));
const ServiceOrderPage = lazy(() => import('./service-orders').then(page => ({ default: page.ServiceOrderPage })));
const MarketplaceNotificationsPage = lazy(() => import('./marketplace-notifications').then(page => ({ default: page.MarketplaceNotificationsPage })));
const MentorMarketplaceFinancePage = lazy(() => import('./marketplace-finance').then(page => ({ default: page.MentorMarketplaceFinancePage })));
const MarketplacePayoutRecoveryPage = lazy(() => import('./marketplace-finance').then(page => ({ default: page.MarketplacePayoutRecoveryPage })));
const MarketplaceCurationPage = lazy(() => import('./marketplace-curation').then(page => ({ default: page.MarketplaceCuration })));
const MarketplaceReputationModerationPage = lazy(() => import('./marketplace-reputation').then(page => ({ default: page.MarketplaceReputationModerationPage })));
const BlockedPeoplePage = lazy(() => import('./blocked-people').then(page => ({ default: page.BlockedPeoplePage })));
const HelpRequestsPage = lazy(() => import('./help-requests').then(page => ({ default: page.HelpRequestsPage })));
const HelpRequestCreatePage = lazy(() => import('./help-requests').then(page => ({ default: page.HelpRequestCreatePage })));
const HelpRequestEditPage = lazy(() => import('./help-requests').then(page => ({ default: page.HelpRequestEditPage })));
const HelpRequestPreviewPage = lazy(() => import('./help-requests').then(page => ({ default: page.HelpRequestPreviewPage })));
const MentorRequestBoardPage = lazy(() => import('./mentor-requests').then(page => ({ default: page.MentorRequestBoardPage })));
const MentorRequestDetailPage = lazy(() => import('./mentor-requests').then(page => ({ default: page.MentorRequestDetailPage })));
const MentorProposalsPage = lazy(() => import('./marketplace-proposals').then(page => ({ default: page.MentorProposalsPage })));
const RequestProposalsPage = lazy(() => import('./marketplace-proposals').then(page => ({ default: page.RequestProposalsPage })));
const ProposalComposePage = lazy(() => import('./marketplace-proposals').then(page => ({ default: page.ProposalComposePage })));
const MarketplaceProposalPage = lazy(() => import('./marketplace-proposals').then(page => ({ default: page.MarketplaceProposalPage })));
const MarketplaceReportsPage = lazy(() => import('./marketplace-reports').then(page => ({ default: page.MarketplaceReportsPage })));
const MarketplaceReportDetailPage = lazy(() => import('./marketplace-reports').then(page => ({ default: page.MarketplaceReportDetailPage })));
const MarketplaceOrderReportsPage = lazy(() => import('./marketplace-reports').then(page => ({ default: page.MarketplaceOrderReportsPage })));
const MarketplaceOrderReportDetailPage = lazy(() => import('./marketplace-reports').then(page => ({ default: page.MarketplaceOrderReportDetailPage })));
const MarketplaceServiceCasesPage = lazy(() => import('./marketplace-service-cases').then(page => ({ default: page.MarketplaceServiceCasesPage })));
const MarketplaceServiceCaseDetailPage = lazy(() => import('./marketplace-service-cases').then(page => ({ default: page.MarketplaceServiceCaseDetailPage })));

const waveformHeights = [18, 30, 23, 42, 57, 36, 25, 48, 68, 52, 31, 44, 60, 79, 65, 43, 29, 46, 63, 48, 34, 54, 72, 49, 31, 45, 58, 35, 25, 39, 22, 14];

export function Brand() {
  const { org } = useAuth();
  const name = brandDisplayName(org);
  const logo = typeof org?.branding.logoKey === 'string' && org.branding.logoKey;
  const displayName = org?.branding.displayName;
  const nativeWordmark = !logo && (!org || (org.kind === 'matraca'
    && (name === 'Matraca' || typeof displayName !== 'string' || !displayName.trim())));
  return (
    <Link className={`brand${!nativeWordmark ? ' tenant-brand' : ''}`} to="/" aria-label={`${name}, página inicial`}>
      {nativeWordmark ? <img className="brand-wordmark" src={prefersLightWordmark(org) ? matracaWordmarkWhite : matracaWordmark} alt="" width={160} height={40} /> : <>
        {logo ? <img className="brand-logo" src={`/api/branding/logo?v=${Number(org?.branding._revision) || 0}`} alt="" />
          : <span className="brand-mark" aria-hidden="true">
            {org?.kind === 'partner' ? <AudioLines size={25} strokeWidth={2.4} /> : <img src={matracaSymbol} alt="" width={29} />}
          </span>}
        <span className="brand-name">{name}</span>
      </>}
    </Link>
  );
}

function SiteHeader() {
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();
  const { org, user } = useAuth();

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  return (
    <header className="site-header">
      <div className="container header-inner">
        <Brand />
        <button
          className="menu-toggle icon-button"
          type="button"
          aria-label={menuOpen ? 'Fechar navegação' : 'Abrir navegação'}
          aria-expanded={menuOpen}
          aria-controls="main-navigation"
          onClick={() => setMenuOpen(!menuOpen)}
        >
          {menuOpen ? <X size={22} /> : <Menu size={22} />}
        </button>
        <nav id="main-navigation" className={`main-navigation${menuOpen ? ' is-open' : ''}`} aria-label="Navegação principal">
          {org?.kind === 'matraca' && <><a href="/#como-funciona" onClick={() => setMenuOpen(false)}>Como funciona</a><a href="/#para-escolas" onClick={() => setMenuOpen(false)}>Para escolas</a><Link to="/mentors" onClick={() => setMenuOpen(false)}>Mentores</Link><Link to="/offers" onClick={() => setMenuOpen(false)}>Serviços</Link></>}
          {org?.kind === 'partner' && <span className="tenant-header-note">Seu espaço de aprendizagem</span>}
          {org?.kind === 'backoffice' && <span className="tenant-header-note">Operação Matraca</span>}
          <Link className="header-login" to={user ? sessionHome(org) : '/login'}>{user ? 'Meu espaço' : 'Entrar'} <ArrowRight size={16} aria-hidden="true" /></Link>
        </nav>
      </div>
    </header>
  );
}

function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="container footer-inner">
        <div className="footer-brand"><Brand /><p>Um espaço para a sua voz evoluir.</p></div>
        <div className="footer-meta">
          <Link to="/status"><span className="status-dot neutral" /> Status do ambiente <ExternalLink size={13} aria-hidden="true" /></Link>
          <span>Matraca · Piloto em desenvolvimento</span>
        </div>
      </div>
    </footer>
  );
}

function JourneyPreview() {
  return (
    <div className="journey-preview" aria-label="Prévia ilustrativa da jornada de aprendizagem">
      <div className="preview-orbit orbit-one" aria-hidden="true" />
      <div className="preview-orbit orbit-two" aria-hidden="true" />
      <div className="preview-note"><Sprout size={17} aria-hidden="true" /> No seu ritmo.</div>
      <div className="voice-card">
        <div className="voice-card-top"><span className="eyebrow">SEU ESPAÇO DE PRÁTICA</span><span className="preview-label">Prévia</span></div>
        <div className="voice-card-title"><span className="mic-icon"><Mic size={25} strokeWidth={1.7} /></span><div><h2>Deixe a sua ideia sair.</h2><p>Uma apresentação de cada vez.</p></div></div>
        <div className="waveform" aria-hidden="true">
          {waveformHeights.map((height, index) => <span key={index} style={{ height: `${height}px` }} />)}
        </div>
        <div className="recording-caption"><span>Exercícios curtos</span><span>Revisões completas</span></div>
        <div className="preview-divider" />
        <div className="preview-step"><span className="step-indicator step-done"><Check size={14} /></span><div><strong>Encontre o seu ponto de partida</strong><span>Seus objetivos orientam a jornada.</span></div></div>
        <div className="preview-step"><span className="step-indicator step-current"><span /></span><div><strong>Pratique com intenção</strong><span>Uma habilidade em cada exercício.</span></div></div>
        <div className="preview-step"><span className="step-indicator step-next">3</span><div><strong>Perceba a sua evolução</strong><span>Revisite a fala. Reconheça o avanço.</span></div></div>
      </div>
      <div className="preview-caption"><Sparkles size={16} aria-hidden="true" /> A próxima versão começa com você.</div>
    </div>
  );
}

function HomePage() {
  const { user } = useAuth();
  return (
    <>
      <section className="hero-section">
        <div className="container hero-grid">
          <div className="hero-copy">
            <div className="pilot-label"><span /> O SEU NOVO ESPAÇO DE ORATÓRIA</div>
            <h1>Pratique a fala<br />que você<br /><span>precisa usar.</span></h1>
            <p className="hero-description">Prepare uma conversa importante, crie espaço para praticar ou organize a ajuda de que precisa. Você pode começar sem turma ou curso.</p>
            <div className="hero-actions"><Link className="button button-primary" to="/login">Acessar minha área <ArrowRight size={18} aria-hidden="true" /></Link><a className="button button-text" href="#como-funciona">Conhecer a jornada <ArrowDown size={16} aria-hidden="true" /></a></div>
            <div className="hero-footnote"><span className="tiny-mark" aria-hidden="true"><img src={matracaSymbol} alt="" width={20} /></span><span>Para quem está começando.<br /><strong>E para quem quer continuar evoluindo.</strong></span></div>
          </div>
          <JourneyPreview />
        </div>
      </section>

      <section className="entry-intents section-pad" aria-labelledby="entry-intents-title"><div className="container"><div className="section-heading"><div><span className="eyebrow">COMECE PELO QUE IMPORTA AGORA</span><h2 id="entry-intents-title">O que trouxe você aqui?</h2></div></div><div className="entry-intent-grid">{Object.entries(journeyIntents).map(([intent, item], index) => <Link key={intent} className="entry-intent-card" to={withJourneyIntent(user ? '/app' : '/register/client', intent as keyof typeof journeyIntents)}><span className="feature-number">0{index + 1}</span><h3>{item.title}</h3><p>{item.description}</p><ArrowRight size={20} aria-hidden="true" /></Link>)}</div><p className="entry-intent-note">Quer compartilhar sua experiência? <Link to="/register/mentor">Conheça o cadastro de mentor</Link>.</p></div></section>

      <section className="journey-section section-pad" id="como-funciona">
        <div className="container">
          <div className="section-heading"><div><span className="eyebrow">DA PRIMEIRA FALA AO PRÓXIMO PASSO</span><h2>Uma jornada com direção.</h2></div><p>A prática se conecta ao que você<br className="desktop-break" /> precisa comunicar no dia a dia.</p></div>
          <div className="feature-grid">
            <article className="feature-card"><div className="feature-card-top"><span className="feature-icon icon-peach"><Compass size={23} strokeWidth={1.6} /></span><span className="feature-number">01</span></div><h3>Comece pelo seu objetivo</h3><p>Uma reunião, uma apresentação ou uma conversa importante. O seu contexto dá sentido à prática.</p><span className="feature-caption">Um ponto de partida que é seu</span></article>
            <article className="feature-card"><div className="feature-card-top"><span className="feature-icon icon-green"><Mic size={23} strokeWidth={1.6} /></span><span className="feature-number">02</span></div><h3>Experimente a sua voz</h3><p>Exercícios de fala ajudam a trabalhar clareza, estrutura e expressão, uma habilidade por vez.</p><span className="feature-caption">Espaço para ensaiar e tentar de novo</span></article>
            <article className="feature-card"><div className="feature-card-top"><span className="feature-icon icon-lilac"><BookOpen size={23} strokeWidth={1.6} /></span><span className="feature-number">03</span></div><h3>Acompanhe o caminho</h3><p>Retome suas práticas, reconheça suas conquistas e descubra onde concentrar a próxima tentativa.</p><span className="feature-caption">Cada etapa faz parte da sua evolução</span></article>
          </div>
        </div>
      </section>

      <section className="schools-section" id="para-escolas">
        <div className="container">
          <div className="schools-panel">
            <div className="schools-copy"><span className="eyebrow">PARA ESCOLAS E EMPRESAS</span><h2>O seu curso.<br />A identidade da sua escola.</h2><p>Um ambiente para conectar conteúdo, prática e acompanhamento, com a marca de quem ensina e o contexto de quem aprende.</p><Link className="button button-light" to="/admin">Conhecer a área de gestão <ArrowRight size={17} aria-hidden="true" /></Link></div>
            <div className="school-capabilities"><div><span><Layers3 size={22} strokeWidth={1.6} /></span><section><h3>Cursos e turmas organizados</h3><p>Uma estrutura para a sua metodologia.</p></section></div><div><span><Users size={22} strokeWidth={1.6} /></span><section><h3>Acompanhamento de cada aluno</h3><p>Práticas e evolução na mesma jornada.</p></section></div><div><span><Sparkles size={22} strokeWidth={1.6} /></span><section><h3>Uma experiência com a sua marca</h3><p>Identidade própria em cada organização.</p></section></div></div>
          </div>
        </div>
      </section>
    </>
  );
}

type HealthPayload = {
  status: 'ok';
  service: string;
  database: 'ok';
  mode: string;
  version: string;
};

type HealthState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: HealthPayload; checkedAt: Date }
  | { kind: 'error'; message: string };

function StatusPage() {
  const [health, setHealth] = useState<HealthState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    setHealth({ kind: 'loading' });

    async function checkHealth() {
      try {
        const data = await apiJson<HealthPayload>('/api/health', { signal: controller.signal });
        if (data?.status !== 'ok' || data?.database !== 'ok' || typeof data?.service !== 'string' || typeof data?.mode !== 'string' || typeof data?.version !== 'string') {
          throw new Error('O ambiente ainda não confirmou que todos os serviços estão disponíveis.');
        }

        if (active) setHealth({ kind: 'ready', data, checkedAt: new Date() });
      } catch (error) {
        if (!active) return;
        setHealth({
          kind: 'error',
          message: controller.signal.aborted
            ? 'A consulta demorou mais que o esperado. Tente verificar novamente.'
            : error instanceof Error ? error.message : 'Não foi possível consultar o ambiente agora.',
        });
      } finally {
        window.clearTimeout(timeout);
      }
    }

    void checkHealth();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [attempt]);

  return (
    <section className="utility-page container">
      <Link className="back-link" to="/">Matraca <ChevronRight size={14} aria-hidden="true" /> Status do ambiente</Link>
      <div className="utility-heading"><span className="eyebrow">AMBIENTE DO PILOTO</span><h1>Como está tudo por aqui.</h1><p>Esta página consulta a aplicação e a conexão com o banco de dados.</p></div>
      <div className="health-panel" aria-live="polite" aria-busy={health.kind === 'loading'}>
        <div className="health-summary">
          <span className={`health-symbol ${health.kind}`}><Server size={24} strokeWidth={1.7} /></span>
          <div><h2>{health.kind === 'ready' ? 'Ambiente disponível' : health.kind === 'loading' ? 'Verificando o ambiente' : 'Verificação indisponível'}</h2><p>{health.kind === 'ready' ? 'A aplicação respondeu e confirmou a conexão com o banco.' : health.kind === 'loading' ? 'Consultando os serviços locais do Matraca…' : health.message}</p></div>
          <button className="button button-secondary refresh-button" type="button" onClick={() => setAttempt(value => value + 1)} disabled={health.kind === 'loading'}><RefreshCw size={16} className={health.kind === 'loading' ? 'spinning' : ''} aria-hidden="true" /> Verificar novamente</button>
        </div>
        <dl className="health-details">
          <div><dt><Server size={16} aria-hidden="true" /> Aplicação</dt><dd>{health.kind === 'ready' ? <><span className="status-dot" /> {health.data.service}</> : 'Aguardando confirmação'}</dd></div>
          <div><dt><Database size={16} aria-hidden="true" /> Banco de dados</dt><dd>{health.kind === 'ready' ? <><CircleCheck size={15} /> Conectado</> : 'Aguardando confirmação'}</dd></div>
          <div><dt><Monitor size={16} aria-hidden="true" /> Ambiente</dt><dd>{health.kind === 'ready' ? health.data.mode : '—'}</dd></div>
          <div><dt><Layers3 size={16} aria-hidden="true" /> Versão</dt><dd>{health.kind === 'ready' ? health.data.version : '—'}</dd></div>
        </dl>
        <div className="health-footnote">{health.kind === 'ready' ? `Última consulta às ${new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(health.checkedAt)}.` : 'O resultado será atualizado quando uma consulta for concluída.'}</div>
      </div>
    </section>
  );
}

function NotFoundPage() {
  return (
    <section className="construction-page container"><span className="construction-label">Página não encontrada</span><h1>Vamos retomar o caminho.</h1><p>Este endereço não corresponde a uma página do Matraca.</p><Link className="button button-primary" to="/">Voltar ao início <ArrowRight size={17} aria-hidden="true" /></Link></section>
  );
}

function HomeEntry() {
  const { org } = useAuth();
  if (!org) return <AccessState />;
  return org.kind === 'matraca' ? <HomePage /> : <LoginPage />;
}

function MemberEntry() {
  const { user, org } = useAuth();
  const location = useLocation();
  const intent = org?.kind === 'matraca' ? readJourneyIntent(location.search) : null;
  if (org?.kind === 'matraca' && user?.roles.includes('mentor') && !user.roles.includes('student')) return <Navigate to="/mentor" replace />;
  return user?.roles.includes('student') ? <Navigate to={org?.kind === 'matraca' ? intent ? withJourneyIntent('/app/onboarding?step=intent', intent) : '/app/today' : '/app/journey'} replace /> : <AuthenticatedArea />;
}

function AdminEntry() {
  const { user } = useAuth();
  return user?.roles.includes('school') && !user.roles.includes('org_admin') ? <Navigate to="/admin/education" replace /> : <OrganizationSettingsPage />;
}

function AppShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const { org, expired } = useAuth();
  const expirationShown = useRef(false);

  useEffect(() => {
    if (!expired) expirationShown.current = false;
    else if (!expirationShown.current) {
      expirationShown.current = true;
      navigate('/session-expired', { replace: true });
    }
  }, [expired, navigate]);

  useEffect(() => {
    const titles: Record<string, string> = {
      '/': 'Matraca — Um espaço para a sua voz',
      '/status': 'Status do ambiente — Matraca',
      '/login': 'Entrar — Matraca',
      '/register/client': 'Criar conta de cliente — Matraca',
      '/register/mentor': 'Criar conta de mentor — Matraca',
      '/verify-email': 'Confirmar e-mail — Matraca',
      '/activate-invitation': 'Ativar convite — Matraca',
      '/forgot-password': 'Recuperar acesso — Matraca',
      '/reset-password': 'Redefinir senha — Matraca',
      '/account/password': 'Alterar senha — Matraca',
      '/session-expired': 'Sessão encerrada — Matraca',
      '/login/confirm': 'Entrar com senha — Matraca',
      '/app': 'Área do aluno — Matraca',
      '/app/today': 'Hoje — Matraca',
      '/app/onboarding': 'Seu objetivo — Matraca',
      '/account': 'Minha conta — Matraca',
      '/account/profiles': 'Perfis da conta — Matraca',
      '/mentor': 'Área do mentor — Matraca',
      '/mentor/calendar': 'Disponibilidade do mentor — Matraca',
      '/app/service-checkout': 'Revisar contratação — Matraca',
      '/app/services': 'Meus serviços — Matraca',
      '/mentor/services': 'Meus atendimentos — Matraca',
      '/app/notifications': 'Notificações — Matraca',
      '/mentor/notifications': 'Notificações do mentor — Matraca',
      '/mentor/finance': 'Financeiro do mentor — Matraca',
      '/backoffice/marketplace/orders': 'Pedidos de serviços — Matraca',
      '/app/blocked-people': 'Pessoas bloqueadas — Matraca',
      '/mentor/blocked-people': 'Pessoas bloqueadas — Matraca',
      '/app/requests': 'Meus pedidos de ajuda — Matraca',
      '/app/requests/new': 'Criar pedido de ajuda — Matraca',
      '/mentor/requests': 'Mural de pedidos — Matraca',
      '/mentor/proposals': 'Minhas propostas — Matraca',
      '/backoffice/marketplace/reports': 'Denúncias do marketplace — Matraca',
      '/backoffice/marketplace/order-reports': 'Denúncias de pedidos — Matraca',
      '/backoffice/marketplace/cases': 'Casos de atendimento — Matraca',
      '/backoffice/marketplace/payouts': 'Repasses com falha — Matraca',
      '/backoffice/marketplace/curation': 'Curadoria do marketplace — Matraca',
      '/backoffice/marketplace/reputation': 'Moderação de avaliações — Matraca',
      '/mentor/offers': 'Minhas ofertas — Matraca',
      '/mentor/offers/new': 'Criar oferta — Matraca',
      '/offers': 'Serviços dos mentores — Matraca',
      '/mentor/profile': 'Meu perfil de mentor — Matraca',
      '/mentor/account': 'Conta de mentor — Matraca',
      '/mentors': 'Conheça os mentores — Matraca',
      '/backoffice/mentors': 'Candidaturas de mentores — Matraca',
      '/app/journey': 'Minha jornada — Matraca',
      '/app/evolution': 'Minha evolução — Matraca',
      '/app/evolution/courses': 'Evolução das atividades de curso — Matraca',
      '/app/routine': 'Minha rotina — Matraca',
      '/app/practice-models': 'Modelos de prática — Matraca',
      '/app/weekly-review': 'Revisão da semana — Matraca',
      '/admin': 'Gestão — Matraca',
      '/backoffice': 'Backoffice — Matraca',
      '/admin/education': 'Pessoas e turmas — Matraca',
      '/teacher': 'Área do professor — Matraca',
      '/app/classes': 'Minhas turmas — Matraca',
      '/app/wallet': 'Minha carteira — Matraca',
      '/app/achievements': 'Conquistas e ranking — Matraca',
      '/admin/gamification': 'Regras e campanhas — Matraca',
      '/backoffice/gamification': 'Campanhas e conquistas — Matraca',
      '/app/mentoring': 'Minhas mentorias — Matraca',
      '/teacher/mentoring': 'Mentorias — Matraca',
      '/admin/mentoring': 'Acompanhamento — Matraca',
      '/app/evaluations': 'Minhas avaliações — Matraca',
      '/app/recordings': 'Estúdio de gravação — Matraca',
      '/app/courses': 'Meus cursos — Matraca',
      '/admin/courses': 'Conteúdo e cursos — Matraca',
      '/backoffice/operations': 'Operação do piloto — Matraca',
      '/backoffice/login-tips': 'Dicas de login — Matraca',
      '/backoffice/courses': 'Operação de cursos — Matraca',
      '/admin/credits': 'Gestão de créditos — Matraca',
      '/backoffice/credits': 'Operação de créditos — Matraca',
      '/app/store': 'Loja — Matraca',
      '/backoffice/commerce': 'Loja e pedidos — Matraca',
      '/admin/billing': 'Faturamento — Matraca',
      '/backoffice/billing': 'Faturamento — Matraca',
    };
    document.title = titles[location.pathname] ?? (location.pathname.startsWith('/backoffice/marketplace/cases/') ? 'Revisar caso de atendimento — Matraca' : /^\/(app|mentor)\/services\//.test(location.pathname) || location.pathname.startsWith('/backoffice/marketplace/orders/') ? 'Pedido de serviço — Matraca' : /^\/(app|mentor)\/proposals\//.test(location.pathname) ? 'Proposta privada — Matraca' : /^\/(app|mentor)\/requests\//.test(location.pathname) ? 'Pedido de ajuda — Matraca' : (/^\/backoffice\/marketplace\/(?:order-)?reports\//.test(location.pathname)) ? 'Revisar denúncia — Matraca' : location.pathname.startsWith('/mentor/offers/') ? 'Minha oferta — Matraca' : location.pathname.startsWith('/offers/') ? 'Serviço de mentor — Matraca' : location.pathname.startsWith('/mentors/') ? 'Perfil de mentor — Matraca' : location.pathname.startsWith('/backoffice/mentors/') ? 'Revisar mentor — Matraca' : location.pathname.startsWith('/app/evaluations/') ? 'Relatório — Matraca' : location.pathname.startsWith('/app/courses/') ? 'Meu curso — Matraca' : 'Página não encontrada — Matraca');
    const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (description) {
      const pilot = 'Pratique sua fala, acompanhe sua evolução e encontre ajuda humana no Matraca.';
      const catalog = 'Explore aula particular, avaliação humana de áudio ou vídeo e mentoria com plano de desenvolvimento.';
      const directory = 'Conheça os mentores do Matraca, sua apresentação e os serviços oferecidos no piloto.';
      description.content = org?.kind === 'matraca' && /^\/offers(?:\/|$)/u.test(location.pathname) ? catalog
        : org?.kind === 'matraca' && /^\/mentors(?:\/|$)/u.test(location.pathname) ? directory : pilot;
    }
    if (!location.hash) window.scrollTo(0, 0);
  }, [location.pathname, location.hash, org?.kind]);

  return (
    <div className="app-shell" style={organizationTheme(org)}>
      <a className="skip-link" href="#conteudo">Ir para o conteúdo</a>
      <SiteHeader />
      <WorkspaceNavigation />
      <main id="conteudo" tabIndex={-1}>
        <Suspense fallback={<p className="container" role="status">Carregando página…</p>}>
          <Routes>
            <Route path="/" element={<HomeEntry />} />
            <Route path="/status" element={<StatusPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/login/confirm" element={<LoginConfirmationPage />} />
            <Route path="/register/client" element={<RegistrationPage key="client" profile="client" />} />
            <Route path="/register/mentor" element={<RegistrationPage key="mentor" profile="mentor" />} />
            <Route path="/verify-email" element={<VerificationPage />} />
            <Route path="/activate-invitation" element={<InvitationPage />} />
            <Route path="/forgot-password" element={<EmailRequestPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/account/password" element={<ChangePasswordPage />} />
            <Route path="/session-expired" element={<SessionExpiredPage />} />
            <Route path="/app" element={<MemberEntry />} />
            <Route path="/app/today" element={<TodayPage />} />
            <Route path="/app/onboarding" element={<OnboardingPage />} />
            <Route path="/account" element={<ClientAccountPage />} />
            <Route path="/account/profiles" element={<EnableProfilePage />} />
            <Route path="/mentor" element={<MentorHomePage />} />
            <Route path="/mentor/calendar" element={<MentorCalendarPage />} />
            <Route path="/app/service-checkout" element={<ServiceCheckoutPage />} />
            <Route path="/app/services" element={<ServiceOrdersPage />} />
            <Route path="/app/services/:id" element={<ServiceOrderPage />} />
            <Route path="/mentor/services" element={<ServiceOrdersPage side="mentor" />} />
            <Route path="/mentor/services/:id" element={<ServiceOrderPage side="mentor" />} />
            <Route path="/app/notifications" element={<MarketplaceNotificationsPage />} />
            <Route path="/mentor/notifications" element={<MarketplaceNotificationsPage side="mentor" />} />
            <Route path="/mentor/finance" element={<MentorMarketplaceFinancePage />} />
            <Route path="/backoffice/marketplace/orders" element={<ServiceOrdersPage side="operator" />} />
            <Route path="/backoffice/marketplace/orders/:id" element={<ServiceOrderPage side="operator" />} />
            <Route path="/app/blocked-people" element={<BlockedPeoplePage />} />
            <Route path="/mentor/blocked-people" element={<BlockedPeoplePage mentor />} />
            <Route path="/app/requests" element={<HelpRequestsPage />} />
            <Route path="/app/requests/new" element={<HelpRequestCreatePage />} />
            <Route path="/app/requests/:id" element={<HelpRequestEditPage />} />
            <Route path="/app/requests/:id/preview" element={<HelpRequestPreviewPage />} />
            <Route path="/app/requests/:id/proposals" element={<RequestProposalsPage />} />
            <Route path="/app/proposals/:id" element={<MarketplaceProposalPage />} />
            <Route path="/mentor/requests" element={<MentorRequestBoardPage />} />
            <Route path="/mentor/requests/:id" element={<MentorRequestDetailPage />} />
            <Route path="/mentor/requests/:id/propose" element={<ProposalComposePage />} />
            <Route path="/mentor/proposals" element={<MentorProposalsPage />} />
            <Route path="/mentor/proposals/:id" element={<MarketplaceProposalPage mentor />} />
            <Route path="/mentor/proposals/:id/revise" element={<ProposalComposePage revising />} />
            <Route path="/backoffice/marketplace/reports" element={<MarketplaceReportsPage />} />
            <Route path="/backoffice/marketplace/reports/:id" element={<MarketplaceReportDetailPage />} />
            <Route path="/backoffice/marketplace/order-reports" element={<MarketplaceOrderReportsPage />} />
            <Route path="/backoffice/marketplace/order-reports/:id" element={<MarketplaceOrderReportDetailPage />} />
            <Route path="/backoffice/marketplace/cases" element={<MarketplaceServiceCasesPage />} />
            <Route path="/backoffice/marketplace/cases/:id" element={<MarketplaceServiceCaseDetailPage />} />
            <Route path="/backoffice/marketplace/payouts" element={<MarketplacePayoutRecoveryPage />} />
            <Route path="/backoffice/marketplace/curation" element={<MarketplaceCurationPage />} />
            <Route path="/backoffice/marketplace/reputation" element={<MarketplaceReputationModerationPage />} />
            <Route path="/mentor/offers" element={<MentorOffersPage />} />
            <Route path="/mentor/offers/new" element={<OfferCreatePage />} />
            <Route path="/mentor/offers/:id" element={<OfferEditPage />} />
            <Route path="/mentor/offers/:id/preview" element={<OfferPreviewPage />} />
            <Route path="/offers" element={<OfferCatalogPage />} />
            <Route path="/offers/:id" element={<PublicOfferPage />} />
            <Route path="/mentor/profile" element={<MentorProfilePage />} />
            <Route path="/mentor/account" element={<MentorAccountPage />} />
            <Route path="/mentors" element={<MentorDirectoryPage />} />
            <Route path="/mentors/:id" element={<PublicMentorPage />} />
            <Route path="/backoffice/mentors" element={<MentorReviewPage />} />
            <Route path="/backoffice/mentors/:id" element={<MentorReviewDetailPage />} />
            <Route path="/app/journey" element={<JourneyPage />} />
            <Route path="/app/evolution" element={<EvolutionPage />} />
            <Route path="/app/evolution/courses" element={<CourseEvolutionPage />} />
            <Route path="/app/routine" element={<PracticeRoutinePage />} />
            <Route path="/app/practice-models" element={<PracticeModelsPage />} />
            <Route path="/app/weekly-review" element={<WeeklyReviewPage />} />
            <Route path="/admin" element={<AdminEntry />} />
            <Route path="/admin/education" element={<EducationPage />} />
            <Route path="/teacher" element={<EducationPage view="teacher" />} />
            <Route path="/app/classes" element={<EducationPage view="student" />} />
            <Route path="/app/courses" element={<StudentCoursesPage />} />
            <Route path="/app/courses/:courseId" element={<StudentCoursesPage />} />
            <Route path="/admin/courses" element={<CoursesManagementPage />} />
            <Route path="/backoffice/courses" element={<CoursesManagementPage central />} />
            <Route path="/app/recordings" element={<AuthenticatedArea area="learner"><RecordingsPage renderActions={recording => <EvaluationAction key={recording.id} recording={recording} />} /></AuthenticatedArea>} />
            <Route path="/app/evaluations" element={<EvaluationsPage />} />
            <Route path="/app/evaluations/:evaluationId" element={<EvaluationsPage />} />
            <Route path="/app/mentoring" element={<MentoringPage view="student" />} />
            <Route path="/teacher/mentoring" element={<MentoringPage />} />
            <Route path="/admin/mentoring" element={<MentoringPage view="manage" />} />
            <Route path="/app/achievements" element={<GamificationPage mode="student" />} />
            <Route path="/admin/gamification" element={<GamificationPage mode="manage" />} />
            <Route path="/backoffice/gamification" element={<GamificationPage mode="backoffice" />} />
            <Route path="/app/store" element={<CommercePage />} />
            <Route path="/backoffice/commerce" element={<CommercePage mode="backoffice" />} />
            <Route path="/admin/billing" element={<BillingPage />} />
            <Route path="/backoffice/billing" element={<BillingPage central />} />
            <Route path="/app/wallet" element={<WalletPage />} />
            <Route path="/admin/credits" element={<WalletPage mode="manage" />} />
            <Route path="/backoffice/credits" element={<WalletPage mode="backoffice" />} />
            <Route path="/backoffice/operations" element={<OperationsPage />} />
            <Route path="/backoffice/login-tips" element={<LoginTipsAdminPage />} />
            <Route path="/backoffice" element={<OrganizationsPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </Suspense>
      </main>
      <SiteFooter />
    </div>
  );
}

export default function App() {
  return <AuthProvider><AppShell /></AuthProvider>;
}
