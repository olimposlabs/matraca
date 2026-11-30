import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { MarketplaceSlot, MarketplaceSlotsView } from '../server/marketplace-calendar-contract';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract';
import { ApiError, apiJson } from './api';
import { ClientArea, RequestState } from './avulso-journey';
import { useAuth } from './auth';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { OfferDocument } from './offer-content';
import { useCommandKey } from './proposal-conversation';
import { checkoutSourceFromQuery, ServiceMoney, ServiceSimulationNotice } from './service-shared';
import { BookingTime, bookingDate, ServiceSlotPicker } from './service-slots';

const path = '/api/marketplace/me/orders';
export function ServiceCheckoutPage() {
  const [params] = useSearchParams();
  const { org, user } = useAuth();
  const query = params.toString();
  const source = useMemo(() => checkoutSourceFromQuery(new URLSearchParams(query)), [query]);
  return (
    <ClientArea>
      {source ? (
        <Checkout key={`${org?.id}:${user?.id}:${query}`} source={source} />
      ) : (
        <section className="avulso-page container">
          <h1>Confira a origem do serviço</h1>
          <p>Abra uma oferta publicada ou sua proposta selecionada para revisar a contratação.</p>
          <Link to="/offers">Conhecer os serviços</Link>
        </section>
      )}
    </ClientArea>
  );
}
function Checkout({ source }: { source: CheckoutSource }) {
  const [conditions, setConditions] = useState<CheckoutPreview | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [slot, setSlot] = useState<MarketplaceSlot | null>(null);
  const [slotPreview, setSlotPreview] = useState<CheckoutPreview | null>(null);
  const [slotError, setSlotError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0),
    [pending, setPending] = useState(false),
    [conflict, setConflict] = useState(false);
  const [confirmed, setConfirmed] = useState<string | null>(null),
    key = useCommandKey(),
    navigate = useNavigate();
  const heading = useRef<HTMLHeadingElement>(null),
    busy = useRef(false);
  const isProgram = conditions?.document.serviceType === 'development_mentoring';
  const needsSlot = isProgram || conditions?.document.serviceType === 'private_lesson';
  const hasMatchingSlot = !!slot && slotPreview?.bookingSlot?.startsAt === slot.startsAt;
  const preview = needsSlot ? (hasMatchingSlot ? slotPreview : null) : conditions;
  const loadSlots = useCallback((search: { from?: string; days: number }, signal: AbortSignal) =>
    apiJson<MarketplaceSlotsView>(path + '/slots', { method: 'POST', body: { source, ...search }, signal }), [source]);

  useEffect(() => {
    const controller = new AbortController();
    setConditions(null);
    setReadError(null);
    void apiJson<CheckoutPreview>(`${path}/preview`, {
      method: 'POST',
      body: { source },
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) setConditions(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setReadError(mentorError(cause));
      });
    return () => controller.abort();
  }, [source, refresh]);

  useEffect(() => {
    if (!slot) return;
    const controller = new AbortController();
    void apiJson<CheckoutPreview>(path + '/preview', {
      method: 'POST', body: { source, startsAt: slot.startsAt }, signal: controller.signal,
    }).then((value) => {
      if (!controller.signal.aborted) setSlotPreview(value);
    }).catch((cause) => {
      if (!controller.signal.aborted) setSlotError(mentorError(cause));
    });
    return () => controller.abort();
  }, [source, slot]);

  useEffect(() => {
    if (conditions) heading.current?.focus();
  }, [conditions]);

  function selectSlot(next: MarketplaceSlot | null) {
    setSlot(next);
    setSlotPreview(null);
    setSlotError(null);
    setError(null);
    setConflict(false);
    setConfirmed(null);
  }

  function refreshConditions() {
    selectSlot(null);
    setRefresh((value) => value + 1);
  }

  async function confirm() {
    if (!preview || confirmed !== preview.previewFingerprint || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    setConflict(false);
    const payload = {
      source: preview.source,
      previewFingerprint: preview.previewFingerprint,
      termsConfirmed: true,
      ...(preview.bookingSlot ? { startsAt: preview.bookingSlot.startsAt } : {}),
    };
    try {
      const result = await apiJson<{ order: MarketplaceOrder; replay: boolean }>(path, {
        method: 'POST',
        body: { ...payload, clientKey: key.forPayload(payload) },
      });
      key.acknowledged();
      navigate(`/app/services/${result.order.id}`, { replace: true });
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <section className="avulso-page container">
      <Link
        className="button button-text"
        to={source.kind === 'offer' ? `/offers/${source.offerId}` : `/app/proposals/${source.proposalId}`}
      >
        Voltar às condições de origem
      </Link>
      <h1 ref={heading} tabIndex={-1}>
        Confira a contratação do serviço
      </h1>
      <ServiceSimulationNotice />
      {!conditions ? (
        <>
          <RequestState
            error={readError}
            retry={refreshConditions}
            label="as condições de contratação"
          />
          {readError && /gravação/u.test(readError) && (
            <Link className="button button-secondary" to="/app/recordings">
              Preparar uma gravação
            </Link>
          )}
        </>
      ) : (
        <>
          <p>
            Mentor: <strong>{conditions.mentorLabel}</strong>.
          </p>
          {conditions.document.serviceType === 'human_review' && (
            <section className="request-notice">
              <h2>Prepare a fala que deseja avaliar</h2>
              <p>
                A avaliação humana exige uma gravação compatível e disponível até o fim dos prazos do serviço.
                Você escolherá o arquivo e autorizará o acesso do mentor separadamente, após o pagamento
                simulado. Não é preciso ter créditos nem relatório de IA.
              </p>
              <Link to="/app/recordings">Preparar uma gravação</Link>
            </section>
          )}
          <OfferDocument document={(preview ?? conditions).document} availabilityNote="terms" />
          <ServiceMoney finance={(preview ?? conditions).finance} />
          {needsSlot && (
            <>
              <ServiceSlotPicker load={loadSlots} selected={slot} onSelect={selectSlot} disabled={pending}
                label={isProgram ? 'Escolha o horário do primeiro encontro' : undefined} />
              <MentorError error={slotError} />
              {slot && !preview && !slotError && <p role="status">Conferindo o horário selecionado…</p>}
              {preview?.bookingSlot && (
                <p className="request-notice">Horário a confirmar <BookingTime slot={preview.bookingSlot} />.</p>
              )}
              {preview?.programWindow && (
                <section aria-labelledby="program-checkout-window" className="request-notice">
                  <h2 id="program-checkout-window">Período da mentoria</h2>
                  <p>
                    As atividades vão do primeiro encontro até{' '}
                    <time dateTime={preview.programWindow.endsAt}>
                      {bookingDate(preview.programWindow.endsAt, preview.programWindow.timeZone)}
                    </time>. Os demais encontros são agendados no programa.
                  </p>
                  <p>
                    As respostas aos check-ins e a entrega da revisão final podem ser feitas até{' '}
                    <time dateTime={preview.programWindow.responseClosesAt}>
                      {bookingDate(preview.programWindow.responseClosesAt, preview.programWindow.timeZone)}
                    </time>. O cliente pode aceitar a revisão entregue enquanto o pedido estiver disponível.
                  </p>
                </section>
              )}
            </>
          )}
          <p className="request-notice">
            {conditions.checkoutExpiresAt
              ? `Esta escolha pode ser confirmada até ${mentorDate(conditions.checkoutExpiresAt)} (horário de São Paulo).`
              : 'Ao criar o pedido, você terá até 15 minutos para concluir o pagamento simulado.'}{' '}
            {needsSlot
              ? isProgram
                ? 'O pedido criado mantém o primeiro horário temporariamente. O pagamento simulado confirma a reserva e ativa a mentoria.'
                : 'O pedido criado mantém o horário temporariamente. O pagamento simulado confirma o encontro.'
              : 'O prazo não reserva agenda nem libera materiais.'}
          </p>
          <form
            className="service-confirmation"
            onSubmit={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            <label>
              <input
                type="checkbox"
                checked={!!preview && confirmed === preview.previewFingerprint}
                disabled={!preview || pending || conflict}
                onChange={(event) => setConfirmed(event.target.checked ? preview?.previewFingerprint ?? null : null)}
              />{' '}
              Conferi o mentor, o escopo, o valor e as condições desta versão
            </label>
            <MentorError error={error} />
            {conflict && (
              <p>
                As condições precisam ser conferidas novamente. Nenhum novo pedido será criado
                automaticamente.
              </p>
            )}
            <div className="avulso-actions">
              <button
                className="button button-primary"
                disabled={!preview || pending || conflict || confirmed !== preview.previewFingerprint}
              >
                Criar pedido simulado
              </button>
              <button
                className="button button-secondary"
                type="button"
                disabled={pending}
                onClick={refreshConditions}
              >
                Atualizar condições e conferir novamente
              </button>
            </div>
          </form>
        </>
      )}
    </section>
  );
}
