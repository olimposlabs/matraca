import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ArrowRight, UserRound } from 'lucide-react';
import type { MentorProfileView, MentorProfileHistory, PublicMentor } from '../server/mentor-profiles';
import { ApiError } from './api';
import { RequestState, useJourneyRead } from './avulso-journey';
import './mentor.css';

export const mentorServices = {
  private_lesson: 'Aula particular',
  human_review: 'Avaliação humana de vídeo ou áudio',
  development_mentoring: 'Mentoria e plano de desenvolvimento',
};
export const mentorFormats = { online: 'On-line', in_person: 'Presencial' };
export const applicationLabels = {
  draft: 'Rascunho',
  pending: 'Em análise',
  approved: 'Cadastro aprovado',
  rejected: 'Correção solicitada',
  suspended: 'Participação suspensa',
};
export const reviewLabels = {
  draft: 'Rascunho',
  pending: 'Alterações em análise',
  approved: 'Versão aprovada',
  rejected: 'Revisão devolvida para correção',
};
export const decisionLabels: Record<string, string> = {
  save: 'Rascunho salvo',
  saved: 'Rascunho salvo',
  submit: 'Enviado para análise',
  withdraw: 'Retirado da análise',
  approve: 'Aprovado',
  reject: 'Devolvido para correção',
  suspend: 'Suspenso',
  reopen: 'Reaberto para nova candidatura',
};
export const mentorError = (cause: unknown) =>
  cause instanceof ApiError ? cause.message : 'Não foi possível concluir agora. Tente novamente.';
export const mentorDate = (value: string | Date) =>
  new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'America/Sao_Paulo',
  }).format(new Date(value));
export function MentorHeading({ title, children }: { title: string; children: ReactNode }) {
  return (
    <header className="avulso-heading">
      <div>
        <span className="eyebrow">EXPERIÊNCIA PARA COMPARTILHAR</span>
        <h1>{title}</h1>
        <p>{children}</p>
      </div>
    </header>
  );
}
export function MentorError({
  error,
  conflict,
  reload,
}: {
  error: string | null;
  conflict?: boolean;
  reload?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) ref.current?.focus();
  }, [error]);
  return error ? (
    <div className="avulso-save-error" role="alert" tabIndex={-1} ref={ref}>
      <p>{error}</p>
      {conflict && reload && (
        <>
          <p>Seus campos continuam nesta tela. Confira a versão atual antes de continuar.</p>
          <button className="button button-secondary" type="button" onClick={reload}>
            Recarregar e descartar esta edição
          </button>
        </>
      )}
    </div>
  ) : null;
}
export function MentorStatus({
  data,
  showPublicLink = true,
}: {
  data: MentorProfileView;
  showPublicLink?: boolean;
}) {
  const suspended = data.application.status === 'suspended';
  return (
    <section className="mentor-status-card" aria-label="Estado do perfil">
      <strong>{applicationLabels[data.application.status]}</strong>
      <span>{reviewLabels[data.profile.reviewStatus]}</span>
      {data.profile.lastDecision?.reason && (
        <p className="mentor-preserve-text">
          <b>Motivo informado pela operação:</b> {data.profile.lastDecision.reason}
        </p>
      )}
      {suspended ? (
        <p>
          Seu perfil está oculto. A operação precisa reabrir a candidatura antes de uma nova submissão. Sua
          área de cliente continua independente.
        </p>
      ) : data.profile.reviewStatus === 'pending' ? (
        <p>
          Esta versão está em análise e não pode ser editada. Você pode retirar a submissão para fazer
          alterações.
        </p>
      ) : data.published ? (
        <p>A versão aprovada continua pública enquanto você prepara ou corrige uma nova revisão.</p>
      ) : (
        <p>Seu perfil só aparece para visitantes depois da aprovação.</p>
      )}
      {data.published && showPublicLink && (
        <Link to={`/mentors/${data.published.mentorId}`}>
          Ver perfil publicado
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
      )}
    </section>
  );
}
export function PublicMentorContent({
  mentor,
  compact = false,
}: {
  mentor: PublicMentor;
  compact?: boolean;
}) {
  return (
    <article className={`mentor-public-card${compact ? ' compact' : ''}`}>
      <div className="mentor-public-identity">
        {mentor.avatarUrl ? (
          <img src={mentor.avatarUrl} alt={`Foto de ${mentor.displayName}`} className="mentor-avatar" />
        ) : (
          <span className="mentor-avatar mentor-avatar-empty">
            <UserRound size={32} aria-hidden="true" />
          </span>
        )}
        <div>
          {compact ? <h2>{mentor.displayName}</h2> : <h1>{mentor.displayName}</h1>}
          <p>Cadastro aprovado · experiência declarada</p>
        </div>
      </div>
      <p className="mentor-preserve-text">{mentor.bio}</p>
      <div className="mentor-tags">
        {mentor.specialties.map((item) => (
          <span key={item}>{item}</span>
        ))}
      </div>
      <p>
        <b>Idiomas:</b> {mentor.languages.join(', ')}
      </p>
      <p>
        <b>Formatos declarados:</b> {mentor.formats.map((item) => mentorFormats[item]).join(', ')}
      </p>
      {!compact && (
        <>
          {mentor.declaredExperience && (
            <section>
              <h2>Experiência declarada</h2>
              <p className="mentor-preserve-text">{mentor.declaredExperience}</p>
            </section>
          )}
          <section>
            <h2>Áreas em que pretende atuar</h2>
            <ul>
              {mentor.serviceCapabilities.map((service) => (
                <li key={service}>{mentorServices[service]}</li>
              ))}
            </ul>
          </section>
          <p className="mentor-public-notice">
            A aprovação é uma revisão do perfil, não uma certificação profissional. A contratação de serviços
            ainda não está aberta.
          </p>
        </>
      )}
      {compact && (
        <Link className="button button-secondary" to={`/mentors/${mentor.mentorId}`}>
          Conhecer perfil
          <ArrowRight size={16} aria-hidden="true" />
        </Link>
      )}
    </article>
  );
}
export function MentorHistory({ path }: { path: string }) {
  const request = useJourneyRead<MentorProfileHistory>(path);
  return (
    <section className="mentor-history">
      <h2>Histórico da candidatura</h2>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="o histórico" />
      ) : request.data.events.length === 0 ? (
        <p>Ainda não há alterações registradas.</p>
      ) : (
        <ol>
          {request.data.events.map((event) => (
            <li key={event.id}>
              <strong>
                {decisionLabels[event.action] ?? 'Perfil atualizado'} · revisão {event.profileRevision}
              </strong>
              <span>{mentorDate(event.createdAt)}</span>
              {event.reason && <p className="mentor-preserve-text">{event.reason}</p>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
