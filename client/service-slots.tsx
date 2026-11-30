import { useEffect, useId, useMemo, useState } from 'react';
import type { MarketplaceSlot, MarketplaceSlotsView } from '../server/marketplace-calendar-contract';
import { RequestState } from './avulso-journey';
import { mentorError } from './mentor-shared';
import './marketplace-calendar.css';

const daysPerSearch = 7;

export function bookingDate(at: string, timeZone: string) {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone, day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
  }).format(new Date(at));
}

function localDay(at: string, formatter: Intl.DateTimeFormat) {
  const parts = formatter.formatToParts(new Date(at));
  return ['year', 'month', 'day'].map((kind) => parts.find((part) => part.type === kind)?.value).join('-');
}

function dayLabel(day: string) {
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'full', timeZone: 'UTC',
  }).format(new Date(day + 'T00:00:00Z'));
}

function timeLabel(at: string, timeZone: string) {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
  }).format(new Date(at));
}

export function BookingTime({ slot }: { slot: MarketplaceSlot }) {
  return (
    <>
      <time dateTime={slot.startsAt}>{bookingDate(slot.startsAt, slot.timeZone)}</time>
      {' até '}
      <time dateTime={slot.endsAt}>{bookingDate(slot.endsAt, slot.timeZone)}</time>
      {' · '}{slot.timeZone}
    </>
  );
}

type SlotSearch = { from?: string; days: number };
type SlotLoader = (search: SlotSearch, signal: AbortSignal) => Promise<MarketplaceSlotsView>;

export function ServiceSlotPicker({
  load, selected, onSelect, label = 'Escolha um horário', disabled = false,
}: {
  load: SlotLoader;
  selected: MarketplaceSlot | null;
  onSelect: (slot: MarketplaceSlot | null) => void;
  label?: string;
  disabled?: boolean;
}) {
  const [draftFrom, setDraftFrom] = useState('');
  const [from, setFrom] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [view, setView] = useState<MarketplaceSlotsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [day, setDay] = useState('');
  const name = useId();
  const dayId = name + '-day';

  useEffect(() => {
    const controller = new AbortController();
    setView(null);
    setError(null);
    void load({ from, days: daysPerSearch }, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setView(result); })
      .catch((cause) => { if (!controller.signal.aborted) setError(mentorError(cause)); });
    return () => controller.abort();
  }, [from, load, refresh]);

  function search(date?: string) {
    onSelect(null);
    setDay('');
    setFrom(date);
    setRefresh((value) => value + 1);
  }

  const slotDays = useMemo(() => {
    const days = new Map<string, MarketplaceSlot[]>();
    if (!view) return days;
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: view.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    for (const slot of view.slots) {
      const key = localDay(slot.startsAt, formatter);
      const sameDay = days.get(key);
      if (sameDay) sameDay.push(slot);
      else days.set(key, [slot]);
    }
    return days;
  }, [view]);
  const selectedDay = selected
    ? [...slotDays].find(([, slots]) => slots.some((item) => item.startsAt === selected.startsAt))?.[0] ?? ''
    : '';
  const shownDay = [day, selectedDay].find((date) => slotDays.has(date)) ?? slotDays.keys().next().value ?? '';
  const slots = slotDays.get(shownDay) ?? [];

  return (
    <fieldset className="booking-picker" disabled={disabled}>
      <legend>{label}</legend>
      <div className="booking-date-search">
        <label>
          Data inicial
          <input type="date" value={draftFrom || view?.from || ''} onChange={(event) => setDraftFrom(event.target.value)} />
        </label>
        <button type="button" className="button button-secondary" onClick={() => search(draftFrom || undefined)}>
          Consultar horários
        </button>
      </div>
      {!view ? (
        <RequestState error={error} retry={() => search(from)} label="os horários disponíveis" />
      ) : (
        <>
          <p className="avulso-muted">Fuso da agenda <strong>{view.timeZone}</strong></p>
          {slots.length ? (
            <>
              <div className="booking-day-choice">
                <label htmlFor={dayId}>Dia do encontro</label>
                <select id={dayId} value={shownDay} onChange={(event) => { setDay(event.target.value); onSelect(null); }}>
                  {[...slotDays.keys()].map((date) => <option key={date} value={date}>{dayLabel(date)}</option>)}
                </select>
              </div>
              <div className="booking-slot-list">
                {slots.map((slot) => (
                  <label className="booking-slot-option" key={slot.startsAt}>
                    <input type="radio" name={name} checked={selected?.startsAt === slot.startsAt}
                      onChange={() => onSelect(slot)} />
                    <span>
                      <time dateTime={slot.startsAt}>{timeLabel(slot.startsAt, slot.timeZone)}</time>
                      {' até '}
                      <time dateTime={slot.endsAt}>{timeLabel(slot.endsAt, slot.timeZone)}</time>
                    </span>
                  </label>
                ))}
              </div>
            </>
          ) : (
            <p role="status">Nenhum horário disponível nesta semana. Consulte a partir de outra data.</p>
          )}
        </>
      )}
    </fieldset>
  );
}
