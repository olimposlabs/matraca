import { useState, type FormEvent } from 'react';
import type { AvulsoFunnel, AvulsoFunnelRow, AvulsoFunnelStage, AvulsoMetricOrigin } from '../server/avulso-funnel';
import { RequestState, useJourneyRead } from './avulso-journey';
import { mentorServices } from './mentor-shared';
import './avulso-funnel.css';

const origins: Record<AvulsoMetricOrigin, string> = {
  observed: 'Uso observado', synthetic: 'Dados sintéticos', unknown: 'Origem indeterminada',
};
const practice: [AvulsoFunnelStage, string, AvulsoFunnelRow['provider']?][] = [
  ['onboarding_completed', 'Preparações concluídas'],
  ['recording_saved', 'Gravações salvas'],
  ['task_completed', 'Tarefas de prática concluídas'],
  ['evaluation_requested', 'Avaliações simuladas solicitadas', 'mock'],
  ['evaluation_completed', 'Avaliações simuladas concluídas', 'mock'],
  ['evaluation_requested', 'Avaliações OpenAI solicitadas', 'openai'],
  ['evaluation_completed', 'Avaliações OpenAI concluídas', 'openai'],
  ['openai_call', 'Chamadas à OpenAI registradas', 'openai'],
];
const services: [AvulsoFunnelStage, string][] = [
  ['request_published', 'Demandas publicadas'],
  ['proposal_selected', 'Propostas com seleção reservada'],
  ['checkout_started', 'Compras iniciadas'],
  ['checkout_paid', 'Pedidos com pagamento aprovado'],
  ['meeting_confirmed', 'Encontros confirmados'],
  ['service_delivered', 'Serviços entregues'],
  ['service_accepted', 'Entregas aceitas pelo cliente'],
];
const number = new Intl.NumberFormat('pt-BR');
const days = (date: string) => date.split('-').reverse().join('/');

function count(rows: AvulsoFunnelRow[], stage: AvulsoFunnelStage, provider?: AvulsoFunnelRow['provider']) {
  return rows.reduce((total, row) => row.stage === stage && (provider === undefined || row.provider === provider)
    ? total + row.count : total, 0);
}

function amount(rows: AvulsoFunnelRow[], stage: AvulsoFunnelStage) {
  return rows.reduce((total, row) => row.stage === stage && row.amountCents !== null ? total + BigInt(row.amountCents) : total, 0n);
}

function Metrics({ title, entries }: { title: string; entries: [string, string][] }) {
  return <article className="operations-panel avulso-funnel-panel">
    <h3>{title}</h3>
    <dl className="operations-stat-list">
      {entries.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  </article>;
}

export function AvulsoFunnelPanel({ orgId, formatAmount }: { orgId: string; formatAmount: (cents: string) => string }) {
  const [dates, setDates] = useState({ from: '', through: '' });
  const [range, setRange] = useState(dates);
  const [origin, setOrigin] = useState<AvulsoMetricOrigin>('observed');
  const [acquisition, setAcquisition] = useState('');
  const [service, setService] = useState('');
  const params = new URLSearchParams();
  if (range.from) params.set('from', range.from);
  if (range.through) params.set('through', range.through);
  const read = useJourneyRead<AvulsoFunnel>(`/api/backoffice/ops/${encodeURIComponent(orgId)}/avulso-funnel?${params}`);

  function applyPeriod(event: FormEvent) {
    event.preventDefault();
    if (range.from === dates.from && range.through === dates.through) read.retry();
    else setRange(dates);
  }

  const population = (read.data?.groups ?? []).filter(row => row.origin === origin);
  const marketplace = population.filter(row => (!acquisition || row.acquisition === acquisition)
    && (!service || row.serviceType === service));
  const captured = amount(marketplace, 'simulated_capture');
  const refunded = amount(marketplace, 'simulated_refund');
  const money = (cents: bigint) => formatAmount(String(cents));

  return <section className="operations-panel avulso-funnel" aria-labelledby="avulso-funnel-title">
    <h2 id="avulso-funnel-title">Funil da jornada avulsa</h2>
    <p>Contagens por etapa no período. A origem descreve a coleta e o provedor identifica o tipo de avaliação.</p>
    <form className="organization-form avulso-funnel-filters" onSubmit={applyPeriod}>
      <label>De<input type="date" value={dates.from} max={dates.through || undefined}
        onChange={event => setDates({ ...dates, from: event.target.value })} /></label>
      <label>Até<input type="date" value={dates.through} min={dates.from || undefined}
        onChange={event => setDates({ ...dates, through: event.target.value })} /></label>
      <button className="button button-secondary" type="submit">Atualizar período</button>
    </form>
    <div className="organization-form avulso-funnel-filters">
      <label>Origem dos dados<select aria-label="Origem dos dados" value={origin} onChange={event => setOrigin(event.target.value as AvulsoMetricOrigin)}>
        {Object.entries(origins).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </select></label>
      <label>Serviço<select aria-label="Serviço" value={service} onChange={event => setService(event.target.value)}>
        <option value="">Todos os serviços</option>
        {Object.entries(mentorServices).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </select></label>
      <label>Caminho da contratação<select aria-label="Caminho da contratação" value={acquisition} onChange={event => setAcquisition(event.target.value)}>
        <option value="">Oferta e proposta</option>
        <option value="offer">Pela oferta</option>
        <option value="selection">Pela proposta</option>
      </select></label>
    </div>
    {!read.data || read.error ? <RequestState error={read.error} retry={read.retry} label="o funil da jornada avulsa" /> : <>
      <p className="operations-note">Período de {days(read.data.period.from)} a {days(read.data.period.through)} · horário de São Paulo.</p>
      {population.length === 0 && <p role="status">Nenhuma atividade registrada para esta origem no período.</p>}
      <div className="avulso-funnel-grid">
        <Metrics title="Prática e avaliações" entries={practice.map(([stage, label, provider]) => [label, number.format(count(population, stage, provider))])} />
        <Metrics title="Marketplace" entries={services.map(([stage, label]) => [label, number.format(count(marketplace, stage))])} />
        <Metrics title="Movimentação simulada" entries={[
          ['Bruto capturado', money(captured)], ['Bruto devolvido', money(-refunded)], ['Bruto após estornos do período', money(captured + refunded)],
          ['Repasses liquidados', money(amount(marketplace, 'simulated_payout'))],
          ['Compensações após repasse', money(-amount(marketplace, 'simulated_compensation'))],
        ]} />
      </div>
      {read.data.actualProviderCostCents === null &&
        <p className="operations-note">O custo da OpenAI depende da conciliação com o extrato do provedor.</p>}
    </>}
  </section>;
}
