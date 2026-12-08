import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, Navigate, NavLink, useLocation, useNavigate, useSearchParams } from 'react-router';
import { Activity, ArrowRight, AudioLines, Bell, BookOpen, Building2, CalendarDays, Check, ChevronRight, CircleCheck, ClipboardList, LockKeyhole, LogOut, Mail, MessageSquare, RefreshCw, Trophy, ShoppingBag, ReceiptText, UserRound, Users, Wallet, Compass, TrendingUp, Eye, EyeOff } from 'lucide-react';
import matracaSymbol from './assets/matraca-symbol.svg';
import { ApiError, apiJson } from './api';
import { readJourneyIntent, withJourneyIntent } from './journey-intent';
import { LoginGreeting, LoginTips } from './login-tips';

export type Organization = {
  id: string;
  slug: string;
  name: string;
  kind: 'matraca' | 'partner' | 'backoffice';
  settings: Record<string, unknown>;
  branding: Record<string, unknown>;
};

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  roles: string[];
  orgId: string;
};

type AuthState = {
  status: 'loading' | 'ready' | 'error';
  org: Organization | null;
  user: SessionUser | null;
  error: string | null;
  expired?: boolean;
};

type AuthContextValue = AuthState & {
  reload: () => void;
  refreshOrganization: () => Promise<void>;
  logout: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

function messageFrom(error: unknown): string {
  return error instanceof ApiError ? error.message : 'Não foi possível concluir esta ação. Tente novamente.';
}

function isCloudDev() {
  const host = window.location.hostname;
  return /^(?:parceiro\.|backoffice\.)?dev\.matraca\.ia\.br$/u.test(host)
    || /^[a-z0-9]{6,20}\.execute-api\.us-east-1\.amazonaws\.com$/u.test(host);
}

const cloudAuthTimeoutMs = 32_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading', org: null, user: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt(value => value + 1), []);
  const refreshOrganization = useCallback(async () => {
    const { org } = await apiJson<{ org: Organization }>('/api/context');
    setState(current => current.org?.id === org.id ? { ...current, org } : current);
  }, []);

  useEffect(() => {
    const expire = () => setState(current => current.user ? { ...current, user: null, expired: true } : current);
    window.addEventListener('matraca:session-expired', expire);
    return () => window.removeEventListener('matraca:session-expired', expire);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    const cloudDev = isCloudDev();
    setState({ status: 'loading', org: null, user: null, error: null });

    async function load() {
      let verifiedOrg: Organization | null = null;
      try {
        const options = { signal: controller.signal, timeoutMs: cloudDev ? cloudAuthTimeoutMs : undefined };
        const contextPromise = apiJson<{ org: Organization }>('/api/context', options).then(context => {
          if (!context.org?.id || !context.org.name || !['matraca', 'partner', 'backoffice'].includes(context.org.kind)) {
            throw new ApiError(0, 'Não foi possível identificar a organização deste endereço.');
          }
          verifiedOrg = context.org;
          if (!controller.signal.aborted) {
            setState(current => current.status === 'loading' ? { ...current, org: context.org } : current);
          }
          return context;
        });
        const readSession = () => apiJson<{ user: SessionUser; org: Organization }>('/api/auth/session', options).catch(error => {
          if (error instanceof ApiError && error.status === 401) return null;
          throw error;
        });
        const [context, session] = cloudDev
          ? [await contextPromise, await readSession()]
          : await Promise.all([contextPromise, readSession()]);

        if (session && (!session.user?.id || !Array.isArray(session.user.roles) || session.user.orgId !== context.org.id || session.org?.id !== context.org.id)) {
          throw new ApiError(0, 'Não foi possível confirmar seu acesso a esta organização. Entre novamente.');
        }

        if (!controller.signal.aborted) setState({ status: 'ready', org: context.org, user: session?.user ?? null, error: null });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (cloudDev && retries < 3 && error instanceof ApiError && [0, 429, 502, 503, 504].includes(error.status)) {
          retry = setTimeout(load, 2000 * 2 ** retries++);
          return;
        }
        setState({ status: 'error', org: verifiedOrg, user: null, error: messageFrom(error) });
      }
    }

    void load();
    return () => { controller.abort(); clearTimeout(retry); };
  }, [attempt]);

  const logout = useCallback(async () => {
    try {
      await apiJson<void>('/api/auth/logout', { method: 'POST' });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
    }
    setState(current => ({ ...current, user: null }));
  }, []);

  return <AuthContext.Provider value={{ ...state, reload, refreshOrganization, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth precisa estar dentro de AuthProvider.');
  return context;
}

export function sessionHome(org: Organization | null): string {
  return org?.kind === 'backoffice' ? '/backoffice' : '/app';
}

export function AccessState() {
  const { status, error, reload } = useAuth();
  return (
    <section className="access-state container" aria-live="polite" aria-busy={status === 'loading'}>
      <span className="access-state-icon"><RefreshCw size={26} className={status === 'loading' ? 'spinning' : ''} aria-hidden="true" /></span>
      <h1>{status === 'loading' ? 'Preparando seu espaço.' : 'Não foi possível abrir seu espaço.'}</h1>
      <p>{status === 'loading' ? 'Estamos confirmando a organização e o seu acesso.' : error}</p>
      {status === 'error' && <button type="button" className="button button-primary" onClick={reload}>Tentar novamente <ArrowRight size={17} aria-hidden="true" /></button>}
    </section>
  );
}

function AuthLayout({ title, description, children, login = false }: {
  title: string; description: string; children: ReactNode; login?: boolean;
}) {
  const { status, org } = useAuth();
  if (!login && (status !== 'ready' || !org)) return <AccessState />;
  const partner = org?.kind === 'partner', backoffice = org?.kind === 'backoffice';
  return <section className={`auth-page container${login ? ' auth-page--login' : ''}`}>
    <div className="auth-story">
      {login ? <LoginGreeting /> : <>
        <span className="eyebrow">{backoffice ? 'OPERAÇÃO MATRACA' : partner ? 'O ESPAÇO DA SUA ORGANIZAÇÃO' : 'UMA NOVA CONVERSA COMEÇA AQUI'}</span>
        <h1>{backoffice ? <>Tudo começa <br />com um bom <br /><em>acompanhamento.</em></> : <>Sua voz. <br />Seu espaço. <br /><em>Seu próximo passo.</em></>}</h1>
      </>}
      <p>{backoffice ? 'Acesse o ambiente de operação com sua conta autorizada.' : partner ? `Entre no ambiente de ${org.name} com a conta cadastrada pela sua organização.` : 'Um lugar para praticar sua fala e construir confiança, uma apresentação de cada vez.'}</p>
      {org && <div className="auth-organization"><span><Building2 size={21} aria-hidden="true" /></span><div><small>Você está acessando</small><strong>{org.name}</strong></div></div>}
      <div className="auth-story-note"><LockKeyhole size={16} aria-hidden="true" /><span>Seu acesso pertence a esta organização.<br />Cada espaço tem sua própria conta e jornada.</span></div>
    </div>
    <div className="auth-card">{!login && <span className="auth-card-icon" aria-hidden="true">{partner ? <AudioLines size={29} strokeWidth={1.8} /> : <img src={matracaSymbol} alt="" width={29} />}</span>}<h2>{title}</h2><p className="auth-card-description">{description}</p>{children}</div>
    {login && <LoginTips organizationReady={Boolean(org)} />}
  </section>;
}

export function PasswordField({ label, name, value, onChange, pending, current = false }: {
  label: string; name: string; value: string; onChange: (value: string) => void; pending: boolean; current?: boolean;
}) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  return <div className="auth-field"><label htmlFor={id}>{label}</label><div className="auth-password-input">
    <input id={id} name={name} type={visible ? 'text' : 'password'} value={value} onChange={event => onChange(event.target.value)}
      autoComplete={current ? 'current-password' : 'new-password'} autoCapitalize="none" spellCheck={false}
      required minLength={current ? undefined : 15} maxLength={256} disabled={pending} aria-describedby={current ? undefined : `${id}-hint`} />
    <button type="button" className="auth-password-toggle" aria-label={`${visible ? 'Ocultar' : 'Mostrar'} ${label.toLowerCase()}`} aria-pressed={visible} onClick={() => setVisible(value => !value)} disabled={pending}>{visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}</button>
  </div>{!current && <small className="auth-field-hint" id={`${id}-hint`}>Use de 15 a 128 caracteres. Uma frase com várias palavras ajuda. Você pode colar sua senha.</small>}</div>;
}

function EmailField({ value, onChange, pending }: { value: string; onChange: (value: string) => void; pending: boolean }) {
  const id = useId();
  return <div className="auth-field"><label htmlFor={id}>Seu e-mail</label><input id={id} name="email" type="email" autoComplete="username" inputMode="email" autoCapitalize="none" spellCheck={false} value={value} onChange={event => onChange(event.target.value)} placeholder="voce@exemplo.com" required maxLength={254} disabled={pending} /></div>;
}

function FormError({ error }: { error: string | null }) {
  return error ? <p className="form-error" role="alert">{error}</p> : null;
}

function SubmitButton({ pending, children, pendingLabel = 'Aguarde…' }: { pending: boolean; children: ReactNode; pendingLabel?: string }) {
  return <button type="submit" className="button button-primary auth-full-width" disabled={pending}>{pending ? <><RefreshCw size={17} className="spinning" aria-hidden="true" /> {pendingLabel}</> : <>{children}<ArrowRight size={17} aria-hidden="true" /></>}</button>;
}

const loginNotices: Record<string, string> = {
  'password-reset': 'Senha redefinida. Entre com sua nova senha.',
  'password-changed': 'Senha alterada. Entre novamente com sua nova senha.',
};

export function LoginPage() {
  const { status, org, user, reload } = useAuth();
  const [searchParams] = useSearchParams();
  const [email, setEmail] = useState(''), [password, setPassword] = useState('');
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
  const loginRequest = useRef<AbortController | null>(null);
  useEffect(() => () => loginRequest.current?.abort(), []);
  const intent = readJourneyIntent(searchParams.toString());
  if (org && user && !pending && searchParams.get('switch') !== '1') {
    return <Navigate to={withJourneyIntent(sessionHome(org), org.kind === 'matraca' ? intent : null)} replace />;
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loginRequest.current) return;
    const controller = new AbortController();
    loginRequest.current = controller;
    setPending(true); setError(null);
    try {
      const result = await apiJson<{ destination: '/app' | '/backoffice' }>('/api/auth/login', {
        method: 'POST', body: { email: email.trim(), password }, signal: controller.signal,
        timeoutMs: isCloudDev() ? cloudAuthTimeoutMs : undefined,
      });
      if (controller.signal.aborted) return;
      setPassword('');
      // /app applies the allowlisted intent only after confirming a Matraca session.
      window.location.replace(result.destination === '/backoffice' ? '/backoffice' :
        withJourneyIntent('/app', !org || org.kind === 'matraca' ? intent : null));
    } catch (cause) {
      if (controller.signal.aborted) return;
      loginRequest.current = null;
      setError(cause instanceof ApiError && cause.status === 401 ? 'E-mail ou senha inválidos. Confira os dados ou use a recuperação de senha.' : messageFrom(cause));
      setPending(false);
    }
  }
  const notice = loginNotices[searchParams.get('notice') ?? ''];
  return <AuthLayout title="Acesse sua conta" description="Use o e-mail e a senha que você cadastrou." login>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    <form onSubmit={submit} className="auth-form" aria-busy={pending}>
      <EmailField value={email} onChange={setEmail} pending={pending} />
      <PasswordField label="Sua senha" name="password" value={password} onChange={setPassword} pending={pending} current />
      <FormError error={error} /><SubmitButton pending={pending} pendingLabel="Entrando…">Entrar</SubmitButton>
    </form>
    <p className={pending ? 'auth-fine-print' : 'sr-only'} role="status">{pending ? 'Confirmando seu acesso. Isso pode levar alguns segundos.' : ''}</p>
    {status === 'error' && !pending && !error && <div className="form-notice" role="status">A verificação inicial falhou. Você pode entrar com sua senha. <button type="button" className="button button-text" onClick={reload}>Verificar novamente</button></div>}
    <div className="auth-links"><Link to="/forgot-password">Esqueci minha senha</Link><Link to="/activate-invitation">Ativar convite</Link></div>
    {org?.kind === 'matraca' && <div className="auth-registration-options"><p>Ainda não tem uma conta?</p><Link className="button button-secondary auth-full-width" to={withJourneyIntent('/register/client', intent)}>Criar conta de cliente</Link><Link className="button button-text auth-full-width" to={withJourneyIntent('/register/mentor', intent)}>Quero ser mentor</Link></div>}
    {org?.kind === 'partner' && <p className="auth-fine-print">Para obter acesso, procure a sua organização.</p>}
    {org?.kind === 'backoffice' && <p className="auth-fine-print">Ambiente exclusivo para a equipe autorizada do Matraca.</p>}
    <p className="auth-fine-print">Já usava um link para entrar? Use “Esqueci minha senha” para definir sua senha.</p>
  </AuthLayout>;
}

