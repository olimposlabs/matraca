import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type {
  MarketplaceOrder,
  MarketplaceOrderPage,
  MarketplaceOrderViewer,
} from '../server/marketplace-order-contract';
import { marketplaceQueueDeadlineSchema, marketplaceQueueFocusSchema } from '../server/marketplace-order-attention-contract';
import { ApiError, apiJson } from './api';
import { RequestState, useJourneyRead } from './avulso-journey';
import { DevelopmentProgram, programCaseLabels } from './development-program';
import { MentorError, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { Pagination } from './mentor-offers';
import { OfferDocument, offerMoney } from './offer-content';
import { OrderConversation } from './order-conversation';
import { OrderServiceCases } from './marketplace-service-cases';
import { MarketplaceOrderReputation } from './marketplace-reputation';
import { ServicePracticeReturn } from './service-practice-return';
import { useCommandKey } from './proposal-conversation';
import { ServiceMaterials } from './service-materials';
import { HumanReview } from './human-review';
import { lessonCaseLabels, PrivateLesson } from './private-lesson';
import { BookingTime, bookingDate } from './service-slots';
import { ServiceAttention } from './service-attention';
import {
  ServiceArea,
  ServiceMoney,
  ServiceSimulationNotice,
  ServiceHistoryLinks,
  serviceCancellationReasons,
  serviceListPath,
  serviceOrderStates,
  servicePaymentLabel,
} from './service-shared';

export function ServiceOrdersPage({ side = 'client' }: { side?: MarketplaceOrderViewer }) {
  return (
    <ServiceArea operator={side === 'operator'}>
      <Orders key={side} side={side} />
    </ServiceArea>
  );
}
function Orders({ side }: { side: MarketplaceOrderViewer }) {
  const [params, setParams] = useSearchParams(),
    n = Number(params.get('page') ?? 1),
    page = Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 1;
  const focus = marketplaceQueueFocusSchema.safeParse(params.get('focus') ?? undefined).data ?? 'all';
  const deadline = marketplaceQueueDeadlineSchema.safeParse(params.get('deadline') ?? undefined).data ?? 'all';
  function change(name: 'focus' | 'deadline' | 'page', value: string) {
    const next = new URLSearchParams(params);
    next.set(name, value);
    if (name !== 'page') next.delete('page');
    setParams(next);
  }
  const path =
    side === 'operator' ? '/api/backoffice/marketplace/orders'
      : `/api/marketplace/me/orders?side=${side}&focus=${focus}&deadline=${deadline}`;
  const query = `${path}${path.includes('?') ? '&' : '?'}page=${page}&pageSize=20`;
  const read = useJourneyRead<MarketplaceOrderPage>(query);
  useEffect(() => {
    function onVisibility() { if (!document.hidden) read.retry(); }
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [read.retry]);
  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div>
          <h1>
            {side === 'operator'
              ? 'Pedidos de serviços'
              : side === 'mentor'
                ? 'Meus atendimentos'
                : 'Meus serviços'}
          </h1>
          <p>
            {side === 'operator'
              ? 'Consulte a situação e os valores autorizados para a operação.'
              : 'Consulte a situação e os valores dos pedidos em que você participa.'}
          </p>
        </div>
        <button className="button button-secondary" onClick={read.retry}>
          Atualizar pedidos
        </button>
      </header>
      <ServiceSimulationNotice />
      {side !== 'operator' && <ServiceHistoryLinks />}
      {side !== 'operator' && (
        <div className="service-order-filters" role="group" aria-label="Filtros de pedidos">
          <label>
            Próxima ação
            <select value={focus} onChange={(event) => change('focus', event.target.value)}>
              <option value="all">Todas as situações</option>
              <option value="action">Requer minha ação</option>
              <option value="waiting">Acompanhar situação</option>
              <option value="operation">Em análise pela operação</option>
            </select>
          </label>
          <label>
            Prazo
            <select value={deadline} onChange={(event) => change('deadline', event.target.value)}>
              <option value="all">Todos os prazos</option>
              <option value="overdue">Vencidos</option>
              <option value="week">Próximos 7 dias</option>
              <option value="undated">Sem data definida</option>
            </select>
          </label>
        </div>
      )}
      {!read.data || read.error ? (
        <RequestState error={read.error} retry={read.retry} label="os pedidos de serviço" />
      ) : (
        <>
          <div className="offer-list">
            {read.data.orders.map((order) => (
              <article className="avulso-card service-order-card" key={order.id}>
                <span className="eyebrow">{mentorServices[order.serviceType]}</span>
                <h2>
                  <Link to={`${serviceListPath(side)}/${order.id}`}>
                    {order.document?.title ?? 'Comprovante de serviço'}
                  </Link>
                </h2>
                <p>
                  {serviceOrderStates[order.status]} · Pagamento{' '}
                  {servicePaymentLabel(order).toLocaleLowerCase('pt-BR')}
                </p>
                <p className="offer-price">{offerMoney(order.finance.grossCents)}</p>
                <p>Criado em {mentorDate(order.createdAt)}.</p>
                {order.attention && <ServiceAttention attention={order.attention} />}
                {order.booking?.status === 'confirmed' && (
                  <p>{order.serviceType === 'development_mentoring' ? 'Primeiro encontro' : 'Encontro'}{' '}
                    <BookingTime slot={order.booking} />.</p>
                )}
                {order.documentState === 'removed' && (
                  <p>O conteúdo comercial não está mais disponível. O comprovante numérico foi preservado.</p>
                )}
                <Link className="button button-primary" to={`${serviceListPath(side)}/${order.id}`}>
                  Consultar pedido de serviço
                </Link>
              </article>
            ))}
          </div>
          {!read.data.orders.length && <p className="avulso-card">Nenhum pedido de serviço nesta página.</p>}
          <Pagination
            page={page}
            hasMore={read.data.hasMore}
            label="Páginas dos serviços"
            change={(next) => change('page', String(next))}
          />
        </>
      )}
    </section>
  );
}
export function ServiceOrderPage({ side = 'client' }: { side?: MarketplaceOrderViewer }) {
  const { id } = useParams();
  return (
    <ServiceArea operator={side === 'operator'}>
      <Order key={`${side}:${id}`} side={side} id={id ?? ''} />
    </ServiceArea>
  );
}
function Order({ side, id }: { side: MarketplaceOrderViewer; id: string }) {
  const path =
    side === 'operator'
      ? `/api/backoffice/marketplace/orders/${encodeURIComponent(id)}`
      : `/api/marketplace/orders/${encodeURIComponent(id)}`;
  const read = useJourneyRead<{ order: MarketplaceOrder }>(path);
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to={serviceListPath(side)}>
        {side === 'operator'
          ? 'Pedidos de serviços'
          : side === 'mentor'
            ? 'Meus atendimentos'
            : 'Meus serviços'}
      </Link>
      <h1>Pedido de serviço</h1>
      <ServiceSimulationNotice />
      {!read.data || read.error ? (
        <RequestState error={read.error} retry={read.retry} label="este pedido de serviço" />
      ) : (
        <OrderDetails order={read.data.order} path={path} reload={read.retry} />
      )}
    </section>
  );
}
function OrderDetails({
  order,
  path,
  reload,
}: {
  order: MarketplaceOrder;
  path: string;
  reload: () => void;
}) {
  const [value, setValue] = useState(order),
    [pending, setPending] = useState(false),
    busy = useRef(false);
  const [recordingGrants, setRecordingGrants] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState(''),
    [conflict, setConflict] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null),
    cancelKey = useCommandKey(),
    paymentKey = useRef<string | null>(null);
  const refreshSequence = useRef(0);
  const [serviceRefresh, setServiceRefresh] = useState(0);
  const isLesson = value.serviceType === 'private_lesson';
  const isProgram = value.serviceType === 'development_mentoring';
  const booking = value.booking;
  const cancellationNeedsReview = value.cancellationMode === 'operational';
  const cancellationIntent = JSON.stringify([value.id, value.revision, booking?.id, value.cancellationMode]);
  const refreshAfterServiceCommand = useCallback(async () => {
    const refreshId = ++refreshSequence.current;
    try {
      const result = await apiJson<{ order: MarketplaceOrder }>(path);
      if (refreshId === refreshSequence.current) {
        setValue((current) => (result.order.revision >= current.revision ? result.order : current));
        setServiceRefresh(revision => revision + 1);
      }
    } catch (cause) {
      if (refreshId === refreshSequence.current) setError(mentorError(cause));
    }
  }, [path]);
  async function simulate() {
    if (busy.current || !value.canSimulate) return;
    refreshSequence.current++;
    busy.current = true;
    setPending(true);
    setError(null);
    setNotice('');
    paymentKey.current ??= crypto.randomUUID();
    try {
      const result = await apiJson<{ order: MarketplaceOrder; replay: boolean; applied: boolean }>(
        `/api/marketplace/orders/${value.id}/simulate-payment`,
        { method: 'POST', body: { eventId: paymentKey.current } },
      );
      paymentKey.current = null;
      setValue(result.order);
      setConfirming(null);
      setNotice(
        result.order.status === 'awaiting_inputs'
          ? result.order.booking?.status === 'confirmed'
            ? isProgram
              ? 'Pagamento simulado aprovado. A mentoria e o primeiro encontro foram confirmados.'
              : 'Pagamento simulado aprovado. O horário da aula foi confirmado.'
            : 'Pagamento simulado aprovado. O pedido aguarda insumos; nenhum material foi compartilhado.'
          : result.order.status === 'cancelled'
            ? 'A simulação terminou com o pedido cancelado. Confira a situação do pagamento.'
            : 'Pagamento simulado ainda pendente. Você pode consultar este pedido novamente.',
      );
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  async function cancel() {
    if (busy.current || !value.canCancel || confirming !== cancellationIntent) return;
    const payload = {
      expectedRevision: value.revision,
      ...((isLesson || isProgram) && value.cancellationMode ? {
        expectedCancellationMode: value.cancellationMode, ...(booking ? { expectedBookingId: booking.id } : {}),
      } : {}),
    };
    refreshSequence.current++;
    busy.current = true;
    setPending(true);
    setError(null);
    setNotice('');
    setConflict(false);
    try {
      const result = await apiJson<{ order: MarketplaceOrder; replay: boolean; applied: boolean }>(
        `${path}/cancel`,
        { method: 'POST', body: { ...payload, clientKey: cancelKey.forPayload(payload) } },
      );
      cancelKey.acknowledged();
      setValue(result.order);
      setConfirming(null);
      setNotice(
        result.order.cancellationPending
          ? 'Solicitação de cancelamento enviada para a operação. O pedido e o pagamento aguardam uma decisão.'
          : result.order.paymentStatus === 'refunded'
            ? 'Pedido cancelado e reembolso integral registrado na simulação.'
            : 'Cancelamento registrado. Confira a situação do pedido.',
      );
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <>
      <section className="avulso-card service-order-status" aria-label="Situação do pedido">
        <h2>
          {value.status === 'awaiting_inputs' && (booking?.status === 'confirmed'
            || value.events.some((event) => event.kind === 'work_started'))
            ? 'Pagamento confirmado'
            : serviceOrderStates[value.status]}
        </h2>
        <p>
          Pagamento: <strong>{servicePaymentLabel(value)}</strong>.
        </p>
        <p>
          Serviço: {mentorServices[value.serviceType]} · Origem:{' '}
          {value.source.kind === 'offer' ? 'oferta direta' : 'proposta selecionada'}.
        </p>
        <p>Criado em {mentorDate(value.createdAt)}.</p>
        {value.refundedGrossCents > 0 && (
          <p>Valor devolvido na simulação {offerMoney(value.refundedGrossCents)}.</p>
        )}
        {booking && (
          <p>
            {booking.status === 'held' ? 'Horário reservado temporariamente' :
              booking.status === 'confirmed' ? (isProgram ? 'Primeiro encontro confirmado' : 'Encontro confirmado') : 'Horário deste pedido'}
            {' · '}<BookingTime slot={booking} />.
            {booking.status === 'expired' && <> A reserva expirou. Escolha outro horário na origem do pedido.</>}
          </p>
        )}
        {value.status === 'awaiting_payment' && (
          <p>
            Prazo de confirmação {booking?.holdExpiresAt
              ? bookingDate(booking.holdExpiresAt, booking.timeZone)
              : mentorDate(value.checkoutExpiresAt) + ' (horário de São Paulo)'}. Atualizar a página não renova o prazo.
          </p>
        )}
        {value.status === 'awaiting_inputs' && (
          <p>
            {isProgram && booking
              ? 'Acompanhe a agenda, o plano de desenvolvimento e os check-ins no programa abaixo.'
              : isLesson && booking
              ? 'Consulte no pedido as informações privadas do encontro e o andamento da aula.'
              : value.events.some((event) => event.kind === 'work_started')
              ? 'Acompanhe abaixo a avaliação e suas entregas. O pagamento e o andamento do atendimento são registrados separadamente.'
              : 'O pagamento não comprova entrega nem concede acesso a gravações. Escolha os materiais e confirme a autorização específica deste serviço.'}
          </p>
        )}
        {value.cancellationReason && <p>{serviceCancellationReasons[value.cancellationReason]}</p>}
        {isLesson && value.lessonCase && <p>Ocorrência da aula · {lessonCaseLabels[value.lessonCase.reason]}.</p>}
        {isProgram && value.programCase && <p>Ocorrência da mentoria · {programCaseLabels[value.programCase.reason]}.</p>}
        {value.cancellationPending && (
          <p>
            Há uma solicitação de cancelamento em análise pela operação. Ela não confirma reembolso nem
            encerra o pedido automaticamente.
          </p>
        )}
        {value.serviceCaseOpen && !value.cancellationPending && (
          <p>Há um caso em análise pela operação.</p>
        )}
        {value.serviceCaseOpen && value.viewer === 'operator' && (
          <Link to="/backoffice/marketplace/cases">Consultar casos de atendimento</Link>
        )}
        {value.cancellationReason === 'material_unavailable' && value.viewer === 'client' && (
          <Link to="/app/recordings">Preparar uma nova gravação</Link>
        )}
      </section>
      {notice && (
        <p role="status" className="request-notice">
          {notice}
        </p>
      )}
      <DevelopmentProgram order={value} orderChanged={refreshAfterServiceCommand} />
      <ServiceMaterials
        order={value}
        orderChanged={value.serviceType === 'human_review' ? refreshAfterServiceCommand : undefined}
        onRecordingGrants={value.serviceType === 'human_review' && value.viewer === 'client' ? setRecordingGrants : undefined}
      />
      <HumanReview order={value} orderChanged={refreshAfterServiceCommand} recordingGrants={recordingGrants} />
      <PrivateLesson order={value} orderChanged={refreshAfterServiceCommand} />
      {value.viewer === 'client' && value.contractedAt && value.documentState === 'available' &&
        <ServicePracticeReturn orderId={value.id} refreshRevision={serviceRefresh} />}
      {value.viewer !== 'operator' && value.contractedAt && value.documentState === 'available' &&
        <MarketplaceOrderReputation orderId={value.id} refreshRevision={serviceRefresh} />}
      <OrderConversation order={value} orderChanged={refreshAfterServiceCommand} />
      <OrderServiceCases order={value} orderChanged={refreshAfterServiceCommand} />
      <ServiceMoney finance={value.finance} />
      {value.documentState === 'available' && value.document ? (
        <OfferDocument document={value.document} availabilityNote="terms" />
      ) : (
        <p className="request-notice">
          O conteúdo comercial foi removido ou está indisponível para este acesso. O comprovante numérico foi
          preservado; a oferta atual não substitui este documento.
        </p>
      )}
      {!value.source.available && <p>O vínculo com a origem não está mais disponível.</p>}
      <MentorError error={error} />
      <div className="avulso-actions">
        {value.canSimulate && (
          <button className="button button-primary" disabled={pending} onClick={() => void simulate()}>
            Simular pagamento
          </button>
        )}
        {value.canCancel && !confirming && (
          <button
            className="button button-secondary"
            disabled={pending}
            onClick={() => setConfirming(cancellationIntent)}
          >
            {cancellationNeedsReview ? 'Solicitar cancelamento do serviço' : 'Cancelar pedido de serviço'}
          </button>
        )}
        <button className="button button-text" disabled={pending} onClick={reload}>
          Atualizar pedido de serviço
        </button>
      </div>
      {confirming && value.canCancel && (
        <section className="request-notice" aria-labelledby="service-cancel-title">
          <h2 id="service-cancel-title">Confirmar cancelamento</h2>
          <p>
            {cancellationNeedsReview
              ? isProgram
                ? 'A operação vai avaliar o cancelamento e os valores conforme as condições da mentoria.'
                : isLesson
                  ? 'O prazo de estorno integral terminou. A operação vai avaliar o cancelamento e os valores.'
                  : 'O trabalho já foi iniciado. Sua solicitação será enviada à operação para avaliar o cancelamento e os valores; não haverá reembolso automático por este comando.'
              : value.cancellationMode === 'full_refund'
                ? 'O cancelamento encerra este pedido e registra reembolso integral dos valores congelados na simulação.'
                : 'O cancelamento encerra este pedido. Um resultado tardio não deverá reativá-lo.'}{' '}
            A ação não apaga o comprovante.
          </p>
          {conflict && <p>O pedido mudou. Atualize o estado e confira novamente antes de cancelar.</p>}
          <div className="avulso-actions">
            <button
              className="button button-secondary"
              disabled={pending}
              onClick={() => setConfirming(null)}
            >
              Manter pedido
            </button>
            <button
              className="button button-primary"
              disabled={pending || conflict || confirming !== cancellationIntent}
              onClick={() => void cancel()}
            >
              {cancellationNeedsReview
                ? 'Enviar solicitação de cancelamento'
                : 'Confirmar cancelamento do serviço'}
            </button>
          </div>
        </section>
      )}
      <section className="avulso-card service-order-events">
        <h2>Histórico do pedido</h2>
        <ol>
          {value.events.map((event, index) => (
            <li key={`${event.kind}:${event.createdAt}:${index}`}>
              <strong>
                {event.kind === 'created'
                  ? 'Pedido criado'
                  : event.kind === 'activated'
                    ? 'Contrato ativado na simulação'
                    : event.kind === 'work_started'
                      ? 'Trabalho do mentor iniciado'
                      : event.kind === 'cancellation_requested'
                        ? 'Cancelamento solicitado à operação'
                        : 'Pedido cancelado'}
              </strong>
              <span>
                {mentorDate(event.createdAt)} · {serviceOrderStates[event.status]}
              </span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}
