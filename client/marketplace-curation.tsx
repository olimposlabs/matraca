import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  marketplaceCurationKinds, marketplaceCurationReasons, type MarketplaceCurationHistory, type MarketplaceCurationItem,
  type MarketplaceCurationKind, type MarketplaceCurationPage, type MarketplaceCurationReason, type MarketplaceCurationResult,
} from '../server/marketplace-curation-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea, useAuth } from './auth';
import { RequestState, useVisibleJourneyRead } from './avulso-journey';
import { Pagination } from './mentor-offers';
import { mentorDate } from './mentor-shared';
import { useCommandKey } from './proposal-conversation';
import './marketplace-finance.css';

const endpoint = '/api/backoffice/marketplace/curation';
const kindLabels: Record<MarketplaceCurationKind, string> = { profile: 'Perfis', offer: 'Ofertas', request: 'Demandas' };
export const curationReasonLabels: Record<MarketplaceCurationReason, string> = {
  policy_violation: 'Descumprimento de política',
  inaccurate_information: 'Informações incorretas',
  temporary_review: 'Análise temporária',
  review_completed: 'Análise concluída',
  correction_verified: 'Correção verificada',
};
const statusLabels: Record<string, string> = {
  approved: 'Perfil aprovado',
  suspended: 'Perfil suspenso',
  draft: 'Rascunho',
  pending: 'Em análise',
  rejected: 'Perfil devolvido',
  published: 'Oferta publicada',
  archived: 'Oferta arquivada',
  open: 'Demanda aberta',
  paused: 'Publicação pausada',
  selection_reserved: 'Seleção temporária',
  contracted: 'Demanda contratada',
  expired: 'Demanda vencida',
  cancelled: 'Demanda cancelada',
};
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function pageNumber(value: string | null) {
  const n = Number(value ?? 1);
  return Number.isSafeInteger(n) && n >= 1 && n <= 1000 ? n : 1;
}
function curationPath(params: URLSearchParams) {
  return `/backoffice/marketplace/curation?${params.toString()}`;
}

export function MarketplaceCuration() {
  const { org, user } = useAuth();
  return <AuthenticatedArea area="backoffice"><CurationQueue key={`${org?.id}:${user?.id}`} /></AuthenticatedArea>;
}

function CurationQueue() {
  const [params, setParams] = useSearchParams();
  const kindValue = params.get('kind');
  const kind = marketplaceCurationKinds.find(value => value === kindValue) ?? 'profile';
  const q = params.get('q')?.slice(0, 100) ?? '';
  const visibilityValue = params.get('visibility');
  const visibility = visibilityValue === 'hidden' || visibilityValue === 'available' ? visibilityValue : 'all';
  const selectedId = params.get('target');
  const selected = selectedId && idPattern.test(selectedId) ? selectedId : null;
  const page = pageNumber(params.get('page'));
  const historyPage = pageNumber(params.get('history'));
  const filter = new URLSearchParams({ kind, visibility, page: String(page), ...(q ? { q } : {}) });
  const read = useVisibleJourneyRead<MarketplaceCurationPage>(`${endpoint}?${filter.toString()}`);
  const queueParams = new URLSearchParams(filter);

  function updateFilter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setParams({
      kind: String(fields.get('kind')),
      visibility: String(fields.get('visibility')),
      q: String(fields.get('q')).trim(),
    });
  }

  return <section className="avulso-page container">
    <h1>Curadoria do marketplace</h1>
    <form className="service-order-filters" key={`${kind}:${visibility}:${q}`} onSubmit={updateFilter}>
      <label>
        Tipo de publicação
        <select name="kind" defaultValue={kind}>
          {marketplaceCurationKinds.map(value => <option value={value} key={value}>{kindLabels[value]}</option>)}
        </select>
      </label>
      <label>
        Estado de curadoria
        <select name="visibility" defaultValue={visibility}>
          <option value="all">Todos</option>
          <option value="hidden">Ocultados</option>
          <option value="available">Sem ocultação</option>
        </select>
      </label>
      <label>
        Título ou identificador
        <input name="q" type="search" maxLength={100} defaultValue={q} />
      </label>
      <button className="button button-primary" type="submit">Buscar</button>
    </form>
    {selected && <CurationDetail key={`${kind}:${selected}`} kind={kind} id={selected} page={historyPage}
      closePath={curationPath(queueParams)} changePage={number => {
        setParams({ ...Object.fromEntries(queueParams), target: selected, history: String(number) });
      }} refreshQueue={read.retry} />}
    {!read.data || read.error ? <RequestState error={read.error} retry={read.retry} label="as publicações" /> : <>
      {read.data.items.length === 0 && <p>Nenhuma publicação corresponde a estes filtros.</p>}
      <ul className="service-case-list">
        {read.data.items.map(item => <li className="avulso-card" key={item.id}>
          <h2>{item.title}</h2>
          <CurationStatus item={item} />
          <Link className="button button-secondary" to={curationPath(new URLSearchParams({
            ...Object.fromEntries(queueParams), target: item.id,
          }))}>Revisar publicação<span className="sr-only"> {item.title}</span></Link>
        </li>)}
      </ul>
      <Pagination page={page} hasMore={read.data.hasMore} change={number => {
        const next = new URLSearchParams(params);
        next.set('page', String(number));
        setParams(next);
      }} label="Páginas da curadoria" />
    </>}
  </section>;
}

