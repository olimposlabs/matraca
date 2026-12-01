import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  MarketplaceBookingView,
  MarketplaceSlot,
  MarketplaceSlotsView,
} from '../server/marketplace-calendar-contract';
import type { MarketplaceOrder } from '../server/marketplace-order-contract';
import type {
  PrivateLessonAttendance,
  PrivateLessonCaseReason,
  PrivateLessonCommandResult,
  PrivateLessonStatus,
  PrivateLessonView,
} from '../server/marketplace-private-lesson-contract';
import { ApiError, apiJson } from './api';
import { useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError, mentorFormats } from './mentor-shared';
import { useCommandKey } from './proposal-conversation';
import { BookingTime, bookingDate, ServiceSlotPicker } from './service-slots';

const lessonRefreshMs = 5000;
const states: Record<PrivateLessonStatus, string> = {
  awaiting_booking: 'Aguardando a confirmação da reserva',
  scheduled: 'Aula agendada',
  awaiting_attendance: 'Aguardando as declarações de presença',
  needs_operation: 'Ocorrência encaminhada à operação',
  awaiting_summary: 'Aula realizada. Aguardando o resumo',
  delivered: 'Resumo entregue',
  completed: 'Resumo aceito',
  cancelled: 'Aula cancelada',
  removed: 'O conteúdo da aula está indisponível',
};
const attendanceLabels: Record<PrivateLessonAttendance, string> = {
  held: 'Confirmou a realização',
  other_absent: 'Relatou ausência da outra parte',
};
export const lessonCaseLabels: Record<PrivateLessonCaseReason, string> = {
  absence_reported: 'Ausência relatada',
  attendance_disputed: 'Presença contestada',
  late_cancellation: 'Cancelamento solicitado fora do prazo de estorno integral',
  privacy_removed: 'Atendimento interrompido por remoção de conteúdo ou conta',
};

export function PrivateLesson({ order, orderChanged }: { order: MarketplaceOrder; orderChanged: () => void }) {
  const { user } = useAuth();
  if (order.serviceType !== 'private_lesson' || !order.contractedAt || order.viewer === 'operator'
    || !user?.roles.includes(order.viewer === 'client' ? 'student' : 'mentor')) return null;

  return <LessonResource key={[order.id, order.status, order.booking?.id, order.cancellationPending, user.id].join(':')}
    orderId={order.id} orderChanged={orderChanged} />;
}

function LessonResource({ orderId, orderChanged }: { orderId: string; orderChanged: () => void }) {
  const path = '/api/marketplace/orders/' + orderId;
  const read = useJourneyRead<PrivateLessonView>(path + '/lesson');
  return (
    <section className="avulso-card booking-panel" aria-labelledby="private-lesson-title">
      <h2 id="private-lesson-title">Aula particular</h2>
      {read.data && !read.error
        ? <LessonDetails initial={read.data} path={path} reload={read.retry} orderChanged={orderChanged} />
        : <RequestState error={read.error} retry={read.retry} label="sua aula particular" />}
    </section>
  );
}

