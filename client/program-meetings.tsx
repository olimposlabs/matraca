import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { MarketplaceSlot, MarketplaceSlotsView } from '../server/marketplace-calendar-contract';
import type { PrivateLessonAttendance, PrivateLessonVenue } from '../server/marketplace-private-lesson-contract';
import type { MarketplaceProgramView } from '../server/marketplace-program-contract';
import type { MarketplaceProgramMeetingStatus, MarketplaceProgramMeetingView } from '../server/marketplace-program-meetings-contract';
import { ApiError, apiJson } from './api';
import { RequestState } from './avulso-journey';
import { MentorError, mentorError, mentorFormats } from './mentor-shared';
import { useProgramResource } from './program-resource';
import { useCommandKey } from './proposal-conversation';
import { BookingTime, bookingDate, ServiceSlotPicker } from './service-slots';

const meetingStates: Record<MarketplaceProgramMeetingStatus, string> = {
  unscheduled: 'Horário a definir',
  scheduled: 'Encontro agendado',
  awaiting_attendance: 'Aguardando as declarações de presença',
  completed: 'Encontro realizado',
  needs_operation: 'Ocorrência encaminhada à operação',
  closed: 'Encontro encerrado',
  cancelled: 'Encontro cancelado',
};
const attendanceStates: Record<PrivateLessonAttendance, string> = {
  held: 'Confirmou a realização',
  other_absent: 'Relatou ausência da outra parte',
};

export function ProgramMeetings({ path, program, changed }: {
  path: string; program: MarketplaceProgramView; changed: () => void;
}) {
  const [meeting, setMeeting] = useState(1);
  const count = program.terms?.meetingCount ?? 0;
  if (!count) return null;
  return (
    <section className="program-section" aria-labelledby="program-meetings-title">
      <h3 id="program-meetings-title">Encontros da mentoria</h3>
      <div className="program-field">
        <label htmlFor="program-meeting-number">Escolha um encontro</label>
        <select id="program-meeting-number" value={meeting} onChange={event => setMeeting(Number(event.target.value))}>
          {Array.from({ length: count }, (_, index) => index + 1).map(number => (
            <option value={number} key={number}>Encontro {number}</option>
          ))}
        </select>
      </div>
      <ProgramMeeting key={meeting} path={path + '/' + meeting} viewer={program.viewer}
        resetContext={program.status + ':' + (program.operationalCase?.reason ?? '')} changed={changed} />
    </section>
  );
}

