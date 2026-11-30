import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router';
import type { MarketplaceOrder } from '../server/marketplace-order-contract';
import type {
  MarketplaceProgramCaseReason,
  MarketplaceProgramCommandResult,
  MarketplaceProgramStatus,
  MarketplaceProgramView,
} from '../server/marketplace-program-contract';
import { ApiError, apiJson } from './api';
import { useAuth } from './auth';
import { RequestState } from './avulso-journey';
import { DevelopmentPlan } from './development-plan';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { ProgramCheckIns } from './program-check-ins';
import { ProgramMeetings } from './program-meetings';
import { useProgramResource, type ProgramCommand } from './program-resource';
import { useCommandKey } from './proposal-conversation';
import { bookingDate } from './service-slots';
import './marketplace-program.css';

const programStatuses: Record<MarketplaceProgramStatus, string> = {
  scheduled: 'Mentoria confirmada. Aguardando o primeiro encontro',
  active: 'Atividades da mentoria em andamento',
  closing: 'Atividades encerradas. Etapa de revisão final',
  awaiting_acceptance: 'Revisão final entregue',
  completed: 'Revisão final aceita',
  expired: 'Prazo da mentoria encerrado',
  needs_operation: 'Ocorrência encaminhada à operação',
  cancelled: 'Mentoria cancelada',
  removed: 'O conteúdo da mentoria está indisponível',
};

export const programCaseLabels: Record<MarketplaceProgramCaseReason, string> = {
  absence_reported: 'Ausência relatada em um encontro',
  attendance_disputed: 'Presença contestada',
  material_unavailable: 'Material compartilhado indisponível',
  cancellation_requested: 'Cancelamento solicitado para análise',
  privacy_removed: 'Atendimento interrompido por remoção de conteúdo ou conta',
};

export function DevelopmentProgram({ order, orderChanged }: { order: MarketplaceOrder; orderChanged: () => void }) {
  const { user } = useAuth();
  if (order.serviceType !== 'development_mentoring' || !order.contractedAt || order.viewer === 'operator'
    || !user?.roles.includes(order.viewer === 'client' ? 'student' : 'mentor')) return null;

  return <ProgramResource key={order.id + ':' + user.id} order={order} orderChanged={orderChanged} />;
}

