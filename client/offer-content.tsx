import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { PublishedOfferDocument } from '../server/mentor-offer-schema';
import { useAuth } from './auth';
import { mentorFormats, mentorServices } from './mentor-shared';
import './offer.css';

export const offerMoney = (cents: number) =>
  new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(cents / 100);
/** Parse a decimal amount without a floating point multiplication or rounding. */
export function offerCents(value: string): number | null {
  if (!/^\d+(?:[,.]\d{1,2})?$/.test(value.trim())) return null;
  const [whole, fraction = ''] = value.trim().split(/[,.]/);
  const cents = Number(`${whole}${fraction.padEnd(2, '0')}`);
  return Number.isSafeInteger(cents) ? cents : null;
}
export const offerPriceInput = (cents: number | null) =>
  cents === null ? '' : `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')}`;
export const offerDate = (date: string) =>
  new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'medium',
    timeZone: 'UTC',
  }).format(new Date(`${date}T12:00:00Z`));
export const offerStatusLabels = {
  draft: 'Rascunho',
  published: 'Publicada',
  paused: 'Pausada',
  archived: 'Arquivada',
};

export function OfferRealm({ children }: { children: ReactNode }) {
  const { status, org } = useAuth();
  if (status !== 'ready')
    return (
      <p role="status" className="container">
        Preparando este espaço…
      </p>
    );
  return org?.kind === 'matraca' ? (
    children
  ) : (
    <section className="avulso-page container">
      <h1>Serviços não disponíveis neste espaço.</h1>
      <Link to="/">Voltar ao início</Link>
    </section>
  );
}
export function OfferAvailabilityNote({ closed = true }: { closed?: boolean }) {
  return (
    <div className="offer-availability-note">
      {closed && <strong>Contratação ainda indisponível.</strong>}
      <p>
        O preço em reais é do serviço humano. Créditos de avaliação por IA são separados. Disponibilidade e
        capacidade são declarações do mentor, sem reserva de vaga ou agenda.
      </p>
    </div>
  );
}
function Items({ title, items }: { title: string; items: string[] }) {
  return (
    <section className="offer-items">
      <h3>{title}</h3>
      {items.length ? (
        <ul>
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      ) : (
        <p>Não informado.</p>
      )}
    </section>
  );
}
export function OfferDocument({
  document,
  heading = 'h2',
  availabilityNote = 'closed',
}: {
  document: PublishedOfferDocument;
  heading?: 'h1' | 'h2' | 'h3';
  availabilityNote?: 'closed' | 'terms';
}) {
  const Heading = heading;
  return (
    <article className="avulso-card offer-document">
      <span className="eyebrow">{mentorServices[document.serviceType]}</span>
      <Heading>{document.title}</Heading>
      <p className="offer-price">
        {offerMoney(document.priceCents)} <small>pelo serviço descrito</small>
      </p>
      <p className="mentor-preserve-text">{document.description}</p>
      <dl className="offer-facts">
        <div>
          <dt>Idioma</dt>
          <dd>{document.language}</dd>
        </div>
        <div>
          <dt>Formato</dt>
          <dd>{mentorFormats[document.format]}</dd>
        </div>
        <div>
          <dt>Disponibilidade declarada</dt>
          <dd>
            {document.availableFrom ? `A partir de ${offerDate(document.availableFrom)}` : 'A combinar'}
          </dd>
        </div>
        <div>
          <dt>Capacidade declarada</dt>
          <dd>{document.capacity} atendimentos simultâneos</dd>
        </div>
        {document.serviceType === 'private_lesson' && (
          <>
            <div>
              <dt>Encontro</dt>
              <dd>1 aula de {document.details.durationMinutes} minutos</dd>
            </div>
            <div>
              <dt>Gravação da aula</dt>
              <dd>Não incluída</dd>
            </div>
          </>
        )}
        {document.serviceType === 'human_review' && (
          <>
            <div>
              <dt>Material</dt>
              <dd>
                1 arquivo, até {document.details.maxRecordingSeconds} segundos ·{' '}
                {document.details.supportedMedia
                  .map((value) => (value === 'audio' ? 'áudio' : 'vídeo'))
                  .join(' ou ')}
              </dd>
            </div>
            <div>
              <dt>Prazo de entrega</dt>
              <dd>
                {document.details.deliveryHours} horas corridas após pagamento confirmado e material válido
                {availabilityNote === 'closed' ? ', quando a contratação estiver aberta' : ''}
              </dd>
            </div>
            <div>
              <dt>Esclarecimento</dt>
              <dd>1 rodada: solicitação em até 48 horas e resposta em até 48 horas</dd>
            </div>
          </>
        )}
        {document.serviceType === 'development_mentoring' && (
          <>
            <div>
              <dt>Duração do programa</dt>
              <dd>{document.details.durationWeeks} semanas</dd>
            </div>
            <div>
              <dt>Encontros</dt>
              <dd>
                {document.details.meetingCount} de {document.details.meetingMinutes} minutos
              </dd>
            </div>
            <div>
              <dt>Acompanhamento</dt>
              <dd>{document.details.checkInsPerWeek} contatos por semana</dd>
            </div>
            <div>
              <dt>Prazo de resposta</dt>
              <dd>{document.details.responseBusinessDays} dias úteis</dd>
            </div>
          </>
        )}
      </dl>
      <Items title="Objetivos deste serviço" items={document.objectives} />
      <Items title="O que está incluído" items={document.included} />
      <Items title="O que você precisa fornecer" items={document.requiredInputs} />
      <Items title="O que não está incluído" items={document.excluded} />
      <Items title="Condições de demonstração" items={document.terms} />
      <p className="avulso-muted">Política: {document.policyVersion}. Condições do piloto local.</p>
      <OfferAvailabilityNote closed={availabilityNote === 'closed'} />
    </article>
  );
}