function ProgramMeeting({ path, viewer, changed, resetContext }: {
  path: string; viewer: MarketplaceProgramView['viewer']; changed: () => void; resetContext: string;
}) {
  const read = useProgramResource<MarketplaceProgramMeetingView>(path + '/booking');
  const { data: meeting, refresh } = read;
  const key = useCommandKey();
  const lastMeeting = useRef<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [scheduling, setScheduling] = useState<{ revision: number; bookingId: string | null } | null>(null);
  const [slot, setSlot] = useState<MarketplaceSlot | null>(null);
  const [destination, setDestination] = useState<{ bookingId: string; revision: number; text: string } | null>(null);
  const [claim, setClaim] = useState<{ bookingId: string; revision: number; value: PrivateLessonAttendance } | null>(null);
  const loadSlots = useCallback((search: { from?: string; days: number }, signal: AbortSignal) => {
    const query = new URLSearchParams({
      ...(search.from ? { from: search.from } : {}), days: String(search.days),
    });
    return apiJson<MarketplaceSlotsView>(path + '/slots?' + query, { signal });
  }, [path]);

  useEffect(() => { void refresh(true); }, [refresh, resetContext]);
  useEffect(() => {
    if (!meeting) return;
    const current = JSON.stringify([meeting.booking?.id, meeting.attendance.client, meeting.attendance.mentor]);
    const previous = lastMeeting.current;
    lastMeeting.current = current;
    if (previous && previous !== current) changed();
  }, [meeting, changed]);
  useEffect(() => {
    if (meeting?.status !== 'scheduled' || !meeting.booking) return;
    const remaining = Date.parse(meeting.booking.endsAt) - Date.parse(meeting.serverNow);
    if (remaining <= 0 || remaining > 5000) return;
    const timer = window.setTimeout(() => void refresh(true), remaining);
    return () => window.clearTimeout(timer);
  }, [meeting, refresh]);

  async function command(action: string, fields: object, message: string, method: 'POST' | 'PUT' = 'POST') {
    if (conflict || !read.fresh || !read.beginWrite()) return false;
    setPending(true);
    setError(null);
    setNotice('');
    try {
      const result = await apiJson<MarketplaceProgramMeetingView>(path + action, {
        method, body: { ...fields, clientKey: key.forPayload({ action, ...fields }) },
      });
      key.acknowledged();
      read.adopt(result);
      setNotice(message);
      return true;
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
      return false;
    } finally {
      read.endWrite();
      setPending(false);
    }
  }

  function closePicker() {
    setScheduling(null);
    setSlot(null);
  }
  async function discardDraft() {
    if (!await refresh(true)) return;
    closePicker();
    setDestination(null);
    setClaim(null);
    setConflict(false);
    setError(null);
  }
  async function saveSlot() {
    if (!scheduling || !slot) return;
    const reschedule = scheduling.bookingId !== null;
    if (await command(reschedule ? '/reschedule' : '/booking', {
      expectedRevision: scheduling.revision, startsAt: slot.startsAt,
      ...(reschedule ? { expectedBookingId: scheduling.bookingId } : {}),
    }, reschedule ? 'Novo horário proposto. O encontro atual segue confirmado.' : 'Encontro confirmado.')) closePicker();
  }
  async function saveVenue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!meeting || !destination) return;
    const text = destination.text.trim();
    const venue: PrivateLessonVenue = meeting.format === 'online' ? { kind: 'online', url: text } : { kind: 'in_person', address: text };
    if (await command('/venue', {
      expectedRevision: destination.revision, expectedBookingId: destination.bookingId, venue,
    }, 'Dados do encontro salvos.', 'PUT')) setDestination(null);
  }
  async function saveAttendance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!claim) return;
    if (await command('/attendance', {
      expectedRevision: claim.revision, expectedBookingId: claim.bookingId, claim: claim.value,
    }, 'Declaração de presença registrada.')) setClaim(null);
  }

  if (!meeting) return <RequestState error={read.error} retry={() => void refresh(true)} label="este encontro" />;

  const { booking, pendingReschedule } = meeting;
  const visibleVenue = read.fresh ? meeting.venue : null;
  const venueValue = destination && destination.bookingId === booking?.id ? destination.text
    : visibleVenue?.kind === 'online' ? visibleVenue.url : visibleVenue?.address ?? '';
  const blocked = pending || conflict || !read.fresh;
  const selectingSlot = scheduling && !pendingReschedule && (meeting.canSchedule || meeting.canPropose);
  function selectVenue(text: string) {
    if (!booking) return;
    setDestination(current => ({
      bookingId: booking.id, revision: current?.bookingId === booking.id ? current.revision : meeting?.revision ?? 0, text,
    }));
  }

  return (
    <article className="program-entry program-meeting">
      <div className="program-heading">
        <h4>Encontro {meeting.meetingNumber}</h4>
        <button className="button button-text" type="button" disabled={pending} onClick={() => void refresh(true)}>Atualizar encontro</button>
      </div>
      {read.error && <p className="request-notice" role="status">
        {read.error} Atualize o encontro para continuar. A edição atual está preservada.
      </p>}
      <p role="status"><strong>{meetingStates[meeting.status]}.</strong> {mentorFormats[meeting.format]}.</p>
      {booking && <p><BookingTime slot={booking} />.</p>}
      {visibleVenue?.kind === 'online' && (
        <p><a className="button button-secondary" href={visibleVenue.url} target="_blank" rel="noreferrer">Abrir link privado do encontro</a></p>
      )}
      {visibleVenue?.kind === 'in_person' && (
        <p className="mentor-preserve-text">Local privado · {visibleVenue.address}</p>
      )}
      {meeting.status === 'scheduled' && !meeting.venue && viewer === 'client' && (
        <p>O mentor vai informar o link ou o local do encontro.</p>
      )}
      {meeting.canSetVenue && read.fresh && (
        <form className="program-form" aria-label="Dados privados do encontro" onSubmit={saveVenue}>
          <fieldset disabled={blocked}>
            {meeting.format === 'online' ? (
              <label>Link HTTPS do encontro
                <input type="url" value={venueValue} required maxLength={2048} onChange={event => selectVenue(event.target.value)} />
              </label>
            ) : (
              <label>Local do encontro
                <textarea rows={2} required maxLength={1000} value={venueValue} onChange={event => selectVenue(event.target.value)} />
              </label>
            )}
            <button className="button button-secondary" type="submit" disabled={!destination || destination.bookingId !== booking?.id}>
              Salvar dados do encontro
            </button>
          </fieldset>
        </form>
      )}
      {pendingReschedule ? (
        <div className="program-entry">
          <p>{pendingReschedule.proposedBy === viewer ? 'Você propôs' : 'A outra parte propôs'}{' '}
            <BookingTime slot={pendingReschedule} />.</p>
          <p>A proposta vale até {bookingDate(pendingReschedule.expiresAt, pendingReschedule.timeZone)}.
            O horário atual continua confirmado até o aceite.</p>
          <div className="avulso-actions">
            {pendingReschedule.canAccept && <button className="button button-primary" type="button" disabled={blocked}
              onClick={() => void command('/reschedule/' + pendingReschedule.id + '/accept', {}, 'Novo horário confirmado.')}>
              Aceitar novo horário
            </button>}
            {pendingReschedule.canDecline && <button className="button button-secondary" type="button" disabled={blocked}
              onClick={() => void command('/reschedule/' + pendingReschedule.id + '/decline', {}, 'Horário atual mantido.')}>
              {pendingReschedule.proposedBy === viewer ? 'Retirar proposta de horário' : 'Recusar novo horário'}
            </button>}
          </div>
        </div>
      ) : selectingSlot ? (
        <>
          <ServiceSlotPicker label={scheduling.bookingId ? 'Escolha outro horário' : 'Escolha o horário do encontro'}
            load={loadSlots} selected={slot} onSelect={setSlot} disabled={blocked} />
          <div className="avulso-actions">
            <button className="button button-primary" type="button" disabled={blocked || !slot} onClick={() => void saveSlot()}>
              {scheduling.bookingId ? 'Enviar proposta de horário' : 'Confirmar horário do encontro'}
            </button>
            <button className="button button-text" type="button" disabled={pending} onClick={closePicker}>Fechar horários</button>
          </div>
        </>
      ) : (meeting.canSchedule || meeting.canPropose) && (
        <div className="avulso-actions">
          <button className="button button-secondary" type="button" disabled={blocked}
            onClick={() => setScheduling({ revision: meeting.revision, bookingId: booking?.id ?? null })}>
            {meeting.canSchedule ? 'Agendar encontro' : 'Propor novo horário'}
          </button>
        </div>
      )}
      {(meeting.attendance.client || meeting.attendance.mentor) && (
        <dl className="service-facts">
          <div><dt>Cliente</dt><dd>{meeting.attendance.client ? attendanceStates[meeting.attendance.client] : 'Aguardando'}</dd></div>
          <div><dt>Mentor</dt><dd>{meeting.attendance.mentor ? attendanceStates[meeting.attendance.mentor] : 'Aguardando'}</dd></div>
        </dl>
      )}
      {booking && meeting.canReportAttendance && (
        <form className="program-form" aria-label="Declarar presença no encontro" onSubmit={saveAttendance}>
          <fieldset disabled={blocked}>
            <legend>Sua declaração sobre o encontro</legend>
            {(['held', 'other_absent'] as const).map(value => (
              <label className="booking-choice" key={value}>
                <input type="radio" name="program-meeting-attendance" checked={claim?.value === value && claim.bookingId === booking.id}
                  onChange={() => setClaim(current => ({
                    bookingId: booking.id, revision: current?.bookingId === booking.id ? current.revision : meeting.revision, value,
                  }))} />
                {value === 'held' ? 'O encontro aconteceu' : 'A outra parte faltou'}
              </label>
            ))}
            <button className="button button-primary" type="submit" disabled={!claim || claim.bookingId !== booking.id}>
              Registrar declaração
            </button>
          </fieldset>
        </form>
      )}
      <MentorError error={error} conflict={conflict} reload={() => void discardDraft()} />
      {notice && <p className="request-notice" role="status">{notice}</p>}
    </article>
  );
}
