import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import type { MarketplaceOrder } from '../server/marketplace-order-contract';
import type {
  MarketplaceOperatorServiceCasesPage, MarketplaceServiceCaseDetail, MarketplaceServiceCasesPage,
  MarketplaceServiceCaseSummary,
} from '../server/marketplace-service-case-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea, useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { Pagination } from './mentor-offers';
import { MentorError, mentorDate, mentorError, mentorServices } from './mentor-shared';
import { offerCents, offerMoney } from './offer-content';
import { useCommandKey } from './proposal-conversation';
import './marketplace-finance.css';

const operationsPath = '/backoffice/marketplace/cases';
const reasonLabels: Record<MarketplaceServiceCaseSummary['reason'], string> = {
  cancellation_requested: 'Solicitação de cancelamento',
  quality_disputed: 'Qualidade ou escopo contestado',
  absence_reported: 'Ausência informada',
  late_delivery: 'Prazo de entrega vencido',
  attendance_disputed: 'Presença contestada',
  material_unavailable: 'Material indisponível',
  mentor_suspended: 'Participação do mentor suspensa',
  privacy_removed: 'Remoção de conteúdo ou conta',
};
const sideLabels = { client: 'Cliente', mentor: 'Mentor', operator: 'Operação' };
const caseLabels = { open: 'Em análise', resolved: 'Resolvido' };
type DecisionAction = NonNullable<MarketplaceServiceCaseDetail['decision']>['action'];
const decisionLabels: Record<DecisionAction, string> = {
  close_without_refund: 'Encerrar sem estorno',
  refund: 'Encerrar com estorno',
};
const decisionBasisLabels = {
  service_records: 'Registros do atendimento',
  participant_agreement: 'Acordo entre as partes',
  retained_receipt: 'Comprovante financeiro preservado',
};

function useVisibleCaseRead<Value>(endpoint: string) {
  const read = useJourneyRead<Value>(endpoint);
  const [visible, setVisible] = useState(() => !document.hidden);
  const retry = read.retry;
  useEffect(() => {
    function refresh() { if (!document.hidden) retry(); }
    function onVisibility() {
      const shown = !document.hidden;
      if (shown) retry();
      setVisible(shown);
    }
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', refresh);
    };
  }, [retry]);
  return visible ? read : { ...read, data: null, error: null };
}

export function OrderServiceCases({ order, orderChanged }: { order: MarketplaceOrder; orderChanged: () => void }) {
  const { org, user } = useAuth();
  if (!order.contractedAt || order.viewer === 'operator') return null;
  if (!user?.roles.includes(order.viewer === 'mentor' ? 'mentor' : 'student')) return null;
  return <ParticipantCases key={`${org?.id}:${user.id}:${order.id}`} order={order} orderChanged={orderChanged} />;
}

