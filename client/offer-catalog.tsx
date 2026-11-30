import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { OfferCatalogPage as CatalogResponse, PublicOffer } from '../server/mentor-offer-catalog';
import { OFFER_LIMITS } from '../server/mentor-offer-schema';
import { useAuth } from './auth';
import { checkoutPath } from './service-shared';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorFormats, mentorServices } from './mentor-shared';
import {
  OfferAvailabilityNote,
  OfferDocument,
  OfferRealm,
  offerCents,
  offerDate,
  offerMoney,
  offerPriceInput,
} from './offer-content';
import { Pagination } from './mentor-offers';

function catalogParams(input: URLSearchParams) {
  const result = new URLSearchParams();
  const textLimits = { q: 100, specialty: 80, language: 40 };
  for (const [key, limit] of Object.entries(textLimits)) {
    const value = input.get(key)?.trim().slice(0, limit);
    if (value) result.set(key, value);
  }
  const service = input.get('service') ?? '',
    format = input.get('format') ?? '',
    sort = input.get('sort') ?? '';
  if (Object.hasOwn(mentorServices, service)) result.set('service', service);
  if (Object.hasOwn(mentorFormats, format)) result.set('format', format);
  if (['recent', 'price_asc', 'price_desc'].includes(sort)) result.set('sort', sort);
  const mentor = input.get('mentorId');
  if (mentor && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(mentor))
    result.set('mentorId', mentor);
  for (const [key, min, max] of [
    ['minPriceCents', 0, OFFER_LIMITS.priceCents.max],
    ['maxPriceCents', 0, OFFER_LIMITS.priceCents.max],
    ['page', 1, 1000],
    ['pageSize', 1, 50],
    ['maxDeliveryHours', 1, 168],
  ] as const) {
    const value = input.get(key);
    if (
      value &&
      /^\d+$/.test(value) &&
      Number(value) >= min &&
      Number(value) <= max &&
      (key !== 'maxDeliveryHours' || !service || service === 'human_review')
    )
      result.set(key, String(Number(value)));
  }
  const date = input.get('availableBy');
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) result.set('availableBy', date);
  return result;
}
export function OfferCatalogPage() {
  return (
    <OfferRealm>
      <Catalog />
    </OfferRealm>
  );
}
function Catalog() {
  const [params, setParams] = useSearchParams();
  const { user } = useAuth();
  const query = catalogParams(params),
    queryText = query.toString();
  const request = useJourneyRead<CatalogResponse>(`/api/marketplace/offers?${queryText}`);
  const resultHeading = useRef<HTMLHeadingElement>(null),
    submitted = useRef(false);
  useEffect(() => {
    if (request.data && submitted.current) {
      resultHeading.current?.focus();
      submitted.current = false;
    }
  }, [request.data]);
  function update(next: URLSearchParams) {
    submitted.current = true;
    setParams(next);
  }
  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div>
          <span className="eyebrow">AJUDA HUMANA PARA SUA FALA</span>
          <h1>Serviços dos mentores</h1>
          <p>Conheça o escopo e as condições de cada serviço. A contratação ainda não está aberta.</p>
        </div>
        <Link to="/mentors">Conhecer os perfis</Link>
      </header>
      <div className="offer-layout">
        <CatalogFilters key={queryText} params={query} apply={update} />
        <div>
          <h2 ref={resultHeading} tabIndex={-1}>
            Ofertas encontradas
          </h2>
          {!request.data || request.error ? (
            <RequestState error={request.error} retry={request.retry} label="as ofertas" />
          ) : (
            <>
              <p className="offer-results-count" role="status">
                {request.data.offers.length}{' '}
                {request.data.offers.length === 1 ? 'oferta nesta página' : 'ofertas nesta página'}
              </p>
              <div className="offer-list">
                {request.data.offers.length ? (
                  request.data.offers.map((offer) => <OfferCard key={offer.id} offer={offer} />)
                ) : (
                  <div className="avulso-card">
                    <h3>Nenhuma oferta corresponde aos filtros.</h3>
                    <p>
                      Amplie a busca ou conheça os perfis aprovados. Datas não informadas ficam fora do filtro
                      de disponibilidade.
                    </p>
                    <div className="avulso-actions">
                      <button
                        className="button button-secondary"
                        onClick={() => update(new URLSearchParams())}
                      >
                        Limpar filtros
                      </button>
                      <Link to="/mentors">Conhecer os perfis</Link>
                      {user?.roles.includes('student') && (
                        <Link to="/app/requests/new">Criar pedido de ajuda</Link>
                      )}
                      {!user && <Link to="/register/client?intent=find_mentor">Criar conta de cliente</Link>}
                    </div>
                  </div>
                )}
              </div>
              <Pagination
                page={request.data.page}
                hasMore={request.data.hasMore}
                label="Páginas do catálogo"
                change={(page) => {
                  const next = new URLSearchParams(query);
                  next.set('page', String(page));
                  update(next);
                }}
              />
            </>
          )}
          <OfferAvailabilityNote />
        </div>
      </div>
    </section>
  );
}
function CatalogFilters({
  params,
  apply,
}: {
  params: URLSearchParams;
  apply: (params: URLSearchParams) => void;
}) {
  const [service, setService] = useState(params.get('service') ?? '');
  const [error, setError] = useState<string | null>(null);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const values = new FormData(event.currentTarget),
      next = new URLSearchParams();
    for (const key of [
      'service',
      'q',
      'specialty',
      'language',
      'format',
      'availableBy',
      'maxDeliveryHours',
      'sort',
    ]) {
      const value = String(values.get(key) ?? '').trim();
      if (value) next.set(key, value);
    }
    const min = String(values.get('minPrice') ?? '').trim(),
      max = String(values.get('maxPrice') ?? '').trim();
    const minCents = min ? offerCents(min) : null,
      maxCents = max ? offerCents(max) : null;
    if (
      (min && (minCents === null || minCents > OFFER_LIMITS.priceCents.max)) ||
      (max && (maxCents === null || maxCents > OFFER_LIMITS.priceCents.max)) ||
      (minCents !== null && maxCents !== null && minCents > maxCents)
    ) {
      setError(
        'Confira os preços em reais, com até duas casas decimais. O mínimo não pode superar o máximo.',
      );
      return;
    }
    if (minCents !== null) next.set('minPriceCents', String(minCents));
    if (maxCents !== null) next.set('maxPriceCents', String(maxCents));
    for (const key of ['mentorId', 'pageSize']) if (params.has(key)) next.set(key, params.get(key)!);
    apply(next);
  }
  return (
    <aside className="avulso-card">
      <form className="offer-filter" onSubmit={submit}>
        <h2>Filtrar serviços</h2>
        {params.has('mentorId') && (
          <p>Mostrando serviços do perfil escolhido. Limpe os filtros para ver todos os mentores.</p>
        )}
        <label>
          Buscar serviço
          <input name="q" maxLength={100} defaultValue={params.get('q') ?? ''} />
        </label>
        <label>
          Serviço
          <select
            aria-label="Serviço"
            name="service"
            value={service}
            onChange={(event) => setService(event.target.value)}
          >
            <option value="">Todos os serviços</option>
            {Object.entries(mentorServices).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Especialidade
          <input name="specialty" maxLength={80} defaultValue={params.get('specialty') ?? ''} />
        </label>
        <label>
          Idioma
          <input name="language" maxLength={40} defaultValue={params.get('language') ?? ''} />
        </label>
        <label>
          Formato
          <select aria-label="Formato" name="format" defaultValue={params.get('format') ?? ''}>
            <option value="">Todos os formatos</option>
            {Object.entries(mentorFormats).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Preço mínimo em reais
          <input
            name="minPrice"
            inputMode="decimal"
            defaultValue={
              params.has('minPriceCents') ? offerPriceInput(Number(params.get('minPriceCents'))) : ''
            }
          />
        </label>
        <label>
          Preço máximo em reais
          <input
            name="maxPrice"
            inputMode="decimal"
            defaultValue={
              params.has('maxPriceCents') ? offerPriceInput(Number(params.get('maxPriceCents'))) : ''
            }
          />
        </label>
        <label>
          Disponibilidade declarada até
          <input
            aria-label="Disponibilidade declarada até"
            name="availableBy"
            type="date"
            defaultValue={params.get('availableBy') ?? ''}
          />
          <small>Não confirma vaga ou horário.</small>
        </label>
        <label>
          Prazo máximo em horas
          <input
            aria-label="Prazo máximo em horas"
            name="maxDeliveryHours"
            type="number"
            min={1}
            max={168}
            step={1}
            disabled={service !== 'human_review'}
            defaultValue={params.get('maxDeliveryHours') ?? ''}
          />
          <small>Disponível para avaliação humana.</small>
        </label>
        <label>
          Ordenar por
          <select aria-label="Ordenar por" name="sort" defaultValue={params.get('sort') ?? 'recent'}>
            <option value="recent">Publicação mais recente</option>
            <option value="price_asc">Menor preço</option>
            <option value="price_desc">Maior preço</option>
          </select>
        </label>
        <MentorError error={error} />
        <button className="button button-primary" type="submit">
          Filtrar
        </button>
        <button className="button button-text" type="button" onClick={() => apply(new URLSearchParams())}>
          Limpar filtros
        </button>
      </form>
    </aside>
  );
}
function OfferMentor({ offer }: { offer: PublicOffer }) {
  return (
    <Link className="offer-mentor-link" to={`/mentors/${offer.mentor.mentorId}`}>
      {offer.mentor.avatarUrl && <img src={offer.mentor.avatarUrl} alt="" />}
      <span>{offer.mentor.displayName}</span>
    </Link>
  );
}
function OfferCard({ offer }: { offer: PublicOffer }) {
  const document = offer.document;
  return (
    <article className="avulso-card offer-card">
      <span className="eyebrow">{mentorServices[document.serviceType]}</span>
      <div className="offer-card-heading">
        <h3>
          <Link to={`/offers/${offer.id}`}>{document.title}</Link>
        </h3>
        <p className="offer-price">{offerMoney(document.priceCents)}</p>
      </div>
      <OfferMentor offer={offer} />
      <p>
        {document.language} · {mentorFormats[document.format]}
      </p>
      <p>
        {document.serviceType === 'private_lesson'
          ? `1 aula de ${document.details.durationMinutes} minutos`
          : document.serviceType === 'human_review'
            ? `1 arquivo de até ${document.details.maxRecordingSeconds} segundos · ${document.details.deliveryHours} horas para entrega`
            : `${document.details.durationWeeks} semanas · ${document.details.meetingCount} encontros`}
      </p>
      <p>
        Disponibilidade declarada:{' '}
        {document.availableFrom ? `a partir de ${offerDate(document.availableFrom)}` : 'a combinar'}.
      </p>
      <Link
        className="button button-text"
        to={`/offers/${offer.id}`}
        aria-label={`Ver condições de ${document.title}`}
      >
        Ver condições
      </Link>
    </article>
  );
}
export function PublicOfferPage() {
  return (
    <OfferRealm>
      <OfferDetail />
    </OfferRealm>
  );
}
function OfferDetail() {
  const { id } = useParams();
  const { user } = useAuth();
  const request = useJourneyRead<{ offer: PublicOffer }>(
    `/api/marketplace/offers/${encodeURIComponent(id ?? '')}`,
  );
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to="/offers">
        Todos os serviços
      </Link>
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="esta oferta" />
      ) : (
        <>
          <OfferMentor offer={request.data.offer} />
          <OfferDocument
            document={request.data.offer.document}
            heading="h1"
            availabilityNote={request.data.offer.canContract ? 'terms' : 'closed'}
          />
          <p className="avulso-muted">Versão publicada {request.data.offer.version}.</p>
          {request.data.offer.canContract &&
            (user?.roles.includes('student') ? (
              <Link
                className="button button-primary"
                to={checkoutPath({
                  kind: 'offer',
                  offerId: request.data.offer.id,
                  offerVersion: request.data.offer.version,
                })}
              >
                Revisar contratação
              </Link>
            ) : user?.roles.includes('mentor') ? (
              <Link className="button button-primary" to="/account/profiles?enable=client">
                Ativar meu perfil de cliente
              </Link>
            ) : !user ? (
              <Link className="button button-primary" to="/login?intent=find_mentor">
                Entrar como cliente para continuar
              </Link>
            ) : (
              <p>Este serviço pode ser contratado por uma conta com perfil de cliente.</p>
            ))}
        </>
      )}
    </section>
  );
}
