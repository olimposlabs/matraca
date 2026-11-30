import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { OFFER_LIMITS, type OfferDraft } from '../server/mentor-offer-schema';
import type { PublicMentor } from '../server/mentor-profiles';
import { ApiError } from './api';
import { MentorError, mentorError, mentorFormats, mentorServices } from './mentor-shared';
import { offerCents, offerPriceInput } from './offer-content';

type Props = {
  initial: OfferDraft;
  mode?: 'offer' | 'proposal';
  extraFields?: ReactNode;
  profile: PublicMentor | null;
  readonly: boolean;
  reload: () => void;
  save: (draft: OfferDraft, review: boolean) => Promise<void>;
};
const lists = ['objectives', 'included', 'requiredInputs', 'excluded'] as const;
const listLabels = {
  objectives: 'Objetivos do serviço, um por linha',
  included: 'O que está incluído, um item por linha',
  requiredInputs: 'O que o cliente precisa fornecer, um item por linha',
  excluded: 'O que não está incluído, um item por linha',
};

export function OfferForm({ initial, profile, readonly, reload, save, mode = 'offer', extraFields }: Props) {
  const [draft, setDraft] = useState(initial);
  const [price, setPrice] = useState(offerPriceInput(initial.priceCents));
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  function field<Key extends keyof OfferDraft>(key: Key, value: OfferDraft[Key]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }
  function detail(key: string, value: number | null) {
    setDraft((current) => ({ ...current, details: { ...current.details, [key]: value } }) as OfferDraft);
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || readonly) return;
    setError(null);
    setConflict(false);
    const cents = price.trim() ? offerCents(price) : null;
    if (
      price.trim() &&
      (cents === null || cents < OFFER_LIMITS.priceCents.min || cents > OFFER_LIMITS.priceCents.max)
    ) {
      setError('Informe um preço positivo em reais, com até duas casas decimais, sem separador de milhar.');
      return;
    }
    const next = { ...draft, priceCents: cents };
    for (const key of lists) next[key] = next[key].map((item) => item.trim()).filter(Boolean);
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    setPending(true);
    try {
      await save(next, submitter?.value === 'review');
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  const numberField = (label: string, key: string, value: number | null, min: number, max: number) => (
    <label key={key}>
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step="1"
        value={value ?? ''}
        onChange={(event) => detail(key, event.target.value === '' ? null : Number(event.target.value))}
      />
    </label>
  );
  return (
    <form className="offer-form" onSubmit={submit} aria-busy={pending}>
      <h2 ref={heading} tabIndex={-1}>
        {mode === 'proposal' ? 'Condições da proposta' : 'Condições da oferta'}
      </h2>
      <p>
        Serviço: <strong>{mentorServices[draft.serviceType]}</strong>. O tipo não muda depois da criação.
      </p>
      <p>
        {mode === 'proposal'
          ? 'Esta composição ainda não foi enviada. Ao sair da página, os campos não enviados serão descartados. Confira as condições antes de enviar.'
          : 'Você pode salvar informações incompletas. A publicação exige conferir todas as condições na prévia.'}
      </p>
      <fieldset disabled={readonly || pending}>
        <legend>Apresentação e escopo</legend>
        <label>
          Título da oferta
          <input
            value={draft.title}
            maxLength={OFFER_LIMITS.title.max}
            onChange={(event) => field('title', event.target.value)}
          />
        </label>
        <label>
          Descrição do serviço
          <textarea
            value={draft.description}
            maxLength={OFFER_LIMITS.description.max}
            rows={5}
            onChange={(event) => field('description', event.target.value)}
          />
        </label>
        {lists.map((key) => (
          <label key={key}>
            {listLabels[key]}
            <textarea
              aria-label={listLabels[key]}
              value={draft[key].join('\n')}
              rows={3}
              onChange={(event) => field(key, event.target.value.split('\n'))}
            />
            <small>
              {key === 'objectives'
                ? 'Até 8 objetivos de 100 caracteres.'
                : 'Até 10 itens de 300 caracteres.'}
            </small>
          </label>
        ))}
      </fieldset>
      <fieldset disabled={readonly || pending}>
        <legend>Preço e atendimento</legend>
        <div className="offer-two-columns">
          <label>
            Preço do serviço em reais
            <input
              type="text"
              aria-label="Preço do serviço em reais"
              inputMode="decimal"
              value={price}
              maxLength={14}
              placeholder="Ex.: 150,00"
              onChange={(event) => setPrice(event.target.value)}
            />
            <small>Preço total do serviço descrito. Créditos IA são separados.</small>
          </label>
          <label>
            Capacidade declarada
            <input
              type="number"
              aria-label="Capacidade declarada"
              min={OFFER_LIMITS.capacity.min}
              max={OFFER_LIMITS.capacity.max}
              step={1}
              value={draft.capacity ?? ''}
              onChange={(event) =>
                field('capacity', event.target.value === '' ? null : Number(event.target.value))
              }
            />
            <small>Atendimentos simultâneos, sem reserva de vagas nesta etapa.</small>
          </label>
          <label>
            Idioma do serviço
            <select
              aria-label="Idioma do serviço"
              value={draft.language}
              onChange={(event) => field('language', event.target.value)}
            >
              <option value="">Escolha um idioma aprovado</option>
              {draft.language && !profile?.languages.includes(draft.language) && (
                <option value={draft.language}>{draft.language} (fora do perfil atual)</option>
              )}
              {profile?.languages.map((language) => (
                <option key={language} value={language}>
                  {language}
                </option>
              ))}
            </select>
          </label>
          <label>
            Formato do serviço
            <select
              aria-label="Formato do serviço"
              value={draft.format ?? ''}
              onChange={(event) => field('format', event.target.value as OfferDraft['format'])}
            >
              <option value="" disabled>
                Escolha um formato aprovado
              </option>
              {draft.format && !profile?.formats.includes(draft.format) && (
                <option value={draft.format}>{mentorFormats[draft.format]} (fora do perfil atual)</option>
              )}
              {profile?.formats
                .filter((format) => draft.serviceType !== 'human_review' || format === 'online')
                .map((format) => (
                  <option key={format} value={format}>
                    {mentorFormats[format]}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Disponível a partir de, opcional
            <input
              type="date"
              aria-label="Disponível a partir de, opcional"
              value={draft.availableFrom ?? ''}
              onChange={(event) => field('availableFrom', event.target.value || null)}
            />
            <small>Data declarada. Deixe em branco para combinar depois; não cria agenda.</small>
          </label>
        </div>
      </fieldset>
      <fieldset disabled={readonly || pending}>
        <legend>Condições de {mentorServices[draft.serviceType].toLowerCase()}</legend>
        {draft.serviceType === 'private_lesson' && (
          <>
            {numberField(
              'Duração da aula em minutos',
              'durationMinutes',
              draft.details.durationMinutes,
              OFFER_LIMITS.privateLesson.durationMinutes.min,
              OFFER_LIMITS.privateLesson.durationMinutes.max,
            )}
            <p>
              Uma aula particular. Gravação da aula não incluída. Descreva o encontro, o resumo e o próximo
              passo no escopo.
            </p>
          </>
        )}
        {draft.serviceType === 'human_review' && (
          <>
            <div className="offer-two-columns">
              {numberField(
                'Duração máxima da gravação em segundos',
                'maxRecordingSeconds',
                draft.details.maxRecordingSeconds,
                OFFER_LIMITS.humanReview.maxRecordingSeconds.min,
                OFFER_LIMITS.humanReview.maxRecordingSeconds.max,
              )}
              {numberField(
                'Prazo de entrega em horas corridas',
                'deliveryHours',
                draft.details.deliveryHours,
                OFFER_LIMITS.humanReview.deliveryHours.min,
                OFFER_LIMITS.humanReview.deliveryHours.max,
              )}
            </div>
            <div>
              <strong>Materiais aceitos</strong>
              {(['audio', 'video'] as const).map((media) => (
                <label className="offer-checkbox" key={media}>
                  <input
                    type="checkbox"
                    checked={draft.details.supportedMedia.includes(media)}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setDraft((current) =>
                        current.serviceType === 'human_review'
                          ? {
                              ...current,
                              details: {
                                ...current.details,
                                supportedMedia: checked
                                  ? [...current.details.supportedMedia, media]
                                  : current.details.supportedMedia.filter((value) => value !== media),
                              },
                            }
                          : current,
                      );
                    }}
                  />
                  {media === 'audio' ? 'Áudio' : 'Vídeo'}
                </label>
              ))}
            </div>
            <p>
              Um arquivo por avaliação. Uma rodada de esclarecimento, solicitada em até 48 horas e respondida
              em até 48 horas. Quando a contratação estiver aberta, o prazo começa após pagamento confirmado e
              material válido.
            </p>
          </>
        )}
        {draft.serviceType === 'development_mentoring' && (
          <div className="offer-two-columns">
            {numberField(
              'Duração do programa em semanas',
              'durationWeeks',
              draft.details.durationWeeks,
              OFFER_LIMITS.developmentMentoring.durationWeeks.min,
              OFFER_LIMITS.developmentMentoring.durationWeeks.max,
            )}
            {numberField(
              'Quantidade de encontros',
              'meetingCount',
              draft.details.meetingCount,
              OFFER_LIMITS.developmentMentoring.meetingCount.min,
              OFFER_LIMITS.developmentMentoring.meetingCount.max,
            )}
            {numberField(
              'Duração de cada encontro em minutos',
              'meetingMinutes',
              draft.details.meetingMinutes,
              OFFER_LIMITS.developmentMentoring.meetingMinutes.min,
              OFFER_LIMITS.developmentMentoring.meetingMinutes.max,
            )}
            {numberField(
              'Contatos de acompanhamento por semana',
              'checkInsPerWeek',
              draft.details.checkInsPerWeek,
              OFFER_LIMITS.developmentMentoring.checkInsPerWeek.min,
              OFFER_LIMITS.developmentMentoring.checkInsPerWeek.max,
            )}
            {numberField(
              'Prazo de resposta em dias úteis',
              'responseBusinessDays',
              draft.details.responseBusinessDays,
              OFFER_LIMITS.developmentMentoring.responseBusinessDays.min,
              OFFER_LIMITS.developmentMentoring.responseBusinessDays.max,
            )}
          </div>
        )}
      </fieldset>
      {extraFields}
      <MentorError error={error} conflict={conflict} reload={reload} />
      {!readonly && (
        <div className="avulso-actions">
          {mode === 'offer' && (
            <button className="button button-secondary" type="submit" value="save" disabled={pending}>
              {pending ? 'Salvando…' : 'Salvar rascunho'}
            </button>
          )}
          <button className="button button-primary" type="submit" value="review" disabled={pending}>
            {mode === 'proposal' ? 'Revisar proposta' : 'Salvar e revisar'}
          </button>
        </div>
      )}
    </form>
  );
}