function ParticipantCases({ order, orderChanged }: { order: MarketplaceOrder; orderChanged: () => void }) {
  const endpoint = `/api/marketplace/orders/${order.id}/cases`;
  const read = useVisibleCaseRead<MarketplaceServiceCasesPage>(endpoint);
  const [selected, setSelected] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [detailReload, setDetailReload] = useState(0);
  const knownCase = useRef(order.serviceCaseOpen);
  const section = useRef<HTMLElement>(null);
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === '#service-cases' && section.current) {
      section.current.scrollIntoView({ block: 'start' });
      section.current.focus({ preventScroll: true });
    }
  }, [hash]);
  const open = read.data?.cases.some(item => item.status === 'open');
  const retry = read.retry;
  useEffect(() => {
    if (knownCase.current === order.serviceCaseOpen) return;
    knownCase.current = order.serviceCaseOpen;
    retry();
    setDetailReload(value => value + 1);
  }, [order.serviceCaseOpen, retry]);
  useEffect(() => {
    if (open !== undefined && open !== order.serviceCaseOpen) orderChanged();
  }, [open, order.serviceCaseOpen, orderChanged]);
  function refresh() {
    retry();
    setDetailReload(value => value + 1);
  }
  function opened(id: string) {
    setOpening(false);
    setSelected(id);
    refresh();
    orderChanged();
  }
  return (
    <section ref={section} tabIndex={-1} id="service-cases" className="service-case-panel" aria-labelledby="service-cases-title">
      <header className="avulso-heading">
        <div>
          <h2 id="service-cases-title">Atendimento do pedido</h2>
          <p>Relate problemas com este serviço e acompanhe as decisões da operação.</p>
        </div>
        <button className="button button-secondary" type="button" onClick={refresh}>Atualizar casos</button>
      </header>
      {!read.data || read.error ? <RequestState error={read.error} retry={read.retry} label="os casos deste pedido" /> : (
        <>
          {!read.data.cases.length && <p>Este pedido ainda não tem casos registrados.</p>}
          {read.data.cases.length > 0 && (
            <ul className="service-case-list">
              {read.data.cases.map(item => (
                <li className="avulso-card" key={item.id}>
                  <CaseSummary item={item} />
                  <button className="button button-secondary" type="button" aria-expanded={selected === item.id}
                    onClick={() => setSelected(selected === item.id ? null : item.id)}>
                    {selected === item.id ? 'Fechar detalhes' : 'Consultar caso'}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {read.data.canOpen && !opening && <button className="button button-primary" type="button" onClick={() => setOpening(true)}>
            Relatar um problema no serviço
          </button>}
        </>
      )}
      {opening && <OpenServiceCase page={read.data} endpoint={endpoint} opened={opened} reload={read.retry} close={() => setOpening(false)} />}
      {selected && <ParticipantCaseDetail key={selected} endpoint={`${endpoint}/${selected}`} reloadRevision={detailReload} />}
    </section>
  );
}

function CaseSummary({ item }: { item: MarketplaceServiceCaseSummary }) {
  return <>
    <h3>{reasonLabels[item.reason]}</h3>
    <p>{caseLabels[item.status]} · <time dateTime={item.openedAt}>{mentorDate(item.openedAt)}</time></p>
  </>;
}

function OpenServiceCase({ page, endpoint, opened, reload, close }: {
  page: MarketplaceServiceCasesPage | null;
  endpoint: string;
  opened: (id: string) => void;
  reload: () => void;
  close: () => void;
}) {
  const [reason, setReason] = useState('');
  const [narrative, setNarrative] = useState('');
  const [bookingId, setBookingId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const busy = useRef(false);
  const command = useCommandKey();
  const reasonChoice = page?.allowedReasons.find(option => option === reason);
  const meeting = page?.eligibleMeetings.find(item => item.bookingId === bookingId);
  const valid = !!page?.canOpen && !!reasonChoice && narrative.trim().length > 0 &&
    (reasonChoice !== 'absence_reported' || !!meeting);

  async function submit() {
    if (busy.current || !valid || !page || !reasonChoice) return;
    busy.current = true;
    setPending(true);
    setError(null);
    setConflict(false);
    const input = {
      expectedOrderRevision: page.orderRevision, reason: reasonChoice, narrative: narrative.trim(),
      ...(reasonChoice === 'absence_reported' && meeting
        ? { meetingNumber: meeting.meetingNumber, expectedBookingId: meeting.bookingId } : {}),
    };
    try {
      const result = await apiJson<MarketplaceServiceCaseDetail>(endpoint, {
        method: 'POST', body: { ...input, clientKey: command.forPayload(input) },
      });
      command.acknowledged();
      opened(result.case.id);
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <form className="avulso-card service-case-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <h3>Abrir caso de atendimento</h3>
      {page && !page.canOpen && <p role="status">Consulte os casos do pedido para acompanhar o atendimento disponível.</p>}
      <label>
        Motivo do caso
        <select aria-label="Motivo do caso" value={reasonChoice ?? ''} disabled={!page?.canOpen || pending} required
          onChange={event => { setReason(event.target.value); setBookingId(''); }}>
          <option value="">Selecione o motivo</option>
          {page?.allowedReasons.map(option => <option key={option} value={option}>{reasonLabels[option]}</option>)}
        </select>
      </label>
      {reasonChoice === 'absence_reported' && <label>
        Encontro
        <select aria-label="Encontro" value={meeting?.bookingId ?? ''} disabled={pending} required onChange={event => setBookingId(event.target.value)}>
          <option value="">Selecione o encontro</option>
          {page?.eligibleMeetings.map(item => <option key={item.bookingId} value={item.bookingId}>
            {mentorDate(item.startsAt)}
          </option>)}
        </select>
      </label>}
      <label>
        O que aconteceu
        <textarea aria-label="O que aconteceu" required maxLength={2000} disabled={pending}
          value={narrative} onChange={event => setNarrative(event.target.value)} />
      </label>
      <MentorError error={error} />
      {conflict && <button className="button button-secondary" type="button" onClick={reload}>Atualizar sem perder o relato</button>}
      <div className="avulso-actions">
        <button className="button button-primary" disabled={!valid || pending}>{pending ? 'Abrindo caso…' : 'Enviar caso à operação'}</button>
        <button className="button button-text" type="button" onClick={close} disabled={pending}>Fechar formulário</button>
      </div>
    </form>
  );
}

function ParticipantCaseDetail({ endpoint, reloadRevision }: { endpoint: string; reloadRevision: number }) {
  const read = useVisibleCaseRead<MarketplaceServiceCaseDetail>(endpoint);
  const requestedRevision = useRef(reloadRevision);
  const retry = read.retry;
  useEffect(() => {
    if (requestedRevision.current === reloadRevision) return;
    requestedRevision.current = reloadRevision;
    retry();
  }, [reloadRevision, retry]);
  const [narrative, setNarrative] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const command = useCommandKey();
  const busy = useRef(false);
  const lastAttempt = useRef<{ expectedRevision: number; narrative: string } | null>(null);
  async function submit() {
    if (busy.current || !read.data?.canRespond || !narrative.trim()) return;
    busy.current = true;
    setPending(true);
    setError(null);
    setConflict(false);
    const input = lastAttempt.current ?? { expectedRevision: read.data.case.revision, narrative: narrative.trim() };
    lastAttempt.current = input;
    try {
      await apiJson<MarketplaceServiceCaseDetail>(`${endpoint}/responses`, {
        method: 'POST', body: { ...input, clientKey: command.forPayload(input) },
      });
      lastAttempt.current = null;
      command.acknowledged();
      setNarrative('');
      setNotice('Resposta registrada.');
      read.retry();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
        lastAttempt.current = null;
        command.acknowledged();
      }
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <div className="avulso-card service-case-panel">
      {notice && <p role="status">{notice}</p>}
      {!read.data || read.error ? <RequestState error={read.error} retry={read.retry} label="este caso de atendimento" /> : (
        <>
          <ServiceCaseHistory detail={read.data} />
          {read.data.canRespond && <form className="service-case-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
            <label>
              Sua resposta
              <textarea aria-label="Sua resposta" required maxLength={2000} disabled={pending}
                value={narrative} onChange={event => {
                  if (lastAttempt.current && lastAttempt.current.narrative !== event.target.value.trim()) {
                    lastAttempt.current = null;
                    command.acknowledged();
                  }
                  setNarrative(event.target.value);
                }} />
            </label>
            <MentorError error={error} />
            {conflict && <button className="button button-secondary" type="button" onClick={read.retry}>Atualizar sem perder a resposta</button>}
            <button className="button button-primary" disabled={pending || !narrative.trim()}>
              {pending ? 'Registrando resposta…' : 'Registrar resposta no caso'}
            </button>
          </form>}
        </>
      )}
    </div>
  );
}

function ServiceCaseHistory({ detail }: { detail: MarketplaceServiceCaseDetail }) {
  const verdict = detail.decision;
  return (
    <>
      <CaseSummary item={detail.case} />
      {detail.narratives.length > 0 && (
        <ol className="service-case-timeline" aria-label="Histórico do caso">
          {detail.narratives.map(item => <li key={item.id}>
            <strong>{item.kind === 'decision' ? 'Fundamentação da decisão' : sideLabels[item.side]}</strong>
            <time dateTime={item.createdAt}>{mentorDate(item.createdAt)}</time>
            <p>{item.text}</p>
          </li>)}
        </ol>
      )}
      {verdict && <div className="marketplace-finance-section" role="status">
        <strong>{verdict.actorSide === 'client' ? 'Cancelamento registrado pelo cliente' : decisionLabels[verdict.action]}.</strong>
        <p>Fundamento registrado · {decisionBasisLabels[verdict.reasonCode]}.</p>
        {verdict.refund && <p>Estorno simulado de {offerMoney(verdict.refund.grossCents)}.
          Saldo da captura {offerMoney(verdict.refund.remainingGrossCents)}.</p>}
        {verdict.releasePayout && <p>A decisão autorizou o repasse simulado do saldo elegível.</p>}
      </div>}
    </>
  );
}

const attendanceLabels = { held: 'Encontro realizado', other_absent: 'Ausência informada' };
function OperationalEvidence({ evidence, facts }: Pick<MarketplaceServiceCaseDetail, 'evidence' | 'facts'>) {
  if (!evidence?.booking && !evidence?.attendance && !evidence?.delivery && !facts.length) return null;
  return <section className="marketplace-finance-section">
    <h2>Fatos vinculados ao caso</h2>
    <dl className="service-case-facts">
      {evidence?.booking && <>
        <div><dt>Encontro</dt><dd>{evidence.booking.meetingNumber}</dd></div>
        <div><dt>Início previsto</dt><dd>{mentorDate(evidence.booking.startsAt)}</dd></div>
        <div><dt>Fim previsto</dt><dd>{mentorDate(evidence.booking.endsAt)}</dd></div>
      </>}
      {evidence?.attendance && <>
        <div><dt>Declaração do cliente</dt><dd>{evidence.attendance.client ? attendanceLabels[evidence.attendance.client] : 'Sem registro'}</dd></div>
        <div><dt>Declaração do mentor</dt><dd>{evidence.attendance.mentor ? attendanceLabels[evidence.attendance.mentor] : 'Sem registro'}</dd></div>
      </>}
      {evidence?.delivery?.version !== null && evidence?.delivery?.version !== undefined && (
        <div><dt>Versão entregue</dt><dd>{evidence.delivery.version}</dd></div>
      )}
      {evidence?.delivery?.dueAt && <div><dt>Prazo da entrega</dt><dd>{mentorDate(evidence.delivery.dueAt)}</dd></div>}
      {evidence?.delivery?.deliveredAt && <div><dt>Entrega registrada</dt><dd>{mentorDate(evidence.delivery.deliveredAt)}</dd></div>}
      {evidence?.delivery?.acceptedAt && <div><dt>Aceite registrado</dt><dd>{mentorDate(evidence.delivery.acceptedAt)}</dd></div>}
    </dl>
    {facts.length > 0 && <ol className="service-case-timeline" aria-label="Ocorrências registradas">
      {facts.map((fact, index) => <li key={`${fact.reason}:${fact.observedAt}:${index}`}>
        <strong>{reasonLabels[fact.reason]}</strong> · {fact.side === 'system' ? 'Registro automático' : sideLabels[fact.side]}
        {fact.meetingNumber ? ` · Encontro ${fact.meetingNumber}` : ''}
        <time dateTime={fact.observedAt}>{mentorDate(fact.observedAt)}</time>
      </li>)}
    </ol>}
  </section>;
}

export function MarketplaceServiceCasesPage() {
  const { user, org } = useAuth();
  return <AuthenticatedArea area="backoffice"><CaseQueue key={`${org?.id}:${user?.id}`} /></AuthenticatedArea>;
}

function CaseQueue() {
  const [params, setParams] = useSearchParams();
  const raw = Number(params.get('page') ?? 1);
  const page = Number.isSafeInteger(raw) && raw >= 1 && raw <= 1000 ? raw : 1;
  const status = params.get('status') === 'resolved' ? 'resolved' : 'open';
  const read = useVisibleCaseRead<MarketplaceOperatorServiceCasesPage>(`/api${operationsPath}?status=${status}&page=${page}&pageSize=20`);
  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div><h1>Casos de atendimento</h1><p>Confira os fatos do pedido antes de registrar a decisão.</p></div>
        <button className="button button-secondary" type="button" onClick={read.retry}>Atualizar fila</button>
      </header>
      <Link className="button button-text" to="/backoffice/marketplace/payouts">Repasses com falha</Link>
      <div className="service-order-filters">
        <label>
          Situação do caso
          <select aria-label="Situação do caso" value={status} onChange={event => setParams({ status: event.target.value })}>
            <option value="open">Em análise</option>
            <option value="resolved">Resolvidos</option>
          </select>
        </label>
      </div>
      {!read.data || read.error ? <RequestState error={read.error} retry={read.retry} label="os casos de atendimento" /> : (
        <>
          {!read.data.cases.length && <p className="avulso-card">Nenhum caso nesta página.</p>}
          <ul className="service-case-list">
            {read.data.cases.map(item => <li className="avulso-card" key={item.id}>
              <CaseSummary item={item} />
              <p>{mentorServices[item.serviceType]} · Pedido {item.orderId.slice(0, 8)}</p>
              <Link className="button button-secondary" to={`${operationsPath}/${item.id}`}>Abrir caso</Link>
            </li>)}
          </ul>
          <Pagination page={page} hasMore={read.data.hasMore} label="Páginas dos casos"
            change={next => setParams({ status, page: String(next) })} />
        </>
      )}
    </section>
  );
}

export function MarketplaceServiceCaseDetailPage() {
  const { id } = useParams();
  const { user, org } = useAuth();
  return <AuthenticatedArea area="backoffice"><CaseOperation key={`${org?.id}:${user?.id}:${id}`} caseId={id ?? ''} /></AuthenticatedArea>;
}

function CaseOperation({ caseId }: { caseId: string }) {
  const endpoint = `/api${operationsPath}/${encodeURIComponent(caseId)}`;
  const read = useVisibleCaseRead<MarketplaceServiceCaseDetail>(endpoint);
  const [action, setAction] = useState<DecisionAction | ''>('');
  const [refundMode, setRefundMode] = useState('remaining');
  const [gross, setGross] = useState('');
  const [reason, setReason] = useState('');
  const [reasonCode, setReasonCode] = useState<'service_records' | 'participant_agreement'>('service_records');
  const [releasePayout, setReleasePayout] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const command = useCommandKey();
  const busy = useRef(false);
  const remainder = read.data?.remainingGrossCents ?? 0;
  const partial = offerCents(gross);
  const mandatoryRefund = read.data?.requiresFullRefund === true;
  const selectedAction = mandatoryRefund ? 'refund' : action;
  const refundKind = mandatoryRefund ? 'remaining' : refundMode;
  const refundValid = selectedAction !== 'refund' || (remainder > 0 &&
    (refundKind === 'remaining' || (partial !== null && partial > 0 && partial < remainder)));
  const payoutAllowed = !!read.data?.canReleasePayout &&
    (selectedAction === 'close_without_refund' || selectedAction === 'refund' && refundKind === 'partial');
  const canWrite = read.data?.canWriteNarrative === true;
  const valid = !!read.data?.canDecide && !!selectedAction && (!canWrite || !!reason.trim()) && refundValid;

  async function submit() {
    if (busy.current || !valid || !read.data) return;
    busy.current = true;
    setPending(true);
    setNotice('');
    setError(null);
    setConflict(false);
    const input = {
      expectedRevision: read.data.case.revision, action: selectedAction, releasePayout: payoutAllowed && releasePayout,
      ...(canWrite ? { reasonCode, reason: reason.trim() } : { reasonCode: 'retained_receipt' }),
      ...(selectedAction === 'refund' ? { grossCents: refundKind === 'remaining' ? 'remaining' : partial } : {}),
    };
    try {
      await apiJson<MarketplaceServiceCaseDetail>(`${endpoint}/decision`, {
        method: 'POST', body: { ...input, clientKey: command.forPayload(input) },
      });
      command.acknowledged();
      setNotice('Decisão registrada.');
      setReason('');
      read.retry();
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
      <Link className="button button-text" to={operationsPath}>Casos de atendimento</Link>
      <h1>Revisar caso de atendimento</h1>
      {notice && <p role="status">{notice}</p>}
      {!read.data || read.error ? <RequestState error={read.error} retry={read.retry} label="este caso" /> : (
        <>
          <article className="avulso-card">
            <ServiceCaseHistory detail={read.data} />
            <dl className="service-case-facts">
              <div><dt>Serviço</dt><dd>{mentorServices[read.data.case.serviceType]}</dd></div>
              <div><dt>Saldo reembolsável</dt><dd>{offerMoney(remainder)}</dd></div>
            </dl>
            <OperationalEvidence evidence={read.data.evidence} facts={read.data.facts} />
            <Link className="avulso-inline-link" to={`/backoffice/marketplace/orders/${read.data.case.orderId}`}>Consultar pedido</Link>
          </article>
          {read.data.canDecide && <form className="avulso-card service-case-panel service-case-form"
            onSubmit={event => { event.preventDefault(); void submit(); }}>
            <h2>Registrar decisão</h2>
            {mandatoryRefund ? <p role="status">As condições deste pedido exigem a devolução do saldo restante de {offerMoney(remainder)}.</p> : <label>
              Decisão do caso
              <select aria-label="Decisão do caso" required disabled={pending} value={action} onChange={event => {
                const next = event.target.value;
                setAction(next === 'refund' || next === 'close_without_refund' ? next : '');
                setReleasePayout(false);
              }}>
                <option value="">Selecione a decisão</option>
                <option value="close_without_refund">{decisionLabels.close_without_refund}</option>
                {remainder > 0 && <option value="refund">{decisionLabels.refund}</option>}
              </select>
            </label>}
            {selectedAction === 'refund' && !mandatoryRefund && (
              <>
                <label>
                  Tipo de estorno
                  <select aria-label="Tipo de estorno" disabled={pending} value={refundMode} onChange={event => {
                    setRefundMode(event.target.value); setReleasePayout(false);
                  }}>
                    <option value="remaining">Devolver o saldo restante</option>
                    <option value="partial">Estornar parte do saldo</option>
                  </select>
                </label>
                {refundMode === 'partial' && <label>
                  Valor do estorno em reais
                  <input aria-label="Valor do estorno em reais" required inputMode="decimal" disabled={pending} value={gross}
                    onChange={event => setGross(event.target.value)} aria-describedby="case-refund-limit" />
                  <small id="case-refund-limit">Use um valor abaixo de {offerMoney(remainder)}.</small>
                </label>}
              </>
            )}
            {payoutAllowed && <label className="service-case-checkbox">
              <input type="checkbox" disabled={pending} checked={releasePayout} onChange={event => setReleasePayout(event.target.checked)} />
              Autorizar o repasse simulado do saldo pelo trabalho comprovado
            </label>}
            {canWrite ? (
              <>
                <label>
                  Fundamento da decisão
                  <select aria-label="Fundamento da decisão" value={reasonCode} disabled={pending} onChange={event =>
                    setReasonCode(event.target.value === 'participant_agreement' ? 'participant_agreement' : 'service_records')}>
                    <option value="service_records">{decisionBasisLabels.service_records}</option>
                    <option value="participant_agreement">{decisionBasisLabels.participant_agreement}</option>
                  </select>
                </label>
                <label>
                  Fundamente a decisão
                  <textarea aria-label="Fundamente a decisão" required maxLength={2000} disabled={pending}
                    value={reason} onChange={event => setReason(event.target.value)} />
                </label>
              </>
            ) : <p role="status">
              O contexto do atendimento foi retirado pela retenção. A decisão será vinculada ao comprovante financeiro preservado.
            </p>}
            <MentorError error={error} />
            {conflict && <button className="button button-secondary" type="button" onClick={read.retry}>Atualizar sem perder a decisão</button>}
            <button className="button button-primary" disabled={!valid || pending}>
              {pending ? 'Registrando decisão…' : 'Registrar decisão do caso'}
            </button>
          </form>}
        </>
      )}
    </section>
  );
}