export function RegistrationPage({ profile }: { profile: 'client' | 'mentor' }) {
  const { status, org, user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const intent = org?.kind === 'matraca' ? readJourneyIntent(location.search) : null;
  const [name, setName] = useState(''), [email, setEmail] = useState(''), [password, setPassword] = useState('');
  const [adultConfirmed, setAdultConfirmed] = useState(false);
  const [pilotTermsAccepted, setPilotTermsAccepted] = useState(false);
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
  if (status !== 'ready' || !org) return <AccessState />;
  if (org.kind !== 'matraca') return <Navigate to={withJourneyIntent('/login', intent)} replace />;
  if (user) {
    const missing = !user.roles.includes(profile === 'mentor' ? 'mentor' : 'student');
    const canAdd = user.roles.some(role => role === 'student' || role === 'mentor');
    return <Navigate to={missing && canAdd ? `/account/profiles?enable=${profile}` : withJourneyIntent(sessionHome(org), intent)} replace />;
  }
  const mentor = profile === 'mentor';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !adultConfirmed || !pilotTermsAccepted) return;
    setPending(true); setError(null);
    try {
      const result = await apiJson<{ challengeId: string }>(`/api/auth/register/${profile}`, {
        method: 'POST', body: { name: name.trim(), email: email.trim(), password, adultConfirmed, pilotTermsAccepted },
      });
      const verification = new URLSearchParams({ challengeId: result.challengeId });
      if (mentor) verification.set('profile', 'mentor');
      setPassword(''); navigate(withJourneyIntent(`/verify-email?${verification}`, intent));
    } catch (cause) { setError(messageFrom(cause)); setPending(false); }
  }
  return <AuthLayout title={mentor ? 'Compartilhe sua experiência.' : 'Encontre seu ponto de partida.'} description={mentor ? 'Crie sua conta de mentor. Seu cadastro não libera ofertas nem acesso aos materiais de clientes.' : 'Crie sua conta para começar a praticar com o Matraca.'}>
    <form className="auth-form" onSubmit={submit} aria-busy={pending}>
      <div className="auth-field"><label htmlFor="auth-name">Como podemos chamar você?</label><input id="auth-name" name="name" autoComplete="name" value={name} onChange={event => setName(event.target.value)} required minLength={1} maxLength={120} disabled={pending} /></div>
      <EmailField value={email} onChange={setEmail} pending={pending} /><PasswordField label="Crie sua senha" name="password" value={password} onChange={setPassword} pending={pending} />
      <fieldset className="auth-registration-confirmations" disabled={pending}>
        <legend>Condições do cadastro avulso</legend>
        <label className="auth-confirmation">
          <input type="checkbox" name="adultConfirmed" required checked={adultConfirmed}
            onChange={event => setAdultConfirmed(event.target.checked)} />
          Declaro que tenho 18 anos ou mais
        </label>
        <p id="auth-pilot-terms">
          Pagamentos e repasses no marketplace são simulados. O cliente escolhe quais gravações e relatórios autoriza o mentor a consultar.
        </p>
        <label className="auth-confirmation">
          <input type="checkbox" name="pilotTermsAccepted" required aria-describedby="auth-pilot-terms"
            checked={pilotTermsAccepted} onChange={event => setPilotTermsAccepted(event.target.checked)} />
          Li e aceito os termos do piloto
        </label>
      </fieldset>
      <FormError error={error} /><SubmitButton pending={pending}>{mentor ? 'Criar conta de mentor' : 'Criar conta de cliente'}</SubmitButton>
    </form><p className="auth-fine-print">Você confirma seu e-mail com um código antes de entrar.</p><div className="auth-links"><Link to={withJourneyIntent('/login', intent)}>Já tenho uma conta</Link><Link to={withJourneyIntent(mentor ? '/register/client' : '/register/mentor', intent)}>{mentor ? 'Quero praticar como cliente' : 'Quero ser mentor'}</Link></div>
  </AuthLayout>;
}

const challengePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function VerificationPage({ invitation = false }: { invitation?: boolean }) {
  const [params, setParams] = useSearchParams();
  const { org } = useAuth();
  const intent = org?.kind === 'matraca' ? readJourneyIntent(params.toString()) : null;
  const challengeId = params.get('challengeId') ?? '';
  const mentorSignup = !invitation && params.get('profile') === 'mentor';
  const restartPath = invitation ? '/activate-invitation' : mentorSignup ? '/register/mentor' : '/register/client';
  const [code, setCode] = useState(''), [password, setPassword] = useState('');
  const [pending, setPending] = useState(false), [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const validId = challengePattern.test(challengeId);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pending || !validId) return;
    setPending(true); setError(null); setNotice(null);
    try {
      await apiJson<void>(invitation ? '/api/auth/activate-invitation' : '/api/auth/verify-email', { method: 'POST', body: { challengeId, code, ...(invitation ? { password } : {}) } });
      setPassword(''); setCode(''); setComplete(true);
    } catch (cause) { setError(messageFrom(cause)); }
    finally { setPending(false); }
  }
  async function resend() {
    if (pending || !validId) return;
    setPending(true); setError(null); setNotice(null);
    try {
      const result = await apiJson<{ challengeId: string }>('/api/auth/resend-code', { method: 'POST', body: { challengeId } });
      if (result.challengeId !== challengeId) {
        setCode('');
        setParams({
          challengeId: result.challengeId,
          ...(mentorSignup ? { profile: 'mentor' } : {}),
          ...(intent ? { intent } : {}),
        }, { replace: true });
      }
      setNotice('Se um novo código puder ser enviado, ele chegará ao seu e-mail. Aguarde um minuto entre solicitações.');
    } catch (cause) { setError(messageFrom(cause)); }
    finally { setPending(false); }
  }
  if (complete) return <AuthLayout title={invitation ? 'Conta ativada' : 'E-mail confirmado'} description="Agora entre com seu e-mail e sua senha para continuar."><div className="auth-success" role="status"><CircleCheck size={25} aria-hidden="true" /><p>{invitation ? 'Sua senha foi definida.' : 'Seu cadastro foi confirmado.'}</p></div><Link className="button button-primary auth-full-width" to={withJourneyIntent('/login', intent)}>Entrar na minha conta<ArrowRight size={17} aria-hidden="true" /></Link></AuthLayout>;
  return <AuthLayout title={invitation ? 'Ative sua conta.' : 'Confirme seu e-mail.'} description="Se a solicitação puder ser atendida, você receberá um código de 8 dígitos. Use o mesmo navegador em que iniciou o pedido.">
    {validId ? <><form className="auth-form" onSubmit={submit} aria-busy={pending}>
      <div className="auth-field"><label htmlFor="auth-code">{invitation ? 'Código de ativação' : 'Código de confirmação'}</label><input id="auth-code" className="auth-code" name="code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" minLength={8} maxLength={8} value={code} onChange={event => setCode(event.target.value.replace(/\s/g, ''))} required disabled={pending} aria-describedby="auth-code-hint" /><small className="auth-field-hint" id="auth-code-hint">O código vale por 10 minutos. Você pode colar os 8 dígitos.</small></div>
      {invitation && <PasswordField label="Crie sua senha" name="password" value={password} onChange={setPassword} pending={pending} />}
      <FormError error={error} />{notice && <p className="form-notice" role="status">{notice}</p>}<SubmitButton pending={pending}>{invitation ? 'Ativar minha conta' : 'Confirmar e-mail'}</SubmitButton>
    </form><button className="button button-text auth-full-width" type="button" onClick={() => void resend()} disabled={pending}>Reenviar código</button></> : <p className="form-error" role="alert">Inicie uma nova solicitação para receber seu código.</p>}
    <div className="auth-links"><Link to={withJourneyIntent(restartPath, intent)}>Começar novamente</Link><Link to={withJourneyIntent('/login', intent)}>Voltar para entrar</Link></div>
  </AuthLayout>;
}

