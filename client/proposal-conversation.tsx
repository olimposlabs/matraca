import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { MessagesPage, ReportCategory, ReportsPage } from '../server/marketplace-conversation-contract';
import { MARKETPLACE_INTERACTION_LIMITS } from '../server/marketplace-conversation-contract';
import { ApiError, apiJson } from './api';
import { RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { Pagination } from './mentor-offers';

export const reportCategories: Record<ReportCategory, string> = {
  spam: 'Spam ou conteúdo indesejado',
  harassment: 'Assédio ou ofensa',
  privacy: 'Privacidade',
  other: 'Outro motivo',
};
export const reportStates = { open: 'Em análise', resolved: 'Resolvida', dismissed: 'Encerrada sem ação' };
export function useCommandKey() {
  const last = useRef<{ payload: string; key: string } | null>(null);
  return {
    forPayload(payload: unknown) {
      const serialized = JSON.stringify(payload);
      if (last.current?.payload !== serialized)
        last.current = { payload: serialized, key: crypto.randomUUID() };
      return last.current.key;
    },
    acknowledged() {
      last.current = null;
    },
  };
}
export function ProposalConversation({
  proposalId,
  version,
  refreshProposal,
}: {
  proposalId: string;
  version: number;
  refreshProposal: () => void;
}) {
  const path = `/api/marketplace/proposals/${proposalId}`;
  const [page, setPage] = useState(1),
    [body, setBody] = useState('');
  const request = useJourneyRead<MessagesPage>(`${path}/messages?page=${page}&pageSize=20`);
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false),
    [confirmBlock, setConfirmBlock] = useState(false);
  const [report, setReport] = useState<{ messageId: string | null; version: number } | null>(null),
    [reports, setReports] = useState(false);
  const messageKey = useCommandKey();
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !request.data?.access.canSend || !body.trim()) return;
    const payload = { expectedProposalVersion: version, body: body.trim() };
    setPending(true);
    setError(null);
    setConflict(false);
    setNotice('');
    try {
      await apiJson(`${path}/messages`, {
        method: 'POST',
        body: { ...payload, clientKey: messageKey.forPayload(payload) },
      });
      messageKey.acknowledged();
      setBody('');
      setNotice('Mensagem enviada.');
      request.retry();
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  async function block() {
    if (pending || !request.data?.access.canBlock) return;
    setPending(true);
    setError(null);
    setNotice('');
    try {
      const undo = request.data.access.ownBlockActive;
      await apiJson(`${path}/${undo ? 'unblock' : 'block'}`, {
        method: 'POST',
        body: { expectedBlockRevision: request.data.access.ownBlockRevision },
      });
      setConfirmBlock(false);
      setNotice(
        undo
          ? 'Seu bloqueio foi removido.'
          : 'Pessoa bloqueada. Novas interações entre vocês ficam indisponíveis.',
      );
      request.retry();
      refreshProposal();
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="avulso-card conversation-card" aria-labelledby="proposal-conversation-title">
      <h2 id="proposal-conversation-title">Conversa sobre esta proposta</h2>
      <p>Esclareça o escopo e as condições. Não há anexos nem acesso a gravações por esta conversa.</p>
      <button
        className="button button-text"
        onClick={() => {
          request.retry();
          refreshProposal();
        }}
      >
        Atualizar condições e conversa
      </button>
      {notice && <p role="status">{notice}</p>}
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="esta conversa" />
      ) : (
        <>
          {!request.data.access.canRead ? (
            <p className="request-notice">O conteúdo desta conversa não está disponível para este acesso.</p>
          ) : (
            <>
              <ol className="conversation-messages">
                {request.data.messages.map((message) => (
                  <li
                    key={message.id}
                    className={`conversation-message${message.sender === 'you' ? ' is-own' : ''}`}
                  >
                    <header>
                      <strong>{message.senderLabel}</strong>
                      <time dateTime={message.createdAt}>{mentorDate(message.createdAt)}</time>
                    </header>
                    <p>
                      {message.contentState === 'visible'
                        ? message.body
                        : message.contentState === 'hidden'
                          ? 'Mensagem ocultada pela operação.'
                          : 'Conteúdo removido.'}
                    </p>
                    <small>Sobre a versão {message.proposalVersion} da proposta.</small>
                    {message.sender !== 'you' && request.data!.access.canReport && (
                      <button
                        className="button button-text"
                        onClick={() => setReport({ messageId: message.id, version: message.proposalVersion })}
                      >
                        Denunciar mensagem
                      </button>
                    )}
                  </li>
                ))}
              </ol>
              {request.data.messages.length === 0 && <p>Nenhuma mensagem nesta página.</p>}
              <Pagination
                page={page}
                hasMore={request.data.hasMore}
                change={setPage}
                label="Páginas da conversa"
              />
            </>
          )}
          {request.data.access.canSend ? (
            <form className="conversation-compose" onSubmit={send}>
              <label className="request-input">
                Sua mensagem
                <textarea
                  aria-label="Sua mensagem"
                  maxLength={MARKETPLACE_INTERACTION_LIMITS.messageLength}
                  value={body}
                  onChange={(event) => setBody(event.target.value)}
                  disabled={pending}
                />
              </label>
              <button className="button button-primary" disabled={pending || !body.trim()}>
                Enviar mensagem
              </button>
            </form>
          ) : (
            <p className="request-notice">
              Novos envios estão indisponíveis nesta negociação. O histórico autorizado permanece consultável.
            </p>
          )}
          <MentorError error={error} />
          {conflict && (
            <p>
              Seu texto permanece nesta tela. Atualize as condições e confira a nova versão antes de reenviar.
            </p>
          )}
          <div className="conversation-tools">
            <div className="avulso-actions">
              {request.data.access.canBlock && (
                <button
                  className="button button-secondary"
                  disabled={pending}
                  onClick={() => setConfirmBlock(true)}
                >
                  {request.data.access.ownBlockActive ? 'Desbloquear esta pessoa' : 'Bloquear esta pessoa'}
                </button>
              )}
              {request.data.access.canReport && (
                <button
                  className="button button-text"
                  onClick={() => setReport({ messageId: null, version })}
                >
                  Denunciar proposta
                </button>
              )}
              <button
                className="button button-text"
                aria-expanded={reports}
                onClick={() => setReports((value) => !value)}
              >
                Minhas denúncias nesta conversa
              </button>
            </div>
            {confirmBlock && (
              <div className="request-notice">
                <p>
                  {request.data.access.ownBlockActive
                    ? 'Remover seu bloqueio não garante que as demais condições de interação estejam disponíveis.'
                    : 'Este bloqueio impede novas mensagens, propostas e seleções entre vocês neste espaço. Uma seleção vigente desse par será liberada. O histórico permitido permanece.'}
                </p>
                <div className="avulso-actions">
                  <button
                    className="button button-secondary"
                    disabled={pending}
                    onClick={() => setConfirmBlock(false)}
                  >
                    Voltar sem alterar
                  </button>
                  <button className="button button-primary" disabled={pending} onClick={() => void block()}>
                    {request.data.access.ownBlockActive ? 'Confirmar desbloqueio' : 'Confirmar bloqueio'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
      {report && (
        <ConversationReportForm
          key={`${report.messageId}:${report.version}`}
          endpoint={path + '/reports'}
          messageId={report.messageId}
          proposalVersion={report.version}
          label={report.messageId ? 'Denunciar esta mensagem' : 'Denunciar esta proposta'}
          close={() => setReport(null)}
        />
      )}
      {reports && <ConversationReportHistory endpoint={path + '/reports'} />}
    </section>
  );
}
export function ConversationReportForm({
  endpoint,
  messageId,
  proposalVersion,
  label,
  close,
  sentReport,
  disabled = false,
}: {
  endpoint: string;
  messageId: string | null;
  proposalVersion?: number;
  label: string;
  close: () => void;
  sentReport?: () => void;
  disabled?: boolean;
}) {
  const [category, setCategory] = useState<ReportCategory>('spam'),
    [description, setDescription] = useState('');
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [sent, setSent] = useState(false);
  const key = useCommandKey();
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || disabled || !description.trim()) return;
    const payload = {
      ...(proposalVersion === undefined ? {} : { expectedProposalVersion: proposalVersion }),
      messageId,
      category,
      description: description.trim(),
    };
    setPending(true);
    setError(null);
    try {
      await apiJson(endpoint, {
        method: 'POST',
        body: { ...payload, clientKey: key.forPayload(payload) },
      });
      key.acknowledged();
      setSent(true);
      setDescription('');
      sentReport?.();
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="request-notice">
      <h3>{label}</h3>
      {sent ? (
        <>
          <p role="status">Denúncia enviada para análise. Ela não é mostrada à outra pessoa.</p>
          <button className="button button-secondary" type="button" onClick={close}>
            Fechar denúncia
          </button>
        </>
      ) : (
        <form className="conversation-report" onSubmit={send}>
          <label className="request-input">
            Categoria da denúncia
            <select
              aria-label="Categoria da denúncia"
              value={category}
              disabled={pending || disabled}
              onChange={(event) => setCategory(event.target.value as ReportCategory)}
            >
              {Object.entries(reportCategories).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="request-input">
            Motivo da denúncia
            <textarea
              aria-label="Motivo da denúncia"
              required
              maxLength={MARKETPLACE_INTERACTION_LIMITS.reportLength}
              value={description}
              disabled={pending || disabled}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <MentorError error={error} />
          <div className="avulso-actions">
            <button className="button button-primary" disabled={pending || disabled || !description.trim()}>
              Enviar denúncia
            </button>
            <button className="button button-secondary" type="button" disabled={pending} onClick={close}>
              Cancelar denúncia
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
type ConversationHistoryPage = Omit<ReportsPage, 'reports'> & {
  reports: Array<ReportsPage['reports'][number] & { origin?: 'proposal' | 'order' }>;
};

export function ConversationReportHistory({ endpoint }: { endpoint: string }) {
  const [page, setPage] = useState(1),
    request = useJourneyRead<ConversationHistoryPage>(
      `${endpoint}?page=${page}&pageSize=20`,
    );
  return !request.data || request.error ? (
    <RequestState error={request.error} retry={request.retry} label="suas denúncias" />
  ) : (
    <section>
      <h3>Denúncias enviadas por você</h3>
      {request.data.reports.map((report) => (
        <p key={report.id}>
          {reportCategories[report.category]} · {reportStates[report.status]} · {mentorDate(report.createdAt)}
          {report.origin && <> · {report.origin === 'proposal' ? 'Proposta contratada' : 'Pedido'}</>}
        </p>
      ))}
      {!request.data.reports.length && <p>Nenhuma denúncia enviada por você nesta conversa.</p>}
      <Pagination
        page={page}
        hasMore={request.data.hasMore}
        change={setPage}
        label="Páginas das minhas denúncias"
      />
    </section>
  );
}
