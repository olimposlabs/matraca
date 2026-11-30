import { Link, useLocation } from 'react-router';
import type { PublicRequestSummary } from '../server/marketplace-request-schema';
import type { MarketplaceSelection } from '../server/marketplace-selection-state';
import { mentorDate, mentorFormats, mentorServices } from './mentor-shared';
import { offerDate, offerMoney } from './offer-content';
import './marketplace-requests.css';

export const requestStates = {
  draft: 'Rascunho',
  open: 'Publicado no mural',
  paused: 'Pausado',
  selection_reserved: 'Seleção temporária',
  expired: 'Expirado',
  cancelled: 'Encerrado',
  contracted: 'Contratado',
};
export const requestSituations = {
  presentation: 'Apresentação',
  interview: 'Entrevista',
  meeting: 'Reunião',
  pitch: 'Pitch ou proposta',
  other: 'Outra situação',
};
export const weekdays = [
  'Domingo',
  'Segunda-feira',
  'Terça-feira',
  'Quarta-feira',
  'Quinta-feira',
  'Sexta-feira',
  'Sábado',
];
export const periods = { morning: 'Manhã', afternoon: 'Tarde', evening: 'Noite' };
export function RequestSummary({
  summary,
  heading = 'h2',
}: {
  summary: PublicRequestSummary;
  heading?: 'h1' | 'h2' | 'h3';
}) {
  const Heading = heading;
  return (
    <article className="avulso-card request-card">
      <span className="eyebrow">{mentorServices[summary.serviceType]}</span>
      <Heading>{summary.title}</Heading>
      <p className="request-summary">{summary.objective}</p>
      <dl className="request-facts">
        <div>
          <dt>Situação</dt>
          <dd>{requestSituations[summary.situation]}</dd>
        </div>
        <div>
          <dt>Idioma e formato</dt>
          <dd>
            {summary.language} · {mentorFormats[summary.format]}
          </dd>
        </div>
        <div>
          <dt>Data desejada</dt>
          <dd>{summary.desiredBy ? offerDate(summary.desiredBy) : 'A combinar'}</dd>
        </div>
        <div>
          <dt>Orçamento de referência</dt>
          <dd>
            {summary.budgetMaxCents === null ? 'Não informado' : `Até ${offerMoney(summary.budgetMaxCents)}`}
          </dd>
        </div>
      </dl>
      {summary.desiredOutcome && (
        <>
          <h3>Resultado desejado</h3>
          <p className="request-summary">{summary.desiredOutcome}</p>
        </>
      )}
      <h3>Disponibilidade declarada</h3>
      {summary.availability.length ? (
        <ul>
          {summary.availability.map((item) => (
            <li key={`${item.weekday}:${item.period}`}>
              {weekdays[item.weekday]} · {periods[item.period]}
            </li>
          ))}
        </ul>
      ) : (
        <p>A combinar.</p>
      )}
      <p>Fuso: {summary.timezone}. Datas e períodos não representam uma reserva de agenda.</p>
    </article>
  );
}
export function SelectionNotice({
  selection,
  release,
  pending = false,
}: {
  selection: MarketplaceSelection | null;
  release?: () => void;
  pending?: boolean;
}) {
  const location = useLocation();
  if (!selection) return null;
  return (
    <section className="request-notice" aria-label="Estado da seleção">
      <h2>
        {selection.status === 'converted'
          ? 'Seleção convertida em contratação'
          : selection.status === 'reserved'
            ? 'Seleção temporária registrada'
            : selection.status === 'released'
              ? 'Seleção liberada'
              : 'Seleção expirada'}
      </h2>
      <p>
        {selection.status === 'converted'
          ? 'Consulte o pedido de serviço para acompanhar a situação e os valores da simulação.'
          : selection.status === 'reserved'
            ? `Válida até ${mentorDate(selection.expiresAt)} (horário de São Paulo).`
            : 'Esta seleção não pode mais ser usada para confirmar um serviço.'}
      </p>
      <p>
        A escolha temporária não confirma pagamento, vaga ou acesso a gravações. O pedido de serviço mantém
        sua própria situação.
      </p>
      {selection.status === 'converted' && selection.orderId && (
        <Link
          className="button button-primary"
          to={`${location.pathname.startsWith('/mentor') ? '/mentor/services' : '/app/services'}/${selection.orderId}`}
        >
          Consultar pedido de serviço
        </Link>
      )}
      {selection.status === 'reserved' && release && (
        <button className="button button-secondary" disabled={pending} onClick={release}>
          Liberar seleção
        </button>
      )}
    </section>
  );
}
export function RequestClosedNotice() {
  return (
    <p className="request-notice">
      Este espaço permite conhecer propostas e esclarecer condições. Selecionar uma proposta não confirma
      pagamento nem compartilha materiais. Confira a disponibilidade do serviço antes de continuar.
    </p>
  );
}
export function ProposalBackLink({ requestId, mentor }: { requestId: string; mentor: boolean }) {
  return (
    <Link
      className="button button-text"
      to={mentor ? '/mentor/proposals' : `/app/requests/${requestId}/proposals`}
    >
      {mentor ? 'Minhas propostas' : 'Comparar propostas deste pedido'}
    </Link>
  );
}