function LessonDetails({
  initial, path, reload, orderChanged,
}: { initial: PrivateLessonView; path: string; reload: () => void; orderChanged: () => void }) {
  const [lesson, setLesson] = useState(initial);
  const [venueDraft, setVenueDraft] = useState<{ bookingId: string; baseRevision: number; text: string } | null>(null);
  const [destinationVisible, setDestinationVisible] = useState(() => !document.hidden);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [claim, setClaim] = useState<PrivateLessonAttendance | ''>('');
  const [summary, setSummary] = useState('');
  const [nextStep, setNextStep] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const lastLesson = useRef(initial);
  const refreshRequest = useRef<AbortController | null>(null);
  const key = useCommandKey();
  const booking = lesson.booking;
  const currentVenueDraft = venueDraft && venueDraft.bookingId === booking?.id ? venueDraft : null;
  const venue = currentVenueDraft ? currentVenueDraft.text
    : lesson.venue?.kind === 'online' ? lesson.venue.url : lesson.venue?.address ?? '';
  const destination = destinationVisible ? lesson.venue : null;

  const updateLesson = useCallback((latest: PrivateLessonView) => {
    const previous = lastLesson.current;
    lastLesson.current = latest;
    setLesson(latest);
    if (latest.booking?.id !== previous.booking?.id || latest.status !== previous.status || latest.acceptedAt !== previous.acceptedAt
      || latest.operationalCase?.reason !== previous.operationalCase?.reason) orderChanged();
  }, [orderChanged]);
  const cancelRefresh = useCallback(() => {
    refreshRequest.current?.abort();
    refreshRequest.current = null;
  }, []);
  const refresh = useCallback(async (hideDestination = false) => {
    if (hideDestination) setDestinationVisible(false);
    if (document.hidden || busy.current || refreshRequest.current) return;
    const request = new AbortController();
    refreshRequest.current = request;
    try {
      const latest = await apiJson<PrivateLessonView>(path + '/lesson', { signal: request.signal });
      if (!request.signal.aborted && !document.hidden) {
        updateLesson(latest);
        setDestinationVisible(true);
        setRefreshError(null);
      }
    } catch (cause) {
      if (!request.signal.aborted) {
        setDestinationVisible(false);
        setRefreshError(mentorError(cause));
      }
    } finally {
      if (refreshRequest.current === request) refreshRequest.current = null;
    }
  }, [path, updateLesson]);

  useEffect(() => {
    const focus = () => { if (!document.hidden) void refresh(true); };
    const visibility = () => {
      if (document.hidden) {
        cancelRefresh();
        setDestinationVisible(false);
      } else void refresh(true);
    };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visibility);
    const poll = window.setInterval(() => void refresh(), lessonRefreshMs);
    return () => {
      cancelRefresh();
      window.clearInterval(poll);
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [cancelRefresh, refresh]);

  useEffect(() => {
    if (lesson.status !== 'scheduled' || !booking) return;
    const remaining = Date.parse(booking.endsAt) - Date.parse(lesson.serverNow);
    if (remaining <= 0 || remaining > lessonRefreshMs) return;
    const timeout = window.setTimeout(() => void refresh(true), remaining);
    return () => window.clearTimeout(timeout);
  }, [booking, lesson.serverNow, lesson.status, refresh]);

  async function command(
    action: 'venue' | 'attendance' | 'summary' | 'accept', fields: object, message: string, expectedRevision = lesson.revision,
  ) {
    if (!booking || pending || conflict || busy.current) return;
    busy.current = true;
    cancelRefresh();
    setPending(true);
    setError(null);
    setNotice('');
    const payload = { expectedRevision, expectedBookingId: booking.id, ...fields };
    try {
      const result = await apiJson<PrivateLessonCommandResult>(path + '/lesson/' + action, {
        method: action === 'venue' ? 'PUT' : 'POST',
        body: { ...payload, clientKey: key.forPayload({ action, ...payload }) },
      });
      key.acknowledged();
      updateLesson(result.lesson);
      if (action === 'venue') setVenueDraft(null);
      setDestinationVisible(!document.hidden);
      setNotice(message);
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
      void refresh();
    }
  }

  function saveVenue(event: FormEvent) {
    event.preventDefault();
    if (!lesson.format) return;
    const destination = lesson.format === 'online' ? { kind: 'online', url: venue.trim() } : {
      kind: 'in_person', address: venue.trim(),
    };
    void command('venue', { venue: destination }, 'Dados do encontro salvos.', currentVenueDraft?.baseRevision);
  }

  function reportAttendance(event: FormEvent) {
    event.preventDefault();
    if (claim) void command('attendance', { claim }, 'Declaração de presença registrada.');
  }

  function publishSummary(event: FormEvent) {
    event.preventDefault();
    void command('summary', { summary: summary.trim(), nextStep: nextStep.trim() }, 'Resumo entregue.');
  }

  if (refreshError) return <RequestState error={refreshError} retry={() => void refresh(true)} label="sua aula particular" />;

  function updateVenue(text: string) {
    if (booking) setVenueDraft({ bookingId: booking.id, baseRevision: currentVenueDraft?.baseRevision ?? lesson.revision, text });
  }

  return (
    <>
      <p role="status"><strong>{states[lesson.status]}.</strong></p>
      {booking && <p>Encontro <BookingTime slot={booking} />.</p>}
      {lesson.format && <p>Formato {mentorFormats[lesson.format]}.</p>}
      {lesson.objectives.length > 0 && (
        <div>
          <h3>Objetivos da aula</h3>
          <ul>{lesson.objectives.map((objective, index) => <li key={index}>{objective}</li>)}</ul>
        </div>
      )}
      {destination?.kind === 'online' && (
        <a className="button button-secondary" href={destination.url} target="_blank" rel="noreferrer">
          Abrir link privado do encontro
        </a>
      )}
      {destination?.kind === 'in_person' && (
        <div>
          <h3>Local privado do encontro</h3>
          <p className="mentor-preserve-text">{destination.address}</p>
        </div>
      )}
      {lesson.status === 'scheduled' && !lesson.venue && !lesson.canSetVenue && (
        <p>O mentor ainda vai informar o link ou o local do encontro.</p>
      )}
      {lesson.reminderAt && booking && (
        <p className="avulso-muted">Lembrete agendado para <time dateTime={lesson.reminderAt}>
          {bookingDate(lesson.reminderAt, booking.timeZone)}
        </time>.</p>
      )}
      {lesson.operationalCase && (
        <p className="request-notice">
          {lessonCaseLabels[lesson.operationalCase.reason]}. A operação vai conferir as declarações e a situação
          do pedido.
        </p>
      )}
      {lesson.canSetVenue && destinationVisible && (
        <form className="booking-panel-form" aria-label="Informar dados privados do encontro" onSubmit={saveVenue}>
          <fieldset disabled={pending || conflict}>
            <legend>Dados privados do encontro</legend>
            {lesson.format === 'online' ? (
              <label>
                Link HTTPS da aula
                <input type="url" required maxLength={2048} value={venue} onChange={(event) => updateVenue(event.target.value)} />
              </label>
            ) : (
              <label>
                Local da aula
                <textarea required maxLength={1000} value={venue} onChange={(event) => updateVenue(event.target.value)} />
              </label>
            )}
            <button className="button button-primary" type="submit">Salvar dados do encontro</button>
          </fieldset>
        </form>
      )}
      {lesson.status === 'scheduled' && booking && (
        <BookingResource key={booking.id} path={path + '/booking'} viewer={lesson.viewer}
          changed={() => { orderChanged(); reload(); }} />
      )}
      {(lesson.attendance.client || lesson.attendance.mentor) && (
        <dl className="service-facts">
          <div><dt>Cliente</dt><dd>{lesson.attendance.client ? attendanceLabels[lesson.attendance.client] : 'Aguardando'}</dd></div>
          <div><dt>Mentor</dt><dd>{lesson.attendance.mentor ? attendanceLabels[lesson.attendance.mentor] : 'Aguardando'}</dd></div>
        </dl>
      )}
      {lesson.canReportAttendance && (
        <form className="booking-panel-form" aria-label="Registrar presença" onSubmit={reportAttendance}>
          <fieldset disabled={pending || conflict}>
            <legend>Sua declaração sobre a aula</legend>
            <label className="booking-choice">
              <input type="radio" name="lesson-attendance" checked={claim === 'held'} onChange={() => setClaim('held')} />
              A aula aconteceu
            </label>
            <label className="booking-choice">
              <input type="radio" name="lesson-attendance" checked={claim === 'other_absent'} onChange={() => setClaim('other_absent')} />
              A outra parte faltou
            </label>
            <button className="button button-primary" type="submit" disabled={!claim}>Registrar declaração</button>
          </fieldset>
        </form>
      )}
      {lesson.canPublishSummary && (
        <form className="booking-panel-form" aria-label="Entregar resumo da aula" onSubmit={publishSummary}>
          <fieldset disabled={pending || conflict}>
            <legend>Devolutiva da aula</legend>
            <label>
              Resumo da aula
              <textarea required maxLength={3000} value={summary} onChange={(event) => setSummary(event.target.value)} />
            </label>
            <label>
              Próximo passo
              <textarea required maxLength={1000} value={nextStep} onChange={(event) => setNextStep(event.target.value)} />
            </label>
            <button className="button button-primary" type="submit">Entregar resumo</button>
          </fieldset>
        </form>
      )}
      {lesson.summary && (
        <div>
          <h3>Resumo da aula</h3>
          <p className="mentor-preserve-text">{lesson.summary.summary}</p>
          <p className="avulso-muted">Por {lesson.summary.authorLabel}, em {mentorDate(lesson.summary.deliveredAt)}.</p>
          <h4>Próximo passo</h4>
          <p className="mentor-preserve-text">{lesson.summary.nextStep}</p>
          {lesson.acceptedAt && <p>Aceito em {mentorDate(lesson.acceptedAt)}.</p>}
          {lesson.canAcceptSummary && (
            <button className="button button-primary" type="button" disabled={pending || conflict}
              onClick={() => void command('accept', {}, 'Aceite do resumo registrado.')}>
              Aceitar resumo da aula
            </button>
          )}
        </div>
      )}
      <MentorError error={error} conflict={conflict} reload={reload} />
      {notice && <p role="status">{notice}</p>}
      <button className="button button-text" type="button" disabled={pending} onClick={reload}>Atualizar aula</button>
    </>
  );
}

function BookingResource({
  path, viewer, changed,
}: { path: string; viewer: PrivateLessonView['viewer']; changed: () => void }) {
  const read = useJourneyRead<MarketplaceBookingView>(path);
  return read.data && !read.error
    ? <Reschedule initial={read.data} path={path} viewer={viewer} reload={read.retry} changed={changed} />
    : <RequestState error={read.error} retry={read.retry} label="as opções de remarcação" />;
}

function Reschedule({
  initial, path, viewer, reload, changed,
}: {
  initial: MarketplaceBookingView;
  path: string;
  viewer: PrivateLessonView['viewer'];
  reload: () => void;
  changed: () => void;
}) {
  const [view, setView] = useState(initial);
  const [proposing, setProposing] = useState(false);
  const [slot, setSlot] = useState<MarketplaceSlot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const key = useCommandKey();
  const loadSlots = useCallback((search: { from?: string; days: number }, signal: AbortSignal) => {
    const query = new URLSearchParams({ ...(search.from ? { from: search.from } : {}), days: String(search.days) });
    return apiJson<MarketplaceSlotsView>(path + '/slots?' + query.toString(), { signal });
  }, [path]);
  const proposal = view.pendingReschedule;

  async function request(action: 'propose' | 'accept' | 'decline') {
    if (busy.current || conflict || action === 'propose' && (!view.booking || !slot)
      || action !== 'propose' && !proposal) return;
    const route = action === 'propose' ? '/reschedule' : '/reschedule/' + proposal!.id + '/' + action;
    const payload = action === 'propose' ? { expectedBookingId: view.booking!.id, startsAt: slot!.startsAt } : {};
    busy.current = true;
    setPending(true);
    setError(null);
    setNotice('');
    try {
      const updated = await apiJson<MarketplaceBookingView>(path + route, {
        method: 'POST', body: { ...payload, clientKey: key.forPayload({ route, ...payload }) },
      });
      key.acknowledged();
      setView(updated);
      setProposing(false);
      setSlot(null);
      if (action === 'accept') changed();
      else setNotice(action === 'propose' ? 'Novo horário proposto. O encontro original continua confirmado.' :
        'Proposta encerrada. O encontro original continua confirmado.');
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  if (!proposal && !view.canPropose) return null;
  return (
    <section className="booking-panel-form" aria-label="Remarcação da aula">
      <h3>Remarcação</h3>
      {proposal ? (
        <>
          <p>{proposal.proposedBy === viewer ? 'Você propôs' : 'A outra parte propôs'} <BookingTime slot={proposal} />.</p>
          <p>A proposta vale até {bookingDate(proposal.expiresAt, proposal.timeZone)}. O horário original segue
            confirmado até o aceite.</p>
          <div className="avulso-actions">
            {proposal.canAccept && (
              <button className="button button-primary" type="button" disabled={pending || conflict}
                onClick={() => void request('accept')}>Aceitar novo horário</button>
            )}
            {proposal.canDecline && (
              <button className="button button-secondary" type="button" disabled={pending || conflict}
                onClick={() => void request('decline')}>
                {proposal.proposedBy === viewer ? 'Retirar proposta' : 'Recusar novo horário'}
              </button>
            )}
          </div>
        </>
      ) : proposing ? (
        <>
          <ServiceSlotPicker label="Escolha outro horário" load={loadSlots} selected={slot}
            onSelect={setSlot} disabled={pending || conflict} />
          <div className="avulso-actions">
            <button className="button button-primary" type="button" disabled={!slot || pending || conflict}
              onClick={() => void request('propose')}>Enviar proposta de horário</button>
            <button className="button button-text" type="button" disabled={pending}
              onClick={() => { setProposing(false); setSlot(null); }}>Manter horário atual</button>
          </div>
        </>
      ) : (
        <button className="button button-secondary" type="button" onClick={() => setProposing(true)}>
          Propor novo horário
        </button>
      )}
      <MentorError error={error} conflict={conflict} reload={reload} />
      {notice && <p role="status">{notice}</p>}
      <button className="button button-text" type="button" disabled={pending} onClick={reload}>
        Atualizar remarcação
      </button>
    </section>
  );
}
