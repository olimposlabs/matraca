import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useLocation } from 'react-router';
import { MARKETPLACE_INTERACTION_LIMITS } from '../server/marketplace-conversation-contract';
import type { MarketplaceMaterialsView } from '../server/marketplace-material-contract';
import type {
  MarketplaceOrderConversationMessage,
  MarketplaceOrderConversationPage,
} from '../server/marketplace-order-conversation-contract';
import type { MarketplaceOrder } from '../server/marketplace-order-contract';
import { ApiError, apiJson } from './api';
import { useAuth } from './auth';
import { RequestState, useJourneyRead } from './avulso-journey';
import { Pagination } from './mentor-offers';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { useProgramResource } from './program-resource';
import { ConversationReportForm, ConversationReportHistory, useCommandKey } from './proposal-conversation';
import './marketplace-requests.css';

const pageSize = 20;
type ReportTarget = { messageId: string | null };
type BlockIntent = { active: boolean; expectedBlockRevision: number };

export function OrderConversation({ order, orderChanged }: { order: MarketplaceOrder; orderChanged: () => void }) {
  const { user } = useAuth();
  if (!order.contractedAt || order.viewer === 'operator'
    || !user?.roles.includes(order.viewer === 'client' ? 'student' : 'mentor')) return null;

  return <OrderThread key={order.id + ':' + user.id + ':' + order.viewer}
    orderId={order.id} orderChanged={orderChanged} />;
}

