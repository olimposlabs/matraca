import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type {
  CheckoutSource,
  MarketplaceOrder,
  MarketplaceOrderViewer,
  MoneySnapshot,
  OrderCancellationReason,
  OrderStatus,
  PaymentStatus,
} from '../server/marketplace-order-contract';
import { checkoutSourceSchema } from '../server/marketplace-order-contract';
import { AuthenticatedArea, useAuth } from './auth';
import type { MarketplaceService } from '../server/marketplace-access';
import { RequestState, useJourneyRead } from './avulso-journey';
import { OfferRealm, offerMoney } from './offer-content';
import './service-orders.css';

export const serviceOrderStates: Record<OrderStatus, string> = {
  awaiting_payment: 'Aguardando pagamento simulado',
  awaiting_inputs: 'Aguardando insumos',
  cancelled: 'Cancelado',
};
export const servicePaymentStates: Record<PaymentStatus, string> = {
  pending: 'Pendente',
  approved: 'Aprovado na simulação',
  declined: 'Recusado',
  cancelled: 'Cancelado',
  refunded: 'Reembolsado na simulação',
};
export function servicePaymentLabel(order: Pick<MarketplaceOrder, 'paymentStatus' | 'refundedGrossCents' | 'finance'>) {
  return order.refundedGrossCents > 0 && order.refundedGrossCents < order.finance.grossCents
    ? 'Parcialmente reembolsado na simulação' : servicePaymentStates[order.paymentStatus];
}
export const serviceCancellationReasons: Record<OrderCancellationReason, string> = {
  client_cancelled: 'Cancelado pelo cliente.',
  mentor_cancelled: 'Cancelado pelo mentor.',
  operator_cancelled: 'Cancelado pela operação.',
  payment_declined: 'O pagamento simulado foi recusado.',
  payment_cancelled: 'O pagamento simulado foi cancelado.',
  checkout_expired: 'O prazo de confirmação terminou.',
  selection_unavailable: 'A seleção desta proposta não está mais disponível.',
  mentor_ineligible: 'O mentor não estava elegível para continuar.',
  pair_blocked: 'A interação entre as partes ficou indisponível.',
  service_unavailable: 'A contratação deste serviço não estava disponível.',
  privacy_removed: 'O pedido foi encerrado por remoção de conteúdo ou conta.',
  material_unavailable: 'Nenhuma gravação compatível permaneceu disponível para este serviço.',
  booking_unavailable: 'A reserva do horário deixou de estar disponível antes do pagamento.',
};
export const serviceListPath = (viewer: MarketplaceOrderViewer) =>
  viewer === 'operator'
    ? '/backoffice/marketplace/orders'
    : viewer === 'mentor'
      ? '/mentor/services'
      : '/app/services';
export function checkoutPath(source: CheckoutSource) {
  return `/app/service-checkout?${new URLSearchParams(Object.entries(source).map(([key, value]) => [key, String(value)]))}`;
}
export function checkoutSourceFromQuery(params: URLSearchParams): CheckoutSource | null {
  const values: Record<string, unknown> = {};
  for (const [key, value] of params) {
    if (Object.hasOwn(values, key)) return null;
    values[key] =
      ['offerVersion', 'proposalVersion', 'requestRevision'].includes(key) && /^\d{1,10}$/u.test(value)
        ? Number(value)
        : value;
  }
  const result = checkoutSourceSchema.safeParse(values);
  return result.success ? result.data : null;
}
/** Historical receipts are available to an active Matraca account even after a role is removed. */
export function ServiceArea({ children, operator = false }: { children: ReactNode; operator?: boolean }) {
  const { org, user } = useAuth();
  return (
    <AuthenticatedArea area={operator ? 'backoffice' : 'student'}>
      {operator ? (
        <div key={`${org?.id}:${user?.id}`}>{children}</div>
      ) : (
        <OfferRealm>
          <div key={`${org?.id}:${user?.id}`}>{children}</div>
        </OfferRealm>
      )}
    </AuthenticatedArea>
  );
}
export function ServiceSimulationNotice() {
  return (
    <p className="service-simulation" role="note">
      <strong>Simulação local.</strong> Não há cobrança ou repasse de dinheiro real. Créditos de IA não são
      movimentados.
    </p>
  );
}
export function ServiceMoney({ finance }: { finance: MoneySnapshot }) {
  return (
    <section className="avulso-card service-money" aria-labelledby="service-money-title">
      <h2 id="service-money-title">Valores congelados do serviço</h2>
      <dl className="service-facts">
        <div>
          <dt>Total do serviço</dt>
          <dd>{offerMoney(finance.grossCents)}</dd>
        </div>
        <div>
          <dt>Taxa da plataforma na simulação</dt>
          <dd>
            {offerMoney(finance.commissionCents)} · {(finance.commissionBps / 100).toLocaleString('pt-BR')}%
          </dd>
        </div>
        <div>
          <dt>Valor do mentor na simulação</dt>
          <dd>{offerMoney(finance.mentorCents)}</dd>
        </div>
      </dl>
      <p>
        Política financeira: {finance.policyVersion}. Os valores ficam separados do saldo de créditos de IA.
      </p>
    </section>
  );
}
export function ServiceHistoryLinks() {
  return (
    <div className="avulso-actions">
      <Link to="/app/services">Meus serviços</Link>
      <Link to="/mentor/services">Meus atendimentos</Link>
    </div>
  );
}
export function SelectionCheckoutLink({
  source,
  serviceType,
}: {
  source: CheckoutSource;
  serviceType: MarketplaceService;
}) {
  const request = useJourneyRead<{ services: Record<MarketplaceService, boolean> }>(
    '/api/marketplace/capabilities',
  );
  if (!request.data || request.error)
    return (
      <RequestState error={request.error} retry={request.retry} label="a disponibilidade deste serviço" />
    );
  return request.data.services[serviceType] ? (
    <Link className="button button-primary" to={checkoutPath(source)}>
      Revisar contratação
    </Link>
  ) : (
    <p>Contratação deste serviço ainda indisponível.</p>
  );
}
