import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { RequestDraft } from '../server/marketplace-request-schema';
import { OFFER_LIMITS } from '../server/mentor-offer-schema';
import { ApiError } from './api';
import { MentorError, mentorError, mentorServices } from './mentor-shared';
import { offerCents, offerPriceInput } from './offer-content';
import { periods, requestSituations, weekdays } from './request-shared';

export function HelpRequestForm({
  initial,
  readonly,
  save,
  reload,
}: {
  initial: RequestDraft;
  readonly: boolean;
  save: (draft: RequestDraft, preview: boolean) => Promise<void>;
  reload: () => void;
}) {
  const [draft, setDraft] = useState(initial),
    [budget, setBudget] = useState(offerPriceInput(initial.budgetMaxCents));
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  function field<Key extends keyof RequestDraft>(key: Key, value: RequestDraft[Key]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readonly || pending) return;
    const cents = budget.trim() ? offerCents(budget) : null;
    setError(null);
    setConflict(false);
    if (budget.trim() && (cents === null || cents < 1 || cents > OFFER_LIMITS.priceCents.max)) {
      setError('Informe um orçamento positivo em reais, com até duas casas decimais, ou deixe em branco.');
      return;
    }
    const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    setPending(true);
    try {
      await save({ ...draft, budgetMaxCents: cents }, button?.value === 'preview');
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="request-form" onSubmit={submit} aria-busy={pending}>
      <h2 ref={heading} tabIndex={-1}>
        Prepare seu pedido de ajuda
      </h2>
      <p>
        Serviço: <strong>{mentorServices[draft.serviceType]}</strong>. Salve aos poucos e confira o resumo
        antes de publicar.
      </p>
      <fieldset disabled={readonly || pending} className="request-private">
        <legend>Só para você</legend>
        <label>
          Anotações privadas
          <textarea
            aria-label="Anotações privadas"
            value={draft.privateNotes}
            maxLength={2000}
            rows={4}
            onChange={(event) => field('privateNotes', event.target.value)}
          />
          <small>Estas anotações não entram no mural, na prévia nem nas propostas.</small>
        </label>
      </fieldset>
      <fieldset disabled={readonly || pending}>
        <legend>Resumo para mentores</legend>
        <p>
          Este conteúdo ficará visível a mentores aprovados. Não inclua contatos, endereços, dados de outras
          pessoas ou links para gravações.
        </p>
        <label>
          Título do pedido
          <input
            value={draft.title}
            maxLength={100}
            onChange={(event) => field('title', event.target.value)}
          />
        </label>
        <label>
          Objetivo para compartilhar
          <textarea
            aria-label="Objetivo para compartilhar"
            value={draft.objective}
            maxLength={800}
            rows={4}
            onChange={(event) => field('objective', event.target.value)}
          />
        </label>
        <label>
          Situação
          <select
            aria-label="Situação"
            value={draft.situation}
            onChange={(event) => field('situation', event.target.value as RequestDraft['situation'])}
          >
            {Object.entries(requestSituations).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Resultado desejado, opcional
          <textarea
            aria-label="Resultado desejado, opcional"
            value={draft.desiredOutcome}
            maxLength={400}
            rows={3}
            onChange={(event) => field('desiredOutcome', event.target.value)}
          />
        </label>
        <div className="offer-two-columns">
          <label>
            Idioma do atendimento
            <input
              value={draft.language}
              maxLength={40}
              onChange={(event) => field('language', event.target.value)}
            />
          </label>
          <label>
            Formato desejado
            <select
              aria-label="Formato desejado"
              value={draft.format}
              onChange={(event) => field('format', event.target.value as RequestDraft['format'])}
            >
              <option value="online">On-line</option>
              {draft.serviceType !== 'human_review' && <option value="in_person">Presencial</option>}
            </select>
          </label>
          <label>
            Data desejada, opcional
            <input
              type="date"
              value={draft.desiredBy ?? ''}
              onChange={(event) => field('desiredBy', event.target.value || null)}
            />
          </label>
          <label>
            Orçamento máximo em reais, opcional
            <input
              aria-label="Orçamento máximo em reais, opcional"
              inputMode="decimal"
              value={budget}
              maxLength={14}
              onChange={(event) => setBudget(event.target.value)}
            />
            <small>Referência para o mentor. Cada proposta terá seu próprio preço.</small>
          </label>
        </div>
        <div>
          <h3>Disponibilidade para encontros</h3>
          <p>
            Escolha até 7 períodos. Fuso: {draft.timezone}.{' '}
            {draft.serviceType === 'human_review'
              ? 'Opcional para avaliação assíncrona.'
              : 'Escolha ao menos um período.'}
          </p>
          <div className="request-availability">
            {weekdays.flatMap((day, weekday) =>
              Object.entries(periods).map(([period, label]) => {
                const selected = draft.availability.some(
                  (item) => item.weekday === weekday && item.period === period,
                );
                return (
                  <label key={`${weekday}:${period}`}>
                    <input
                      type="checkbox"
                      checked={selected}
                      disabled={!selected && draft.availability.length >= 7}
                      onChange={(event) =>
                        field(
                          'availability',
                          event.target.checked
                            ? [
                                ...draft.availability,
                                { weekday, period: period as RequestDraft['availability'][number]['period'] },
                              ]
                            : draft.availability.filter(
                                (item) => item.weekday !== weekday || item.period !== period,
                              ),
                        )
                      }
                    />
                    {day} · {label}
                  </label>
                );
              }),
            )}
          </div>
        </div>
        <label>
          Dias de publicação
          <input
            aria-label="Dias de publicação"
            type="number"
            min={1}
            max={30}
            step={1}
            value={draft.publicationDays}
            onChange={(event) => field('publicationDays', Number(event.target.value))}
          />
          <small>De 1 a 30 dias. O prazo começa ao publicar e é confirmado pelo servidor.</small>
        </label>
      </fieldset>
      <MentorError error={error} conflict={conflict} reload={reload} />
      {!readonly && (
        <div className="avulso-actions">
          <button className="button button-secondary" type="submit" value="save" disabled={pending}>
            Salvar pedido
          </button>
          <button className="button button-primary" type="submit" value="preview" disabled={pending}>
            Salvar e conferir resumo
          </button>
        </div>
      )}
    </form>
  );
}