function OrderThread({ orderId, orderChanged }: { orderId: string; orderChanged: () => void }) {
  const { hash } = useLocation();
  const section = useRef<HTMLElement>(null);
  const orderPath = '/api/marketplace/orders/' + orderId;
  const endpoint = orderPath + '/conversation';
  const [page, setPage] = useState(1);
  const read = useProgramResource<MarketplaceOrderConversationPage>(endpoint + '?page=' + page + '&pageSize=' + pageSize);
  const data = read.data?.page === page ? read.data : null;
  const [body, setBody] = useState('');
  const [draftRevision, setDraftRevision] = useState<number | null>(null);
  const [attachmentOpen, setAttachmentOpen] = useState(false);
  const [grantId, setGrantId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [block, setBlock] = useState<BlockIntent | null>(null);
  const [report, setReport] = useState<ReportTarget | null>(null);
  const [showReports, setShowReports] = useState(false);
  const [reportRevision, setReportRevision] = useState(0);
  const key = useCommandKey();
  const enabled = read.fresh && !pending && !conflict;
  const canRead = data?.access.canRead;

  useEffect(() => {
    if (hash === '#order-conversation' && section.current) {
      section.current.scrollIntoView({ block: 'start' });
      section.current.focus({ preventScroll: true });
    }
  }, [hash]);

  async function update() {
    if (await read.refresh(true)) {
      if (conflict) {
        setDraftRevision(null);
        setBlock(null);
      }
      setConflict(false);
      setError(null);
    }
  }
  async function mutate(path: string, method: 'POST' | 'PUT', payload: object, message: string) {
    if (!enabled || !read.beginWrite()) return false;
    setPending(true);
    setError(null);
    setNotice('');
    try {
      await apiJson(endpoint + path, { method, body: payload });
      setNotice(message);
      orderChanged();
      return true;
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
      return false;
    } finally {
      read.endWrite();
      setPending(false);
      void read.refresh();
    }
  }
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data?.access.canSend || !body.trim()) return;
    const payload = {
      expectedRevision: draftRevision ?? data.revision, body: body.trim(), ...(grantId ? { grantId } : {}),
    };
    if (await mutate('/messages', 'POST', { ...payload, clientKey: key.forPayload(payload) }, 'Mensagem enviada.')) {
      key.acknowledged();
      setBody('');
      setDraftRevision(null);
      setGrantId('');
      setAttachmentOpen(false);
      setPage(1);
    }
  }
  async function changeBlock() {
    if (!block || !data?.access.canBlock) return;
    if (await mutate('/block', 'PUT', block, block.active ? 'Pessoa bloqueada.' : 'Seu bloqueio foi removido.')) {
      setBlock(null);
    }
  }
  function changePage(next: number) {
    setReport(null);
    setPage(next);
  }

  return (
    <section ref={section} id="order-conversation" tabIndex={-1}
      className="avulso-card conversation-card" aria-labelledby="order-conversation-title">
      <h2 id="order-conversation-title">Conversa privada do pedido</h2>
      <p>Use esta conversa para combinar detalhes do serviço com a outra parte. Você pode indicar um material já autorizado neste pedido.</p>
      <div className="avulso-actions">
        <button className="button button-text" type="button" disabled={pending} onClick={() => void update()}>
          Atualizar conversa do pedido
        </button>
        {canRead && data.unreadCount > 0 && page === 1 && (
          <button className="button button-secondary" type="button" disabled={!enabled}
            onClick={() => void mutate('/read', 'POST', { throughRevision: data.revision }, 'Conversa marcada como lida.')}>
            Marcar conversa como lida
          </button>
        )}
      </div>
      {notice && <p role="status">{notice}</p>}
      {!data ? (
        <RequestState error={read.error} retry={() => void update()} label="a conversa do pedido" />
      ) : !data.access.canRead ? (
        <p className="request-notice">O conteúdo desta conversa está indisponível para este acesso.</p>
      ) : (
        <>
          {read.error && <p className="request-notice" role="status">
            {read.error} Atualize a conversa para consultar o histórico e continuar editando.
          </p>}
          {read.fresh && (
            <>
              {data.unreadCount > 0 && <p>{data.unreadCount} {data.unreadCount === 1 ? 'mensagem não lida' : 'mensagens não lidas'}.</p>}
              {data.messages.length ? (
                <ol className="conversation-messages">
                  {data.messages.map(message => <OrderMessage key={message.id} message={message}
                    canReport={data.access.canReport && enabled} report={() => setReport({ messageId: message.id })} />)}
                </ol>
              ) : <p>Nenhuma mensagem nesta página.</p>}
              {(page > 1 || data.hasMore) && <Pagination page={page} hasMore={data.hasMore}
                label="Páginas da conversa do pedido" change={changePage} />}
            </>
          )}
          {data.access.canSend ? (
            <form className="conversation-compose" aria-label="Enviar mensagem no pedido" onSubmit={send}>
              <label className="request-input">
                Sua mensagem
                <textarea aria-label="Sua mensagem" required maxLength={MARKETPLACE_INTERACTION_LIMITS.messageLength}
                  value={body} disabled={!enabled} onChange={event => {
                    setBody(event.target.value);
                    setDraftRevision(current => current ?? data.revision);
                  }} />
              </label>
              {attachmentOpen ? (
                <AttachmentPicker path={orderPath + '/materials'} selected={grantId} disabled={!enabled} choose={id => {
                  setGrantId(id);
                  setDraftRevision(current => current ?? data.revision);
                }} />
              ) : (
                <div className="avulso-actions">
                  <button className="button button-secondary" type="button" disabled={!enabled}
                    onClick={() => setAttachmentOpen(true)}>Indicar material autorizado</button>
                </div>
              )}
              <button className="button button-primary" type="submit" disabled={!enabled || !body.trim()}>
                Enviar mensagem
              </button>
            </form>
          ) : (
            <p className="request-notice">{data.access.ownBlockActive ? 'Seu bloqueio está ativo. ' : ''}
              Novos envios estão indisponíveis neste pedido. O histórico autorizado permanece consultável.</p>
          )}
          <MentorError error={error} />
          {conflict && <p>Seu texto permanece nesta tela. Atualize a conversa, leia as mudanças e confirme o envio novamente.</p>}
          <div className="conversation-tools">
            <div className="avulso-actions">
              {data.access.canBlock && !block && <button className="button button-secondary" type="button"
                disabled={!enabled} onClick={() => setBlock({
                  active: !data.access.ownBlockActive, expectedBlockRevision: data.access.ownBlockRevision,
                })}>
                {data.access.ownBlockActive ? 'Desbloquear esta pessoa' : 'Bloquear esta pessoa'}
              </button>}
              {data.access.canReport && <button className="button button-text" type="button" disabled={!enabled}
                onClick={() => setReport({ messageId: null })}>Denunciar pedido</button>}
              <button className="button button-text" type="button" disabled={!read.fresh}
                aria-expanded={showReports} onClick={() => setShowReports(current => !current)}>
                Minhas denúncias nesta conversa
              </button>
            </div>
            {block && <div className="request-notice">
              <p>{block.active
                ? 'O bloqueio impede novas mensagens e novos acordos entre vocês no marketplace. O histórico permitido permanece disponível.'
                : 'A interação poderá ser retomada se as demais condições do pedido permitirem.'}</p>
              <div className="avulso-actions">
                <button className="button button-secondary" type="button" disabled={pending}
                  onClick={() => setBlock(null)}>Voltar sem alterar</button>
                <button className="button button-primary" type="button" disabled={!enabled} onClick={() => void changeBlock()}>
                  {block.active ? 'Confirmar bloqueio' : 'Confirmar desbloqueio'}
                </button>
              </div>
            </div>}
          </div>
          {report && <ConversationReportForm key={report.messageId ?? 'order'} endpoint={endpoint + '/reports'}
            messageId={report.messageId} label={report.messageId ? 'Denunciar esta mensagem' : 'Denunciar este pedido'}
            disabled={!enabled || !data.access.canReport} close={() => setReport(null)}
            sentReport={() => setReportRevision(current => current + 1)} />}
          {showReports && read.fresh && <ConversationReportHistory key={reportRevision} endpoint={endpoint + '/reports'} />}
        </>
      )}
    </section>
  );
}