function ProgramResource({ order, orderChanged }: { order: MarketplaceOrder; orderChanged: () => void }) {
  const orderPath = '/api/marketplace/orders/' + order.id;
  const path = orderPath + '/program';
  const read = useProgramResource<MarketplaceProgramView>(path);
  const { data: program, refresh } = read;
  const key = useCommandKey();
  const [busy, setBusy] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [editReset, setEditReset] = useState(0);
  const previousRevision = useRef<string | null>(null);

  useEffect(() => {
    if (!program) return;
    const next = JSON.stringify([program.revision, program.status, program.operationalCase?.reason]);
    const previous = previousRevision.current;
    previousRevision.current = next;
    if (previous && previous !== next) orderChanged();
  }, [program, orderChanged]);

  useEffect(() => {
    void refresh(true);
  }, [order.status, order.booking?.id, order.cancellationPending, refresh]);

  const meetingChanged = useCallback(() => {
    void refresh();
    orderChanged();
  }, [orderChanged, refresh]);

  const command: ProgramCommand = async (action, expectedRevision, fields, message) => {
    if (conflict || !read.fresh || !read.beginWrite()) return false;
    setBusy(true);
    setCommandError(null);
    setNotice('');
    const payload = { expectedRevision, ...fields };
    try {
      const result = await apiJson<MarketplaceProgramCommandResult>(path + action, {
        method: 'POST', body: { ...payload, clientKey: key.forPayload({ action, ...payload }) },
      });
      key.acknowledged();
      read.adopt(result.program);
      setNotice(message);
      return true;
    } catch (cause) {
      setCommandError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
      return false;
    } finally {
      read.endWrite();
      setBusy(false);
    }
  };

  async function discardDraft() {
    if (!await refresh(true)) return;
    setCommandError(null);
    setConflict(false);
    setEditReset(value => value + 1);
  }

  return (
    <section className="avulso-card booking-panel development-program" aria-labelledby="development-program-title">
      <div className="program-heading">
        <h2 id="development-program-title">Programa de desenvolvimento</h2>
        <button className="button button-text" type="button" disabled={busy} onClick={() => void refresh(true)}>
          Atualizar mentoria
        </button>
      </div>
      {!program ? (
        <RequestState error={read.error} retry={() => void refresh(true)} label="esta mentoria" />
      ) : (
        <>
          {read.error && <p className="request-notice" role="status">
            {read.error} Atualize a mentoria para continuar. A edição atual está preservada.
          </p>}
          <p role="status"><strong>{programStatuses[program.status]}.</strong></p>
          {program.operationalCase && <p className="request-notice">
            {programCaseLabels[program.operationalCase.reason]}. A operação vai conferir a situação do pedido.
          </p>}
          {program.terms && (
            <>
              <ProgramTerms program={program} />
              <nav className="avulso-actions" aria-label="Seções da mentoria">
                <a className="button button-text" href="#development-plan-title">Plano</a>
                <a className="button button-text" href="#program-meetings-title">Encontros</a>
                <a className="button button-text" href="#program-check-ins-title">Check-ins</a>
                <a className="button button-text" href="#program-final-title">Revisão final</a>
              </nav>
              <DevelopmentPlan path={path} program={program} command={command} editReset={editReset}
                disabled={busy || conflict || !read.fresh} />
              <ProgramMeetings path={path + '/meetings'} program={program} changed={meetingChanged} />
              <ProgramCheckIns path={orderPath} program={program} command={command} editReset={editReset}
                fresh={read.fresh} disabled={busy || conflict || !read.fresh} />
              <FinalReview key={editReset} program={program} command={command} disabled={busy || conflict || !read.fresh} />
            </>
          )}
          <MentorError error={commandError} conflict={conflict} reload={() => void discardDraft()} />
          {notice && <p className="request-notice" role="status">{notice}</p>}
        </>
      )}
    </section>
  );
}

function ProgramTerms({ program }: { program: MarketplaceProgramView }) {
  const { terms, startsAt, activityEndsAt, closesAt, timeZone } = program;
  if (!terms) return null;
  const activityDates = timeZone && startsAt && activityEndsAt && closesAt;
  return (
    <dl className="service-facts">
      <div>
        <dt>Período de atividades</dt>
        <dd>{activityDates
          ? <><time dateTime={startsAt}>{bookingDate(startsAt, timeZone)}</time> até{' '}
            <time dateTime={activityEndsAt}>{bookingDate(activityEndsAt, timeZone)}</time> · {timeZone}</>
          : terms.durationWeeks + (terms.durationWeeks === 1 ? ' semana' : ' semanas')}</dd>
      </div>
      <div>
        <dt>Prazo de respostas e revisão final</dt>
        <dd>{activityDates ? <time dateTime={closesAt}>{bookingDate(closesAt, timeZone)}</time> : 'A definir'}.
          A revisão entregue pode ser aceita enquanto o pedido estiver disponível.</dd>
      </div>
      <div>
        <dt>Encontros realizados</dt>
        <dd>{program.meetingsHeld} de {terms.meetingCount} · {terms.meetingMinutes} min por encontro</dd>
      </div>
      <div>
        <dt>Acompanhamento contratado</dt>
        <dd>{terms.checkInsPerWeek} {terms.checkInsPerWeek === 1 ? 'check-in' : 'check-ins'} por semana.
          Resposta em até {terms.responseBusinessDays} {terms.responseBusinessDays === 1 ? 'dia útil' : 'dias úteis'}.</dd>
      </div>
    </dl>
  );
}