function CurationStatus({ item }: { item: MarketplaceCurationItem }) {
  const { curation } = item;
  return <p>{statusLabels[item.status] ?? 'Publicação indisponível'} · {curation.hidden ? 'Ocultada pela operação' : 'Sem ocultação'}
    {curation.reasonCode && <> · {curationReasonLabels[curation.reasonCode]}</>}
  </p>;
}

function CurationDetail({ kind, id, page, closePath, changePage, refreshQueue }: {
  kind: MarketplaceCurationKind;
  id: string;
  page: number;
  closePath: string;
  changePage: (page: number) => void;
  refreshQueue: () => void;
}) {
  const target = `${endpoint}/${kind}/${id}`;
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  const read = useVisibleJourneyRead<MarketplaceCurationHistory>(`${target}?page=${page}`);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const key = useCommandKey();
  const item = read.data?.item;
  const publication = read.data?.publication;
  const action = item?.curation.hidden ? 'restore' : 'hide';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!item || !publication || pending) return;
    const reasonCode = new FormData(event.currentTarget).get('reasonCode');
    if (!reasonCode) return;
    const intent = { action, reasonCode, expectedRevision: item.curation.revision, expectedPublicationVersion: publication.version };
    setPending(true);
    setError(null);
    setNotice('');
    try {
      await apiJson<MarketplaceCurationResult>(target, { method: 'POST', body: { ...intent, clientKey: key.forPayload(intent) } });
      key.acknowledged();
      setNotice(action === 'hide' ? 'Ocultação registrada.' : 'Restauração registrada.');
      if (page !== 1) changePage(1);
      else read.retry();
      refreshQueue();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Não foi possível registrar a decisão.');
      if (cause instanceof ApiError && cause.status === 409) {
        read.retry();
        refreshQueue();
      }
    } finally {
      setPending(false);
    }
  }

  return <article ref={panel} tabIndex={-1} className="avulso-card service-case-panel" aria-labelledby="marketplace-curation-detail">
    <header className="avulso-heading">
      <h2 id="marketplace-curation-detail">{item?.title ?? 'Decisão de curadoria'}</h2>
      <Link className="button button-text" to={closePath}>Fechar decisão</Link>
    </header>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!read.data || read.error || !item || !publication ? <RequestState error={read.error} retry={read.retry} label="o histórico de curadoria" /> : <>
      <CurationStatus item={item} />
      <h3>Publicação · versão {publication.version}</h3>
      <p>{publication.summary || 'Sem descrição publicada.'}</p>
      {read.data.canChange && <form className="service-order-filters" key={`${item.curation.revision}:${publication.version}:${action}`} onSubmit={submit}>
        <label>
          Motivo da decisão
          <select aria-label="Motivo da decisão" name="reasonCode" defaultValue="" required disabled={pending}>
            <option value="" disabled>Selecione um motivo</option>
            {marketplaceCurationReasons[action].map(reason => <option key={reason} value={reason}>{curationReasonLabels[reason]}</option>)}
          </select>
        </label>
        <button type="submit" className="button button-primary" disabled={pending}>
          {pending ? 'Registrando…' : action === 'hide' ? 'Ocultar publicação' : 'Restaurar publicação'}
        </button>
      </form>}
      <h3>Histórico de decisões</h3>
      {!read.data.decisions.length && <p>Nenhuma decisão registrada.</p>}
      <ol className="service-case-timeline">
        {read.data.decisions.map(entry => <li key={entry.revision}>
          <strong>{entry.action === 'hide' ? 'Ocultação' : 'Restauração'}</strong> · {curationReasonLabels[entry.reasonCode]}
          <time dateTime={entry.decidedAt}>{mentorDate(entry.decidedAt)}</time>
          <small>Versão {entry.publicationVersion} · Operador {entry.actorId}</small>
        </li>)}
      </ol>
      <Pagination page={page} hasMore={read.data.hasMore} change={changePage} label="Páginas do histórico de curadoria" />
    </>}
  </article>;
}
