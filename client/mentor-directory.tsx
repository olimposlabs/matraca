import type { ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { PublicMentor } from '../server/mentor-profiles';
import { useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { PublicMentorReputation } from './marketplace-reputation';
import { MentorHeading, PublicMentorContent } from './mentor-shared';

function PublicRealm({ children }: { children: ReactNode }) {
  const { status, org } = useAuth();
  return status !== 'ready' ? (
    <p className="container" role="status">
      Preparando este espaço…
    </p>
  ) : org?.kind === 'matraca' ? (
    children
  ) : (
    <section className="avulso-page container">
      <h1>Perfil não disponível neste espaço.</h1>
      <Link to="/">Voltar ao início</Link>
    </section>
  );
}
export function MentorDirectoryPage() {
  return (
    <PublicRealm>
      <MentorDirectory />
    </PublicRealm>
  );
}
function MentorDirectory() {
  const [params, setParams] = useSearchParams();
  const n = Number(params.get('page') ?? 1),
    page = Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 1;
  const request = useJourneyRead<{
    mentors: PublicMentor[];
    page: number;
    pageSize: number;
    hasMore: boolean;
  }>(`/api/marketplace/mentors?page=${page}&pageSize=20`);
  return (
    <section className="avulso-page container">
      <MentorHeading title="Conheça os mentores">
        Veja a experiência de cada mentor e explore os serviços disponíveis no piloto.
      </MentorHeading>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="os perfis" />
      ) : (
        <>
          {request.data.mentors.length ? (
            <div className="mentor-directory-grid">
              {request.data.mentors.map((mentor) => (
                <PublicMentorContent key={mentor.mentorId} mentor={mentor} compact />
              ))}
            </div>
          ) : (
            <div className="avulso-card">
              <h2>Ainda não há perfis publicados nesta página.</h2>
              <p>Você pode continuar praticando no Matraca ou preparar sua candidatura como mentor.</p>
              <div className="avulso-actions">
                <Link to="/app">Abrir meu espaço</Link>
                <Link to="/register/mentor">Quero ser mentor</Link>
              </div>
            </div>
          )}
          <nav className="practice-pagination" aria-label="Páginas de mentores">
            <button
              className="button button-text"
              disabled={page === 1}
              onClick={() => setParams({ page: String(page - 1) })}
            >
              Página anterior
            </button>
            <span>Página {page}</span>
            <button
              className="button button-text"
              disabled={!request.data.hasMore}
              onClick={() => setParams({ page: String(page + 1) })}
            >
              Próxima página
            </button>
          </nav>
        </>
      )}
    </section>
  );
}
export function PublicMentorPage() {
  return (
    <PublicRealm>
      <MentorDetail />
    </PublicRealm>
  );
}
function MentorDetail() {
  const { id } = useParams();
  const request = useJourneyRead<{ mentor: PublicMentor }>(
    `/api/marketplace/mentors/${encodeURIComponent(id ?? '')}`,
  );
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/mentors">
        Todos os mentores
      </Link>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="este perfil" />
      ) : (
        <>
          <PublicMentorContent mentor={request.data.mentor} />
          <Link className="button button-primary" to={`/offers?mentorId=${request.data.mentor.mentorId}`}>
            Ver serviços deste mentor
          </Link>
          <PublicMentorReputation key={request.data.mentor.mentorId} mentorId={request.data.mentor.mentorId} />
        </>
      )}
    </section>
  );
}