function FinalReview({ program, command, disabled }: {
  program: MarketplaceProgramView; command: ProgramCommand; disabled: boolean;
}) {
  const [draft, setDraft] = useState<{ revision: number; summary: string; nextStep: string } | null>(null);
  const final = program.final;
  const requiredItems = program.plan?.items.filter(item => item.required) ?? [];
  const done = requiredItems.filter(item => program.progress.some(entry => entry.itemId === item.id && entry.status === 'completed')).length;
  const awaitingReplies = program.checkIns.filter(checkIn => !checkIn.reply).length;
  const showsRequirements = ['scheduled', 'active', 'closing'].includes(program.status);

  function change(fields: Partial<{ summary: string; nextStep: string }>) {
    setDraft(current => ({ ...(current ?? { revision: program.revision, summary: '', nextStep: '' }), ...fields }));
  }
  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    if (await command('/final', draft.revision, { summary: draft.summary.trim(), nextStep: draft.nextStep.trim() },
      'Revisão final entregue ao cliente.')) setDraft(null);
  }

  return (
    <section className="program-section" aria-labelledby="program-final-title">
      <h3 id="program-final-title">Revisão final</h3>
      {final ? (
        <article className="program-entry">
          <p>Por {final.authorLabel} em {mentorDate(final.deliveredAt)} · Plano versão {final.planVersion}.</p>
          <p className="mentor-preserve-text">{final.summary}</p>
          <h4>Próximo passo</h4>
          <p className="mentor-preserve-text">{final.nextStep}</p>
          {program.acceptedAt && <p>Aceita em {mentorDate(program.acceptedAt)}.</p>}
          {program.canAcceptFinal && <div className="avulso-actions">
            <button className="button button-primary" type="button" disabled={disabled}
              onClick={() => void command('/accept', program.revision, { expectedFinalVersion: final.version }, 'Aceite registrado.')}>
              Aceitar revisão final
            </button>
          </div>}
          {program.status === 'completed' && program.viewer === 'client' && <div className="avulso-actions">
            <Link className="button button-secondary" to="/offers?service=development_mentoring">Consultar novas ofertas de mentoria</Link>
          </div>}
        </article>
      ) : showsRequirements ? (
        <>
          <p>O mentor poderá entregar a revisão após o fim das atividades, com os itens obrigatórios concluídos, os encontros confirmados pelas duas partes e os check-ins respondidos.</p>
          <ul>
            <li>{requiredItems.length ? done + ' de ' + requiredItems.length + ' itens obrigatórios concluídos.' : 'Aguardando a publicação do plano.'}</li>
            <li>{program.meetingsHeld} de {program.terms?.meetingCount ?? 0} encontros com presença confirmada.</li>
            <li>{awaitingReplies ? awaitingReplies + (awaitingReplies === 1 ? ' check-in sem resposta.' : ' check-ins sem resposta.')
              : 'As respostas dos check-ins estão em dia.'}</li>
          </ul>
        </>
      ) : <p>{program.status === 'needs_operation'
        ? 'A revisão final aguarda a análise da operação.'
        : 'A mentoria foi encerrada antes da entrega da revisão final.'}</p>}
      {program.canPublishFinal && (
        <form className="program-form" aria-label="Entregar revisão final" onSubmit={publish}>
          <fieldset disabled={disabled}>
            <label>Resumo da mentoria
              <textarea required rows={4} maxLength={3000} value={draft?.summary ?? ''} onChange={event => change({ summary: event.target.value })} />
            </label>
            <label>Próximo passo
              <textarea required rows={2} maxLength={1000} value={draft?.nextStep ?? ''} onChange={event => change({ nextStep: event.target.value })} />
            </label>
            <button className="button button-primary" type="submit">Entregar revisão final</button>
          </fieldset>
        </form>
      )}
    </section>
  );
}