export function InvitationPage() {
  const [params] = useSearchParams();
  return params.has('challengeId') ? <VerificationPage invitation /> : <EmailRequestPage invitation />;
}

export function EmailRequestPage({ invitation = false }: { invitation?: boolean }) {
  const navigate = useNavigate();
  const [email, setEmail] = useState(''), [pending, setPending] = useState(false), [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pending) return;
    setPending(true); setError(null);
    try {
      const result = await apiJson<{ challengeId?: string }>(invitation ? '/api/auth/request-invitation' : '/api/auth/forgot-password', { method: 'POST', body: { email: email.trim() } });
      if (invitation) navigate(`/activate-invitation?challengeId=${encodeURIComponent(result.challengeId ?? '')}`);
      else setComplete(true);
    } catch (cause) { setError(messageFrom(cause)); }
    finally { setPending(false); }
  }
  return <AuthLayout title={invitation ? 'Recebeu um convite?' : 'Vamos recuperar seu acesso.'} description={invitation ? 'Informe o e-mail cadastrado pela sua organização para receber um código e definir sua senha.' : 'Informe seu e-mail para receber um link de redefinição de senha. Ele não entra na sua conta.'}>
    {complete ? <div className="auth-requested" role="status"><Mail size={26} aria-hidden="true" /><h3>Confira seu e-mail</h3><p>Se a solicitação puder ser atendida, enviaremos as instruções. O link vale por 15 minutos.</p><button className="button button-secondary auth-full-width" onClick={() => { setComplete(false); setError(null); }} type="button">Usar outro e-mail</button></div>
      : <form onSubmit={submit} className="auth-form" aria-busy={pending}><EmailField value={email} onChange={setEmail} pending={pending} /><FormError error={error} /><SubmitButton pending={pending}>{invitation ? 'Solicitar código de ativação' : 'Enviar recuperação'}</SubmitButton></form>}
    <div className="auth-links"><Link to="/login">Voltar para entrar</Link>{invitation && <Link to="/forgot-password">Já tenho uma conta</Link>}</div>
  </AuthLayout>;
}

