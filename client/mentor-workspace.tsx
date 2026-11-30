import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { ArrowRight, Check, Upload, X } from 'lucide-react';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea, LogoutButton, PasswordField, useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import {
  MentorError,
  MentorHeading,
  MentorHistory,
  MentorStatus,
  mentorDate,
  mentorError,
  mentorFormats,
  mentorServices,
} from './mentor-shared';

type Asset = MentorProfileView['assets'][number];
const ownProfile = '/api/marketplace/me/mentor-profile';
const assetPath = (id: string) => `/api/marketplace/me/mentor-assets/${id}`;
const lines = (value: string) =>
  value
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean);
function NativeAccount({ children }: { children: ReactNode }) {
  const { org } = useAuth();
  return org?.kind === 'matraca' ? children : <Navigate to="/app" replace />;
}
export function MentorHomePage() {
  return (
    <AuthenticatedArea area="mentor">
      <MentorHome />
    </AuthenticatedArea>
  );
}
function MentorHome() {
  const { user } = useAuth();
  const request = useJourneyRead<MentorProfileView>(ownProfile);
  return (
    <section className="avulso-page container">
      <MentorHeading title="Área do mentor">
        Olá, {user?.name.split(' ')[0]}. Prepare seu perfil e acompanhe sua candidatura.
      </MentorHeading>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="sua candidatura" />
      ) : (
        <>
          <MentorStatus data={request.data} />
          <div className="mentor-home-grid">
            <article className="avulso-card">
              <h2>Seu perfil profissional</h2>
              <p>
                Apresente sua experiência e as situações em que pode ajudar. Você escolhe o que entra nas
                informações públicas.
              </p>
              <Link className="button button-primary" to="/mentor/profile">
                {request.data.profile.revision === 0 ? 'Completar meu perfil' : 'Acompanhar meu perfil'}
                <ArrowRight size={16} aria-hidden="true" />
              </Link>
            </article>
            <article className="avulso-card">
              <h2>Serviços e clientes</h2>
              <p>
                Prepare ofertas de aulas particulares, avaliação humana de gravações e mentoria com plano de
                desenvolvimento. A publicação exige perfil aprovado.
              </p>
              <p>A candidatura não concede acesso aos materiais de clientes.</p>
              <Link className="button button-primary" to="/mentor/offers">
                Gerenciar minhas ofertas
              </Link>
              <div className="avulso-actions"><Link to="/mentor/calendar">Configurar disponibilidade</Link><Link to="/mentor/requests">Conhecer pedidos de ajuda</Link><Link to="/mentor/proposals">Acompanhar minhas propostas</Link></div>
            </article>
          </div>
        </>
      )}
    </section>
  );
}
export function MentorAccountPage() {
  return (
    <AuthenticatedArea area="mentor">
      <MentorAccount />
    </AuthenticatedArea>
  );
}
function MentorAccount() {
  const { user } = useAuth();
  return (
    <section className="avulso-page container">
      <MentorHeading title="Minha conta de mentor">Uma identidade para seus perfis no Matraca.</MentorHeading>
      <article className="avulso-card mentor-account">
        <h2>{user?.name}</h2>
        <p>{user?.email}</p>
        <div className="avulso-actions">
          {user?.roles.includes('student') ? (
            <Link className="button button-primary" to="/app/today">
              Ir para área de cliente
            </Link>
          ) : (
            <Link className="button button-primary" to="/account/profiles?enable=client">
              Ativar área de cliente
            </Link>
          )}
          <Link className="button button-secondary" to="/account/password">
            Alterar senha
          </Link>
          <LogoutButton />
        </div>
      </article>
    </section>
  );
}
export function EnableProfilePage() {
  return (
    <AuthenticatedArea>
      <NativeAccount>
        <EnableProfile />
      </NativeAccount>
    </AuthenticatedArea>
  );
}
function EnableProfile() {
  const { user, logout } = useAuth();
  const [params] = useSearchParams(),
    navigate = useNavigate();
  const requested = params.get('enable');
  const target =
    requested === 'mentor' || requested === 'client'
      ? requested
      : user?.roles.includes('student')
        ? 'mentor'
        : 'client';
  const present = Boolean(user?.roles.includes(target === 'client' ? 'student' : 'mentor'));
  const eligible = user?.roles.some((role) => role === 'student' || role === 'mentor');
  const [password, setPassword] = useState(''),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || present) return;
    setPending(true);
    setError(null);
    try {
      const result = await apiJson<{ destination: '/mentor' | '/app/today' }>(`/api/auth/enable-${target}`, {
        method: 'POST',
        body: { currentPassword: password },
      });
      setPassword('');
      window.location.replace(result.destination);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        try {
          await apiJson('/api/auth/session');
          setError('Não foi possível confirmar sua senha atual. Confira e tente novamente.');
        } catch (sessionError) {
          if (sessionError instanceof ApiError && sessionError.status === 401) {
            await logout();
            navigate('/session-expired', { replace: true });
          } else setError(mentorError(sessionError));
        }
      } else setError(mentorError(cause));
      setPending(false);
    }
  }
  return (
    <section className="avulso-page container">
      <MentorHeading title={target === 'mentor' ? 'Ativar perfil de mentor' : 'Ativar área de cliente'}>
        Seu acesso continua na mesma conta. Confirme sua senha para adicionar este perfil.
      </MentorHeading>
      <div className="avulso-card mentor-enable">
        {!eligible ? (
          <p role="alert">Este acesso institucional não permite ativar um perfil avulso.</p>
        ) : present ? (
          <>
            <p>Este perfil já está ativo na sua conta.</p>
            <Link className="button button-primary" to={target === 'mentor' ? '/mentor' : '/app/today'}>
              Abrir minha área
            </Link>
          </>
        ) : (
          <form onSubmit={submit} className="auth-form" aria-busy={pending}>
            <p>
              {target === 'mentor'
                ? 'Você poderá preparar sua candidatura. A aprovação e a publicação do perfil são etapas separadas.'
                : 'Você poderá preparar objetivos e praticar. Seu perfil de mentor permanece como está.'}
            </p>
            <input
              className="auth-username"
              tabIndex={-1}
              aria-label="E-mail da conta"
              name="username"
              autoComplete="username"
              value={user?.email ?? ''}
              readOnly
            />
            <PasswordField
              label="Senha atual"
              name="currentPassword"
              value={password}
              onChange={setPassword}
              current
              pending={pending}
            />
            <MentorError error={error} />
            <button className="button button-primary" type="submit" disabled={pending}>
              {pending
                ? 'Confirmando…'
                : target === 'mentor'
                  ? 'Confirmar e ativar mentor'
                  : 'Confirmar e ativar cliente'}
              <Check size={16} aria-hidden="true" />
            </button>
            <p className="auth-fine-print">
              Ao ativar, os acessos anteriores serão encerrados e este navegador receberá uma nova sessão.
            </p>
            <Link to="/forgot-password">Esqueci minha senha</Link>
          </form>
        )}
      </div>
    </section>
  );
}
export function MentorProfilePage() {
  return (
    <AuthenticatedArea area="mentor">
      <ProfileContent />
    </AuthenticatedArea>
  );
}
function ProfileContent() {
  const request = useJourneyRead<MentorProfileView>(ownProfile);
  return (
    <section className="avulso-page container">
      <MentorHeading title="Meu perfil de mentor">
        Salve um rascunho e confira as informações antes de enviar para análise.
      </MentorHeading>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="seu perfil" />
      ) : (
        <ProfileEditor key={request.data.profile.revision} initial={request.data} reload={request.retry} />
      )}
    </section>
  );
}
function ProfileEditor({ initial, reload }: { initial: MentorProfileView; reload: () => void }) {
  const [data, setData] = useState(initial),
    [draft, setDraft] = useState(initial.profile.draft);
  const [specialties, setSpecialties] = useState(initial.profile.draft.specialties.join('\n')),
    [languages, setLanguages] = useState(initial.profile.draft.languages.join('\n'));
  const [avatar, setAvatar] = useState(initial.profile.avatarAssetId),
    [proofs, setProofs] = useState(initial.profile.proofAssetIds),
    [assets, setAssets] = useState(initial.assets);
  const [pending, setPending] = useState(false),
    [uploading, setUploading] = useState<'avatar' | 'proof' | null>(null),
    [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false),
    [notice, setNotice] = useState('');
  const [preview, setPreview] = useState(false),
    [history, setHistory] = useState(false);
  const uploadController = useRef<AbortController | null>(null);
  const publicHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => () => uploadController.current?.abort(), []);
  useEffect(() => {
    publicHeading.current?.focus();
  }, []);
  const frozen = data.profile.reviewStatus === 'pending' || data.application.status === 'suspended';
  const busy = pending || uploading !== null;
  const formDraft = { ...draft, specialties: lines(specialties), languages: lines(languages) };
  const dirty =
    JSON.stringify(formDraft) !== JSON.stringify(data.profile.draft) ||
    avatar !== data.profile.avatarAssetId ||
    JSON.stringify(proofs) !== JSON.stringify(data.profile.proofAssetIds);
  function adopt(next: MentorProfileView) {
    setData(next);
    setDraft(next.profile.draft);
    setSpecialties(next.profile.draft.specialties.join('\n'));
    setLanguages(next.profile.draft.languages.join('\n'));
    setAvatar(next.profile.avatarAssetId);
    setProofs(next.profile.proofAssetIds);
    setAssets((current) => [
      ...new Map([...current, ...next.assets].map((asset) => [asset.id, asset])).values(),
    ]);
  }
  async function command(action: 'save' | 'submit' | 'withdraw') {
    if (busy) return;
    setPending(true);
    setError(null);
    setConflict(false);
    setNotice('');
    try {
      const result = await apiJson<MentorProfileView>(
        action === 'save' ? ownProfile : `${ownProfile}/${action}`,
        {
          method: action === 'save' ? 'PUT' : 'POST',
          body:
            action === 'save'
              ? {
                  expectedRevision: data.profile.revision,
                  draft: formDraft,
                  avatarAssetId: avatar,
                  proofAssetIds: proofs,
                }
              : {
                  expectedRevision: data.profile.revision,
                  expectedApplicationRevision: data.application.revision,
                },
        },
      );
      adopt(result);
      setNotice(
        action === 'save'
          ? 'Rascunho salvo. As informações públicas só mudam após aprovação.'
          : action === 'submit'
            ? 'Perfil enviado para análise.'
            : 'Submissão retirada. Você pode editar o rascunho.',
      );
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  async function upload(kind: 'avatar' | 'proof', file: File | undefined) {
    if (!file || busy || frozen) return;
    setError(null);
    setNotice('');
    setConflict(false);
    if (file.size > 2 * 1024 * 1024) {
      setError('A imagem deve ter até 2 MiB.');
      return;
    }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setError('Envie uma imagem JPEG, PNG ou WebP.');
      return;
    }
    const controller = new AbortController();
    uploadController.current = controller;
    setUploading(kind);
    const body = new FormData();
    body.set('file', file);
    try {
      const response = await fetch(`/api/marketplace/me/mentor-assets?kind=${kind}`, {
        method: 'POST',
        credentials: 'same-origin',
        mode: 'same-origin',
        headers: { 'x-matraca-request': '1', Accept: 'application/json' },
        body,
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event('matraca:session-expired'));
        throw new ApiError(
          response.status,
          response.status === 429
            ? 'O limite de armazenamento ou envios foi atingido.'
            : response.status === 413
              ? 'A imagem deve ter até 2 MiB.'
              : 'Não foi possível enviar esta imagem. Confira o formato e tente novamente.',
        );
      }
      const { asset } = (await response.json()) as { asset: Asset };
      setAssets((current) => [...current, asset]);
      if (kind === 'avatar') setAvatar(asset.id);
      else setProofs((current) => [...current, asset.id]);
      setNotice('Imagem enviada. Salve o rascunho para vinculá-la ao perfil.');
    } catch (cause) {
      if (controller.signal.aborted) setNotice('Envio cancelado. O rascunho foi preservado.');
      else setError(mentorError(cause));
    } finally {
      uploadController.current = null;
      setUploading(null);
    }
  }
  async function discard(asset: Asset) {
    if (busy) return;
    setPending(true);
    setError(null);
    try {
      await apiJson<void>(assetPath(asset.id), { method: 'DELETE' });
      setAssets((current) => current.filter((item) => item.id !== asset.id));
      setNotice('Arquivo não utilizado excluído.');
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      setPending(false);
    }
  }
  const setField = <Key extends keyof ProfessionalProfile>(key: Key, value: ProfessionalProfile[Key]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const toggle = <Key extends 'formats' | 'serviceCapabilities'>(
    key: Key,
    value: ProfessionalProfile[Key][number],
  ) =>
    setDraft((current) => ({
      ...current,
      [key]: current[key].includes(value as never)
        ? current[key].filter((item) => item !== value)
        : [...current[key], value],
    }));
  const avatarAsset = assets.find((asset) => asset.id === avatar);
  const unused = assets.filter(
    (asset) => asset.id !== avatar && !proofs.includes(asset.id) && asset.available,
  );
  return (
    <>
      <MentorStatus data={data} />
      <form
        className="organization-form avulso-card mentor-editor"
        onSubmit={(event) => {
          event.preventDefault();
          void command('save');
        }}
        aria-busy={busy}
      >
        <h2 ref={publicHeading} tabIndex={-1}>
          Informações públicas
        </h2>
        <p>
          Estas informações compõem seu perfil após aprovação. Não inclua telefone, e-mail, dados de clientes
          ou documentos neste texto.
        </p>
        <fieldset disabled={busy || frozen}>
          <label>
            Nome profissional
            <input
              aria-label="Nome profissional"
              value={draft.displayName}
              maxLength={100}
              onChange={(event) => setField('displayName', event.target.value)}
            />
          </label>
          <label>
            Apresentação
            <textarea
              aria-label="Apresentação"
              rows={5}
              maxLength={2000}
              value={draft.bio}
              onChange={(event) => setField('bio', event.target.value)}
            />
          </label>
          <div className="avulso-field-grid">
            <label>
              Especialidades, uma por linha
              <textarea
                aria-label="Especialidades, uma por linha"
                rows={4}
                value={specialties}
                onChange={(event) => setSpecialties(event.target.value)}
                maxLength={647}
              />
              <small>Até 8 especialidades, com até 80 caracteres cada.</small>
            </label>
            <label>
              Idiomas, um por linha
              <textarea
                aria-label="Idiomas, um por linha"
                rows={4}
                value={languages}
                onChange={(event) => setLanguages(event.target.value)}
                maxLength={204}
              />
              <small>Até 5 idiomas, com até 40 caracteres cada.</small>
            </label>
          </div>
          <label>
            Experiência declarada, opcional
            <textarea
              aria-label="Experiência declarada, opcional"
              rows={4}
              maxLength={1200}
              value={draft.declaredExperience}
              onChange={(event) => setField('declaredExperience', event.target.value)}
            />
          </label>
          <fieldset className="mentor-options">
            <legend>Formatos de atendimento</legend>
            {Object.entries(mentorFormats).map(([key, label]) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={draft.formats.includes(key as ProfessionalProfile['formats'][number])}
                  onChange={() => toggle('formats', key as ProfessionalProfile['formats'][number])}
                />
                {label}
              </label>
            ))}
          </fieldset>
          <fieldset className="mentor-options">
            <legend>Áreas em que pretende atuar</legend>
            {Object.entries(mentorServices).map(([key, label]) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={draft.serviceCapabilities.includes(
                    key as ProfessionalProfile['serviceCapabilities'][number],
                  )}
                  onChange={() =>
                    toggle('serviceCapabilities', key as ProfessionalProfile['serviceCapabilities'][number])
                  }
                />
                {label}
              </label>
            ))}
          </fieldset>
          <section className="mentor-assets">
            <h3>Foto pública opcional</h3>
            {avatar && (
              <div className="mentor-asset-preview">
                {avatarAsset?.available ? (
                  <img src={assetPath(avatar)} alt="Prévia da foto profissional" />
                ) : (
                  <p>Esta foto não está mais disponível.</p>
                )}
                <button className="button button-text" type="button" onClick={() => setAvatar(null)}>
                  Remover foto do rascunho
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            )}
            <label className="mentor-upload-label">
              Selecionar foto
              <input
                aria-label="Selecionar foto"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={(event) => {
                  void upload('avatar', event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
            </label>
          </section>
          <section className="mentor-assets">
            <h3>Comprovações privadas opcionais</h3>
            <p>
              Somente você e a operação durante a análise podem abrir estas imagens. Não são publicadas e não
              geram certificação. Até 3 imagens; acesso às comprovações por até 30 dias.
            </p>
            <ul>
              {proofs.map((id, index) => {
                const asset = assets.find((item) => item.id === id);
                return (
                  <li key={id}>
                    {asset?.available ? (
                      <a href={assetPath(id)} target="_blank" rel="noreferrer">
                        Abrir comprovação {index + 1}
                      </a>
                    ) : (
                      <span>Comprovação {index + 1} indisponível</span>
                    )}
                    {asset?.expiresAt && <small>Disponível até {mentorDate(asset.expiresAt)}</small>}
                    <button
                      className="button button-text"
                      type="button"
                      onClick={() => setProofs((current) => current.filter((item) => item !== id))}
                    >
                      Remover comprovação {index + 1} do rascunho
                    </button>
                  </li>
                );
              })}
            </ul>
            <label className="mentor-upload-label">
              Adicionar comprovação
              <input
                aria-label="Adicionar comprovação"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                disabled={proofs.length >= 3}
                onChange={(event) => {
                  void upload('proof', event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
            </label>
          </section>
          <p className="avulso-muted">
            Use JPEG, PNG ou WebP estático de até 2 MiB e 4096 pixels por dimensão. Salve o rascunho para
            vincular as imagens. A foto só aparece após aprovação e comprovações são sempre privadas. Arquivos
            não utilizados são limpos após 24 horas.
          </p>
          <button className="button button-primary" type="submit">
            {pending ? 'Salvando…' : 'Salvar rascunho'}
            <Check size={16} aria-hidden="true" />
          </button>
        </fieldset>
        {uploading && (
          <div role="status" className="mentor-upload-state">
            <Upload size={18} aria-hidden="true" />
            Enviando {uploading === 'avatar' ? 'foto' : 'comprovação'}…
            <button
              type="button"
              className="button button-text"
              onClick={() => uploadController.current?.abort()}
            >
              Cancelar envio
            </button>
          </div>
        )}
        <MentorError error={error} conflict={conflict} reload={reload} />
        {notice && <p role="status">{notice}</p>}
      </form>
      <section className="avulso-card mentor-submission">
        <h2>Confira antes de enviar</h2>
        <p>
          Para enviar, preencha nome profissional, uma apresentação de pelo menos 20 caracteres,
          especialidades, idiomas, formatos e áreas de atuação. Foto, comprovações e experiência declarada são
          opcionais.
        </p>
        <button
          className="button button-secondary"
          type="button"
          onClick={() => setPreview((value) => !value)}
          aria-expanded={preview}
        >
          {preview ? 'Fechar prévia pública' : 'Ver prévia pública'}
        </button>
        {preview && (
          <div className="mentor-draft-preview">
            <h3>{draft.displayName || 'Nome profissional ainda não preenchido'}</h3>
            <p className="mentor-preserve-text">{draft.bio || 'Apresentação ainda não preenchida'}</p>
            <p>{formDraft.specialties.join(' · ')}</p>
            <p>Idiomas: {formDraft.languages.join(', ')}</p>
            <p>Formatos: {draft.formats.map((item) => mentorFormats[item]).join(', ')}</p>
            <p className="mentor-preserve-text">{draft.declaredExperience}</p>
            <ul>
              {draft.serviceCapabilities.map((service) => (
                <li key={service}>{mentorServices[service]}</li>
              ))}
            </ul>
            <p>Esta é uma prévia do rascunho. Seus comprovantes e os motivos da operação ficam privados.</p>
          </div>
        )}
        {data.application.status !== 'suspended' && (
          <div className="avulso-actions">
            {data.profile.reviewStatus === 'pending' ? (
              <button
                className="button button-secondary"
                type="button"
                disabled={busy}
                onClick={() => void command('withdraw')}
              >
                Retirar da análise para editar
              </button>
            ) : (
              <button
                className="button button-primary"
                type="button"
                disabled={
                  busy || dirty || data.profile.revision === 0 || data.profile.reviewStatus === 'approved'
                }
                onClick={() => void command('submit')}
              >
                Enviar para análise
              </button>
            )}
            {dirty && <p>Salve o rascunho antes de enviar para análise.</p>}
          </div>
        )}
      </section>
      {unused.length > 0 && !frozen && (
        <section className="mentor-unused">
          <h2>Arquivos fora deste rascunho</h2>
          <p>
            Salve a remoção do rascunho antes de excluir. Arquivos da versão publicada ou em análise continuam
            protegidos enquanto estiverem vinculados.
          </p>
          {unused.map((asset, index) => (
            <button
              className="button button-text"
              type="button"
              key={asset.id}
              disabled={busy || dirty}
              onClick={() => void discard(asset)}
            >
              Excluir arquivo não utilizado {index + 1}
            </button>
          ))}
        </section>
      )}
      <button
        className="button button-text mentor-history-toggle"
        type="button"
        aria-expanded={history}
        onClick={() => setHistory((value) => !value)}
      >
        {history ? 'Ocultar histórico' : 'Ver histórico da candidatura'}
      </button>
      {history && (
        <MentorHistory
          key={`${data.profile.revision}:${data.application.revision}`}
          path={`${ownProfile}/history`}
        />
      )}
    </>
  );
}