function OrderMessage({ message, canReport, report }: {
  message: MarketplaceOrderConversationMessage; canReport: boolean; report: () => void;
}) {
  const { attachment, contentState } = message;
  return (
    <li className={'conversation-message' + (message.sender === 'you' ? ' is-own' : '')}>
      <header><strong>{message.senderLabel}</strong><time dateTime={message.createdAt}>{mentorDate(message.createdAt)}</time></header>
      <p>{contentState === 'visible' ? message.body : contentState === 'hidden' ? 'Mensagem ocultada pela operação.' : 'Conteúdo removido.'}</p>
      {message.origin === 'proposal' && <small>Histórico da proposta contratada · versão {message.proposalVersion}.</small>}
      {attachment?.state === 'available' && (
        <p><a href={'#service-grant-' + attachment.grantId}>{attachment.kind === 'recording'
          ? 'Consultar gravação autorizada' : 'Consultar relatório autorizado'}</a></p>
      )}
      {attachment?.state === 'unavailable' && <p>Material mencionado indisponível.</p>}
      {message.sender !== 'you' && contentState === 'visible' && canReport && (
        <button className="button button-text" type="button" onClick={report}>Denunciar mensagem</button>
      )}
    </li>
  );
}

function AttachmentPicker({ path, selected, disabled, choose }: {
  path: string; selected: string; disabled: boolean; choose: (id: string) => void;
}) {
  const read = useJourneyRead<MarketplaceMaterialsView>(path);
  if (!read.data || read.error) return <RequestState error={read.error} retry={read.retry} label="os materiais autorizados" />;
  const grants = read.data.grants.filter(grant => grant.available);
  return (
    <>
      <label className="request-input">
        Material da mensagem
        <select aria-label="Material da mensagem" value={selected} disabled={disabled} onChange={event => choose(event.target.value)}>
          <option value="">Sem referência</option>
          {grants.map(grant => <option key={grant.id} value={grant.id}>
            {grant.kind === 'recording' ? 'Gravação' : 'Relatório'} · autorizado em {mentorDate(grant.grantedAt)}
          </option>)}
          {selected && !grants.some(grant => grant.id === selected) && <option value={selected}>Material indisponível</option>}
        </select>
      </label>
      {grants.length === 0 && <p>Nenhum material autorizado disponível nesta etapa. <a href="#service-materials-title">Consultar materiais</a></p>}
      <div className="avulso-actions"><button className="button button-text" type="button" disabled={disabled}
        onClick={read.retry}>Atualizar materiais disponíveis</button></div>
    </>
  );
}