export function ResetPasswordPage() {
  const location = useLocation();
  // Keep the reset proof only in this mounted page. Reloading requires reopening the email.
  const [token, setToken] = useState(() => location.hash.slice(1));
  const [password, setPassword] = useState(''), [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
  const linkRevision = useRef(0);
  const submitting = useRef(false);
  useEffect(() => {
    function captureLink() {
      const { hash, pathname, search } = window.location;
      if (!hash || hash === '#conteudo') return;
      window.history.replaceState(window.history.state, '', pathname + search);
      linkRevision.current += 1;
      setToken(hash.slice(1));
      setPassword('');
      setError(null);
    }

    captureLink();
    window.addEventListener('hashchange', captureLink);
    return () => {
      window.removeEventListener('hashchange', captureLink);
      linkRevision.current += 1;
    };
  }, []);
  const validToken = /^[A-Za-z0-9_-]{43}$/u.test(token);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (submitting.current || !validToken) return;
    const revision = linkRevision.current;
    submitting.current = true;
    setPending(true); setError(null);
    try {
      await apiJson<void>('/api/auth/reset-password', { method: 'POST', body: { token, password } });
      if (revision !== linkRevision.current) return;
      setPassword(''); setToken(''); window.location.replace('/login?notice=password-reset');
    } catch (cause) {
      if (revision === linkRevision.current) setError(messageFrom(cause));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }
  return <AuthLayout title="Defina sua nova senha." description="Depois da alteração, suas sessões serão encerradas. Você entra novamente com a nova senha.">
    {validToken ? <form className="auth-form" onSubmit={submit} aria-busy={pending}><PasswordField label="Nova senha" name="password" value={password} onChange={setPassword} pending={pending} /><FormError error={error} /><SubmitButton pending={pending}>Redefinir senha</SubmitButton></form>
      : <p className="form-error" role="alert">Abra o link recebido por e-mail para redefinir sua senha. Se ele expirou, solicite outro.</p>}
    <div className="auth-links"><Link to="/forgot-password">Solicitar nova recuperação</Link><Link to="/login">Voltar para entrar</Link></div>
  </AuthLayout>;
}

export function ChangePasswordPage() {
  const { status, org, user, logout } = useAuth();
  const navigate = useNavigate();
  const [currentPassword, setCurrentPassword] = useState(''), [newPassword, setNewPassword] = useState('');
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
  if (status !== 'ready' || !org) return <AccessState />;
  if (!user) return <Navigate to="/session-expired" replace />;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pending) return;
    setPending(true); setError(null);
    try {
      await apiJson<void>('/api/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } });
      setCurrentPassword(''); setNewPassword(''); window.location.replace('/login?notice=password-changed');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        // A wrong current password and an expired session share 401. Probe the session
        // before clearing it, so a typing error does not sign out a valid identity.
        try { await apiJson('/api/auth/session'); setError('Não foi possível confirmar sua senha atual. Confira e tente novamente.'); }
        catch (sessionError) {
          if (sessionError instanceof ApiError && sessionError.status === 401) { await logout(); navigate('/session-expired', { replace: true }); }
          else setError(messageFrom(sessionError));
        }
      } else setError(messageFrom(cause));
      setPending(false);
    }
  }
  return <AuthLayout title="Altere sua senha." description="Confirme sua senha atual e escolha uma nova. Você precisará entrar novamente em todos os seus dispositivos.">
    <form className="auth-form" onSubmit={submit} aria-busy={pending}>
      <input type="text" name="username" autoComplete="username" value={user.email} readOnly className="auth-username" tabIndex={-1} aria-label="E-mail da conta" />
      <PasswordField label="Senha atual" name="currentPassword" value={currentPassword} onChange={setCurrentPassword} pending={pending} current />
      <PasswordField label="Nova senha" name="newPassword" value={newPassword} onChange={setNewPassword} pending={pending} /><FormError error={error} /><SubmitButton pending={pending}>Alterar senha</SubmitButton>
    </form><div className="auth-links"><Link to={sessionHome(org)}>Voltar ao meu espaço</Link><Link to="/forgot-password">Esqueci minha senha</Link></div>
  </AuthLayout>;
}

