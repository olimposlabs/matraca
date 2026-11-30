import { useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type {
  MarketplaceOrder,
  MarketplaceOrderPage,
  MarketplaceOrderViewer,
} from '../server/marketplace-order-contract';
import { ApiError, apiJson } from './api';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { Pagination } from './mentor-offers';
import { OfferDocument, offerMoney } from './offer-content';
import { useCommandKey } from './proposal-conversation';
import { ServiceMaterials } from './service-materials';
import { HumanReview } from './human-review';
import {
  ServiceArea,
  ServiceMoney,
  ServiceSimulationNotice,
  ServiceHistoryLinks,
  serviceCancellationReasons,
  serviceListPath,
  serviceOrderStates,
  servicePaymentStates,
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
  const path =
    side === 'operator' ? '/api/backoffice/marketplace/orders' : `/api/marketplace/me/orders?side=${side}`;
  const read = useJourneyRead<MarketplaceOrderPage>(
    `${path}${path.includes('?') ? '&' : '?'}page=${page}&pageSize=20`,
  );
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
                  {servicePaymentStates[order.paymentStatus].toLocaleLowerCase('pt-BR')}
                </p>
                <p className="offer-price">{offerMoney(order.finance.grossCents)}</p>
                <p>Criado em {mentorDate(order.createdAt)}.</p>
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
            change={(next) => setParams({ page: String(next) })}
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
  const [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState(''),
    [conflict, setConflict] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null),
    cancelKey = useCommandKey(),
    paymentKey = useRef<string | null>(null);
  const cancellationNeedsReview =
    value.viewer !== 'mentor' && value.events.some((event) => event.kind === 'work_started');
  async function refreshAfterServiceCommand() {
    try {
      const result = await apiJson<{ order: MarketplaceOrder }>(path);
      setValue((current) => (result.order.revision >= current.revision ? result.order : current));
    } catch (cause) {
      setError(mentorError(cause));
    }
  }
  async function simulate() {
    if (busy.current || !value.canSimulate) return;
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
          ? 'Pagamento simulado aprovado. O pedido aguarda insumos; nenhum material foi compartilhado.'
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
    if (busy.current || !value.canCancel || confirming !== `${value.id}:${value.revision}`) return;
    const payload = { expectedRevision: value.revision };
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
          {value.status === 'awaiting_inputs' && value.events.some((event) => event.kind === 'work_started')
            ? 'Pagamento confirmado'
            : serviceOrderStates[value.status]}
        </h2>
        <p>
          Pagamento: <strong>{servicePaymentStates[value.paymentStatus]}</strong>.
        </p>
        <p>
          Serviço: {mentorServices[value.serviceType]} · Origem:{' '}
          {value.source.kind === 'offer' ? 'oferta direta' : 'proposta selecionada'}.
        </p>
        <p>Criado em {mentorDate(value.createdAt)}.</p>
        {value.status === 'awaiting_payment' && (
          <p>
            Prazo de confirmação: {mentorDate(value.checkoutExpiresAt)} (horário de São Paulo). Atualizar a
            página não renova o prazo.
          </p>
        )}
        {value.status === 'awaiting_inputs' && (
          <p>
            {value.events.some((event) => event.kind === 'work_started')
              ? 'Acompanhe abaixo a avaliação e suas entregas. O pagamento e o andamento do atendimento são registrados separadamente.'
              : 'O pagamento não comprova entrega nem concede acesso a gravações. Escolha os materiais e confirme a autorização específica deste serviço.'}
          </p>
        )}
        {value.cancellationReason && <p>{serviceCancellationReasons[value.cancellationReason]}</p>}
        {value.cancellationPending && (
          <p>
            Há uma solicitação de cancelamento em análise pela operação. Ela não confirma reembolso nem
            encerra o pedido automaticamente.
          </p>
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
      <ServiceMaterials
        order={value}
        orderChanged={
          value.serviceType === 'human_review' ? () => void refreshAfterServiceCommand() : undefined
        }
      />
      <HumanReview order={value} orderChanged={() => void refreshAfterServiceCommand()} />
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
            onClick={() => setConfirming(`${value.id}:${value.revision}`)}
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
              ? 'O trabalho já foi iniciado. Sua solicitação será enviada à operação para avaliar o cancelamento e os valores; não haverá reembolso automático por este comando.'
              : value.paymentStatus === 'approved'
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
              disabled={pending || conflict || confirming !== `${value.id}:${value.revision}`}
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
