import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract';
import { ApiError, apiJson } from './api';
import { ClientArea, RequestState } from './avulso-journey';
import { useAuth } from './auth';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { OfferDocument } from './offer-content';
import { useCommandKey } from './proposal-conversation';
import { checkoutSourceFromQuery, ServiceMoney, ServiceSimulationNotice } from './service-shared';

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
  const [preview, setPreview] = useState<CheckoutPreview | null>(null),
    [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0),
    [pending, setPending] = useState(false),
    [conflict, setConflict] = useState(false);
  const [confirmed, setConfirmed] = useState<string | null>(null),
    key = useCommandKey(),
    navigate = useNavigate();
  const heading = useRef<HTMLHeadingElement>(null),
    busy = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setPreview(null);
    setError(null);
    setConfirmed(null);
    setConflict(false);
    void apiJson<CheckoutPreview>(`${path}/preview`, {
      method: 'POST',
      body: { source },
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) setPreview(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(mentorError(cause));
      });
    return () => controller.abort();
  }, [source, refresh]);
  useEffect(() => {
    if (preview) heading.current?.focus();
  }, [preview]);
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
      {!preview ? (
        <>
          <RequestState
            error={error}
            retry={() => setRefresh((value) => value + 1)}
            label="as condições de contratação"
          />
          {error && (
            <Link className="button button-secondary" to="/app/recordings">
              Preparar uma gravação
            </Link>
          )}
        </>
      ) : (
        <>
          <p>
            Mentor: <strong>{preview.mentorLabel}</strong>.
          </p>
          {preview.document.serviceType === 'human_review' && (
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
          <OfferDocument document={preview.document} availabilityNote="terms" />
          <ServiceMoney finance={preview.finance} />
          <p className="request-notice">
            {preview.checkoutExpiresAt
              ? `Esta escolha pode ser confirmada até ${mentorDate(preview.checkoutExpiresAt)} (horário de São Paulo).`
              : 'Ao criar o pedido, você terá até 15 minutos para concluir o pagamento simulado.'}{' '}
            O prazo não reserva agenda nem libera materiais.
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
                checked={confirmed === preview.previewFingerprint}
                disabled={pending || conflict}
                onChange={(event) => setConfirmed(event.target.checked ? preview.previewFingerprint : null)}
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
                disabled={pending || conflict || confirmed !== preview.previewFingerprint}
              >
                Criar pedido simulado
              </button>
              <button
                className="button button-secondary"
                type="button"
                disabled={pending}
                onClick={() => setRefresh((value) => value + 1)}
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