export function SessionExpiredPage() {
  return <AuthLayout title="Sua sessão terminou." description="Entre novamente para continuar no seu espaço."><Link className="button button-primary auth-full-width auth-return" to="/login">Entrar na minha conta<ArrowRight size={17} aria-hidden="true" /></Link></AuthLayout>;
}

export function LoginConfirmationPage() {
  useEffect(() => { if (window.location.hash || window.location.search) window.history.replaceState(window.history.state, '', '/login/confirm'); }, []);
  return <AuthLayout title="O acesso agora é com senha." description="Os antigos links de entrada não são mais usados. Se você ainda não definiu uma senha, recupere seu acesso."><div className="auth-links"><Link to="/forgot-password">Definir ou recuperar minha senha</Link><Link to="/login">Entrar com senha</Link></div></AuthLayout>;
}

const roleNames: Record<string, string> = {
  student: 'Cliente', mentor: 'Mentor', teacher: 'Professor', school: 'Gestão de escola', org_admin: 'Administrador da organização', operator: 'Operação Matraca',
};

export function LogoutButton() {
  const { logout } = useAuth();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await logout();
    } catch (logoutError) {
      setError(messageFrom(logoutError));
      setPending(false);
    }
  }

  return <div className="logout-control"><button className="button button-secondary" type="button" disabled={pending} onClick={() => void signOut()}><LogOut size={16} aria-hidden="true" />{pending ? 'Saindo…' : 'Sair da conta'}</button>{error && <p className="form-error" role="alert">{error}</p>}</div>;
}

