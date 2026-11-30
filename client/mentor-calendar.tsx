import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  marketplaceCalendarDraftSchema,
  type MarketplaceCalendarDraft,
  type MarketplaceCalendarView,
} from '../server/marketplace-calendar-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorError } from './mentor-shared';
import './marketplace-calendar.css';

const path = '/api/marketplace/me/calendar';
const week = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];
const suggestedTimeZones = [
  'America/Sao_Paulo', 'America/Manaus', 'America/Recife', 'America/Rio_Branco',
  'America/New_York', 'Europe/Lisbon', 'UTC',
];
type Window = MarketplaceCalendarDraft['exceptions'][number]['windows'][number];
const defaultWindow = { startMinute: 9 * 60, endMinute: 17 * 60 };
const minuteLabel = (minutes: number) => minutes < 0 ? '' :
  [Math.floor(minutes / 60), minutes % 60].map((part) => String(part).padStart(2, '0')).join(':');

function readMinutes(value: string) {
  if (!value) return -1;
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export function MentorCalendarPage() {
  return <AuthenticatedArea area="mentor"><MentorCalendar /></AuthenticatedArea>;
}

function MentorCalendar() {
  const request = useJourneyRead<MarketplaceCalendarView>(path);
  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div>
          <h1>Disponibilidade</h1>
          <p>Defina os horários em que pode receber pedidos de aula particular.</p>
        </div>
      </header>
      {request.data && !request.error
        ? <CalendarEditor initial={request.data} reload={request.retry} />
        : <RequestState error={request.error} retry={request.retry} label="sua disponibilidade" />}
    </section>
  );
}

function CalendarEditor({ initial, reload }: { initial: MarketplaceCalendarView; reload: () => void }) {
  const { revision: firstRevision, ...firstDraft } = initial;
  const [revision, setRevision] = useState(firstRevision);
  const [draft, setDraft] = useState(firstDraft);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  const busy = useRef(false);
  const timeZoneList = useId();

  function change(fields: Partial<MarketplaceCalendarDraft>) {
    setDraft((current) => ({ ...current, ...fields }));
    setError(null);
    setSaved(false);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy.current || conflict) return;
    const parsed = marketplaceCalendarDraftSchema.safeParse(draft);
    if (!parsed.success) {
      const issue = parsed.error.issues.find((item) => item.code === 'custom');
      setError(issue?.message ?? 'Confira o fuso, os minutos, as datas e o início e fim de cada faixa.');
      return;
    }
    busy.current = true;
    setPending(true);
    setError(null);
    setSaved(false);
    try {
      const { revision: current, ...savedDraft } = await apiJson<MarketplaceCalendarView>(path, {
        method: 'PUT', body: { ...parsed.data, expectedRevision: revision },
      });
      setRevision(current);
      setDraft(savedDraft);
      setSaved(true);
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <form className="booking-calendar-editor" onSubmit={save} aria-label="Configurar disponibilidade" aria-busy={pending}>
      <fieldset className="avulso-card booking-config" disabled={pending || conflict}>
        <legend>Fuso e intervalos</legend>
        <div className="booking-config-fields">
          <label>
            Fuso horário
            <input required autoComplete="off" list={timeZoneList} maxLength={80} value={draft.timeZone}
              onChange={(event) => change({ timeZone: event.target.value })} />
            <datalist id={timeZoneList}>
              {suggestedTimeZones.map((timeZone) => <option key={timeZone} value={timeZone} />)}
            </datalist>
          </label>
          <label>
            Antecedência mínima em minutos
            <input type="number" required min={0} max={525600} step={1} value={draft.minNoticeMinutes}
              onChange={(event) => change({ minNoticeMinutes: Number(event.target.value) })} />
          </label>
          <label>
            Intervalo antes da aula em minutos
            <input type="number" required min={0} max={1440} step={1} value={draft.bufferBeforeMinutes}
              onChange={(event) => change({ bufferBeforeMinutes: Number(event.target.value) })} />
          </label>
          <label>
            Intervalo depois da aula em minutos
            <input type="number" required min={0} max={1440} step={1} value={draft.bufferAfterMinutes}
              onChange={(event) => change({ bufferAfterMinutes: Number(event.target.value) })} />
          </label>
        </div>
      </fieldset>
      <fieldset className="avulso-card booking-config" disabled={pending || conflict}>
        <legend>Horários semanais</legend>
        {week.map((day, index) => (
          <CalendarWindows key={day} label={day}
            windows={draft.weekly.filter((window) => window.weekday === index + 1)}
            change={(windows) => change({
              weekly: [...draft.weekly.filter((window) => window.weekday !== index + 1),
                ...windows.map((window) => ({ ...window, weekday: index + 1 }))],
            })} />
        ))}
      </fieldset>
      <fieldset className="avulso-card booking-config" disabled={pending || conflict}>
        <legend>Exceções por data</legend>
        <p>A exceção substitui os horários da semana naquela data. Deixe sem horários para fechar o dia.</p>
        {draft.exceptions.map((exception, index) => (
          <div className="booking-calendar-exception" key={index}>
            <label>
              {'Data da exceção ' + (index + 1)}
              <input type="date" required value={exception.date} onChange={(event) => change({
                exceptions: draft.exceptions.map((item, position) =>
                  position === index ? { ...item, date: event.target.value } : item),
              })} />
            </label>
            <CalendarWindows label={'Exceção ' + (index + 1)} windows={exception.windows}
              change={(windows) => change({
                exceptions: draft.exceptions.map((item, position) => position === index ? { ...item, windows } : item),
              })} />
            <button type="button" className="button button-text" onClick={() => change({
              exceptions: draft.exceptions.filter((_item, position) => position !== index),
            })}>{'Remover exceção ' + (index + 1)}</button>
          </div>
        ))}
        <button type="button" className="button button-secondary" onClick={() => change({
          exceptions: [...draft.exceptions, { date: '', windows: [] }],
        })}>Adicionar exceção</button>
      </fieldset>
      <MentorError error={error} conflict={conflict} reload={reload} />
      {saved && <p role="status">Disponibilidade salva.</p>}
      <div className="avulso-actions">
        <button type="submit" className="button button-primary" disabled={pending || conflict}>
          {pending ? 'Salvando…' : 'Salvar disponibilidade'}
        </button>
      </div>
    </form>
  );
}