export function WorkspaceNavigation() {
  const { user, org } = useAuth();
  const location = useLocation();
  if (!user || !/^\/(app|admin|teacher|backoffice|account|mentor)(\/|$)/.test(location.pathname)) return null;
  if (org?.kind === 'matraca' && user.roles.includes('mentor') && (/^\/mentor(\/|$)/.test(location.pathname) || !user.roles.includes('student') && location.pathname === '/account/profiles')) return <div className="workspace-nav-wrap"><nav className="workspace-nav container" aria-label="Navegação do mentor"><NavLink to="/mentor" end><UserRound size={16} aria-hidden="true" />Área do mentor</NavLink><NavLink to="/mentor/profile"><ClipboardList size={16} aria-hidden="true" />Meu perfil</NavLink><NavLink to="/mentor/offers"><ClipboardList size={16} aria-hidden="true" />Minhas ofertas</NavLink><NavLink to="/mentor/calendar"><CalendarDays size={16} aria-hidden="true" />Disponibilidade</NavLink><NavLink to="/mentor/requests"><Users size={16} aria-hidden="true" />Mural</NavLink><NavLink to="/mentor/proposals"><ClipboardList size={16} aria-hidden="true" />Propostas</NavLink><NavLink to="/mentor/services"><ReceiptText size={16} aria-hidden="true" />Atendimentos</NavLink><NavLink to="/mentor/notifications"><Bell size={16} aria-hidden="true" />Notificações</NavLink><NavLink to="/mentor/finance"><Wallet size={16} aria-hidden="true" />Financeiro</NavLink><NavLink to="/mentor/blocked-people"><Users size={16} aria-hidden="true" />Pessoas bloqueadas</NavLink><NavLink to="/mentor/account"><UserRound size={16} aria-hidden="true" />Conta</NavLink>{user.roles.includes('student') && <NavLink to="/app/today"><Compass size={16} aria-hidden="true" />Área de cliente</NavLink>}</nav></div>;
  if (org?.kind === 'matraca' && user.roles.includes('student') && /^\/(app|account)(\/|$)/.test(location.pathname)) return <div className="workspace-nav-wrap"><nav className="workspace-nav container" aria-label="Navegação do seu espaço"><NavLink to="/app/today"><Compass size={16} aria-hidden="true" />Hoje</NavLink><NavLink to="/app/recordings"><AudioLines size={16} aria-hidden="true" />Praticar</NavLink><NavLink to="/app/evolution"><TrendingUp size={16} aria-hidden="true" />Evolução</NavLink><NavLink to="/app/requests"><ClipboardList size={16} aria-hidden="true" />Pedidos de ajuda</NavLink><NavLink to="/app/services"><ReceiptText size={16} aria-hidden="true" />Serviços</NavLink><NavLink to="/app/notifications"><Bell size={16} aria-hidden="true" />Notificações</NavLink><NavLink to="/app/blocked-people"><Users size={16} aria-hidden="true" />Pessoas bloqueadas</NavLink><NavLink to="/account"><UserRound size={16} aria-hidden="true" />Conta</NavLink>{user.roles.includes('mentor') && <NavLink to="/mentor"><Users size={16} aria-hidden="true" />Área de mentor</NavLink>}</nav></div>;
  return <div className="workspace-nav-wrap"><nav className="workspace-nav container" aria-label="Navegação do seu espaço">{org?.kind !== 'backoffice' && !user.roles.includes('student') && <NavLink to="/app" end><UserRound size={16} aria-hidden="true" />Visão geral</NavLink>}{user.roles.includes('student') && <NavLink to="/app/journey"><Compass size={16} aria-hidden="true" />Minha jornada</NavLink>}{user.roles.includes('student') && <NavLink to="/app/classes"><Users size={16} aria-hidden="true" />Minhas turmas</NavLink>}{user.roles.includes('student') && org?.settings.coursesEnabled !== false && <NavLink to="/app/courses"><BookOpen size={16} aria-hidden="true" />Meus cursos</NavLink>}{user.roles.includes('student') && <NavLink to="/app/recordings"><AudioLines size={16} aria-hidden="true" />Estúdio de prática</NavLink>}{user.roles.includes('student') && <NavLink to="/app/evaluations"><ClipboardList size={16} aria-hidden="true" />Avaliações</NavLink>}{user.roles.includes('student') && <NavLink to="/app/evolution"><TrendingUp size={16} aria-hidden="true" />Evolução</NavLink>}{user.roles.includes('student') && <NavLink to="/app/mentoring"><MessageSquare size={16} aria-hidden="true" />Mentorias</NavLink>}{user.roles.includes('teacher') && <NavLink to="/teacher/mentoring"><MessageSquare size={16} aria-hidden="true" />Acompanhamento docente</NavLink>}{user.roles.some(role => role === 'org_admin' || role === 'school') && <NavLink to="/admin/mentoring"><MessageSquare size={16} aria-hidden="true" />Acompanhamento</NavLink>}{user.roles.includes('student') && <NavLink to="/app/achievements"><Trophy size={16} aria-hidden="true" />Conquistas</NavLink>}{user.roles.includes('org_admin') && <NavLink to="/admin/gamification"><Trophy size={16} aria-hidden="true" />Rankings</NavLink>}{user.roles.includes('student') && org?.kind === 'matraca' && <NavLink to="/app/store"><ShoppingBag size={16} aria-hidden="true" />Loja</NavLink>}{user.roles.includes('org_admin') && org?.kind === 'partner' && <NavLink to="/admin/billing"><ReceiptText size={16} aria-hidden="true" />Faturamento</NavLink>}{user.roles.includes('student') && <NavLink to="/app/wallet"><Wallet size={16} aria-hidden="true" />Minha carteira</NavLink>}{user.roles.includes('teacher') && <NavLink to="/teacher"><BookOpen size={16} aria-hidden="true" />Área do professor</NavLink>}{user.roles.some(role => role === 'org_admin' || role === 'school') && <NavLink to="/admin/education"><Users size={16} aria-hidden="true" />Pessoas e turmas</NavLink>}{user.roles.some(role => role === 'org_admin' || role === 'school') && <NavLink to="/admin/credits"><Wallet size={16} aria-hidden="true" />Créditos</NavLink>}{user.roles.some(role => role === 'org_admin' || role === 'school') && <NavLink to="/admin/courses"><BookOpen size={16} aria-hidden="true" />Cursos</NavLink>}{user.roles.includes('org_admin') && <NavLink to="/admin" end><Building2 size={16} aria-hidden="true" />Identidade e preferências</NavLink>}{org?.kind === 'backoffice' && user.roles.includes('operator') && <><NavLink to="/backoffice" end><Building2 size={16} aria-hidden="true" />Organizações</NavLink><NavLink to="/backoffice/mentors"><Users size={16} aria-hidden="true" />Mentores</NavLink><NavLink to="/backoffice/marketplace/orders"><ReceiptText size={16} aria-hidden="true" />Pedidos de serviços</NavLink><NavLink to="/backoffice/marketplace/reports"><ClipboardList size={16} aria-hidden="true" />Denúncias</NavLink><NavLink to="/backoffice/marketplace/order-reports"><MessageSquare size={16} aria-hidden="true" />Denúncias de pedidos</NavLink><NavLink to="/backoffice/marketplace/cases"><ClipboardList size={16} aria-hidden="true" />Casos de atendimento</NavLink><NavLink to="/backoffice/operations"><Activity size={16} aria-hidden="true" />Operação</NavLink><NavLink to="/backoffice/login-tips"><MessageSquare size={16} aria-hidden="true" />Dicas de login</NavLink><NavLink to="/backoffice/courses"><BookOpen size={16} aria-hidden="true" />Cursos</NavLink><NavLink to="/backoffice/gamification"><Trophy size={16} aria-hidden="true" />Rankings</NavLink><NavLink to="/backoffice/credits"><Wallet size={16} aria-hidden="true" />Créditos</NavLink><NavLink to="/backoffice/commerce"><ShoppingBag size={16} aria-hidden="true" />Loja e pedidos</NavLink><NavLink to="/backoffice/billing"><ReceiptText size={16} aria-hidden="true" />Faturamento</NavLink></>}{org?.kind === 'matraca' && <NavLink to="/app/services"><ReceiptText size={16} aria-hidden="true" />Meus serviços</NavLink>}<NavLink to="/account/password"><LockKeyhole size={16} aria-hidden="true" />Alterar senha</NavLink></nav></div>;
}