function CalendarWindows({
  label, windows, change,
}: { label: string; windows: Window[]; change: (windows: Window[]) => void }) {
  const update = (index: number, fields: Partial<Window>) => change(
    windows.map((item, position) => position === index ? { ...item, ...fields } : item),
  );
  return (
    <div className="booking-calendar-day">
      <h3>{label}</h3>
      {windows.map(({ startMinute, endMinute }, index) => {
        const identifier = label + ' · ' + (index + 1);
        return (
          <div className="booking-calendar-window" key={index}>
            <label>
              {'Início · ' + identifier}
              <input type="time" required value={minuteLabel(startMinute)}
                onChange={(event) => update(index, { startMinute: readMinutes(event.target.value) })} />
            </label>
            <label>
              {'Fim · ' + identifier}
              <input type="time" required disabled={endMinute === 1440}
                value={endMinute === 1440 ? '' : minuteLabel(endMinute)}
                onChange={(event) => update(index, { endMinute: readMinutes(event.target.value) })} />
            </label>
            <label className="booking-choice">
              <input type="checkbox" checked={endMinute === 1440}
                onChange={(event) => update(index, { endMinute: event.target.checked ? 1440 : 1439 })} />
              {'Até 24:00 · ' + identifier}
            </label>
            <button type="button" className="button button-text" onClick={() =>
              change(windows.filter((_item, position) => position !== index))}>
              {'Remover horário · ' + identifier}
            </button>
          </div>
        );
      })}
      <button type="button" className="button button-secondary" onClick={() => change([...windows, defaultWindow])}>
        {'Adicionar horário · ' + label}
      </button>
    </div>
  );
}