export function AuthenticatedArea({ area = 'student', children }: { area?: 'student' | 'admin' | 'teacher' | 'learner' | 'backoffice' | 'mentor'; children?: ReactNode }) {
  const { status, org, user } = useAuth();
  const location = useLocation();
  if (status !== 'ready' || !org) return <AccessState />;
  if (!user) return <Navigate to={withJourneyIntent('/login', org.kind === 'matraca' ? readJourneyIntent(location.search) : null)} replace />;

  const canAdmin = user.roles.some(role => role === 'org_admin' || role === 'school');
  const canOperate = org.kind === 'backoffice' && user.roles.includes('operator');
  const allowed = area === 'mentor' ? org.kind === 'matraca' && user.roles.includes('mentor') : area === 'backoffice' ? canOperate : area === 'admin' ? canAdmin : area === 'teacher' ? user.roles.includes('teacher') : area === 'learner' ? user.roles.includes('student') : org.kind !== 'backoffice';
  if (area === 'student' && canOperate) return <Navigate to="/backoffice" replace />;

  if (!allowed) return (
    <section className="access-state container"><span className="access-state-icon"><LockKeyhole size={27} aria-hidden="true" /></span><span className="eyebrow">ACESSO RESTRITO</span><h1>Esta área tem outro perfil de acesso.</h1><p>Sua conta está conectada a {org.name}, mas não tem permissão para acessar esta área.</p><div className="access-state-actions">{(org.kind !== 'backoffice' || canOperate) && <Link className="button button-primary" to={sessionHome(org)}>Ir para meu espaço <ArrowRight size={17} aria-hidden="true" /></Link>}<LogoutButton /></div></section>
  );

  if (children) return children;

  const heading = area === 'backoffice' ? 'Um espaço para cuidar de cada jornada.' : area === 'admin' ? 'Acompanhe quem aprende com você.' : 'Sua voz já tem um lugar aqui.';

  return (
    <section className="member-page container">
      <div className="member-breadcrumb"><Link to={sessionHome(org)}>Meu espaço</Link><ChevronRight size={14} aria-hidden="true" /><span>{area === 'backoffice' ? 'Backoffice' : area === 'admin' ? 'Gestão' : 'Visão geral'}</span></div>
      <div className="member-heading"><div><span className="eyebrow">{org.name}</span><h1>Olá, {user.name.split(' ')[0]}.</h1><p>{heading}</p></div><LogoutButton /></div>
      <div className="member-grid">
        <article className="member-identity"><span className="member-avatar"><UserRound size={28} strokeWidth={1.6} aria-hidden="true" /></span><h2>{user.name}</h2><p>{user.email}</p><div className="role-tags">{user.roles.map(role => <span key={role}>{role === 'student' && org.kind === 'partner' ? 'Aluno' : roleNames[role] ?? 'Perfil da organização'}</span>)}</div><div className="identity-divider" /><span className="member-org-label">Organização atual</span><strong className="member-org-name"><Building2 size={16} aria-hidden="true" />{org.name}</strong><span className="session-confirmation"><CircleCheck size={14} aria-hidden="true" />Acesso confirmado</span><p className="member-isolation-note">Seu perfil e sua jornada ficam separados dos seus acessos em outras organizações.</p></article>
        <div className="member-main">
          {user.roles.includes('mentor') && org.kind === 'matraca' && <div className="form-notice">
            <strong>Seu perfil de mentor</strong><p><Link to="/mentor">Abra a área profissional</Link> para acompanhar a candidatura, as ofertas e os atendimentos.</p>
          </div>}
          <div className="education-dashboard-links">{user.roles.includes('student') && org.settings.coursesEnabled !== false && <Link to="/app/courses"><BookOpen size={20} /><span><strong>Meus cursos</strong><small>Conteúdo, práticas e referências da sua jornada.</small></span><ArrowRight size={17} /></Link>}{canAdmin && <Link to="/admin/courses"><BookOpen size={20} /><span><strong>Cursos e programas</strong><small>{user.roles.includes('org_admin') ? 'Monte a metodologia e publique para seus alunos.' : 'Atribua os programas da organização à sua escola.'}</small></span><ArrowRight size={17} /></Link>}{user.roles.includes('student') && <Link to="/app/wallet"><Wallet size={20} /><span><strong>Minha carteira</strong><small>Saldo disponível, recebimentos e histórico de consumo.</small></span><ArrowRight size={17} /></Link>}{canAdmin && <Link to="/admin/credits"><Wallet size={20} /><span><strong>Gestão de créditos</strong><small>Carteiras, concessões e limites das escolas.</small></span><ArrowRight size={17} /></Link>}{user.roles.includes('student') && <Link to="/app/classes"><Users size={20} /><span><strong>Minhas turmas e escolas</strong><small>Acompanhe seus vínculos e seu histórico.</small></span><ArrowRight size={17} /></Link>}{user.roles.includes('teacher') && <Link to="/teacher"><BookOpen size={20} /><span><strong>Minha área de professor</strong><small>Turmas e alunos atribuídos a você.</small></span><ArrowRight size={17} /></Link>}{canAdmin && <Link to="/admin/education"><Users size={20} /><span><strong>Pessoas e turmas</strong><small>Cadastros, vínculos e gestão escolar.</small></span><ArrowRight size={17} /></Link>}</div>
          {user.roles.includes('teacher') && <Link className="member-management-link" to="/teacher/mentoring">
            <span><MessageSquare size={17} aria-hidden="true" />Consulte mentorias e planos dos seus alunos.</span>
            <span>Abrir mentorias <ArrowRight size={16} aria-hidden="true" /></span>
          </Link>}
          {canAdmin && <Link className="member-management-link" to="/admin/mentoring">
            <span><MessageSquare size={17} aria-hidden="true" />Acompanhe a evolução dos alunos.</span>
            <span>Abrir acompanhamento <ArrowRight size={16} aria-hidden="true" /></span>
          </Link>}
          {area === 'student' && canAdmin && <Link className="member-management-link" to="/admin"><span><Check size={17} aria-hidden="true" />Você também tem acesso à gestão.</span><span>Abrir gestão <ArrowRight size={16} aria-hidden="true" /></span></Link>}
          {area === 'admin' && <Link className="button button-text" to="/app">Voltar ao meu espaço <ArrowRight size={16} aria-hidden="true" /></Link>}
        </div>
      </div>
    </section>
  );
}
