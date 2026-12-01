import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ArrowRight, Bell } from 'lucide-react';
import type {
  MarketplaceNotification, MarketplaceNotificationKind, MarketplaceNotificationPage as NotificationPage,
  MarketplaceNotificationPreferences, MarketplaceNotificationSide,
} from '../server/marketplace-notification-contract';
import { AuthenticatedArea, useAuth } from './auth';
import { ClientArea, RequestState, useJourneyRead } from './avulso-journey';
import { apiJson } from './api';
import { Pagination } from './mentor-offers';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import './marketplace-notifications.css';

const inboxPath = '/api/marketplace/me/notifications';
const titles: Record<MarketplaceNotificationKind, string> = {
  message_received: 'Você recebeu uma mensagem no pedido',
  proposal_received: 'Uma proposta chegou ao seu pedido de ajuda',
  proposal_selected: 'Sua proposta foi selecionada',
  order_activated: 'Pagamento simulado confirmado',
  order_cancelled: 'Pedido de serviço cancelado',
  human_review_delivered: 'Avaliação humana disponível',
  human_review_clarification_requested: 'Pedido de esclarecimento recebido',
  human_review_accepted: 'Avaliação humana aceita',
  lesson_reminder: 'Sua aula particular se aproxima',
  lesson_summary_delivered: 'Resumo da aula disponível',
  lesson_summary_accepted: 'Resumo da aula aceito',
  program_meeting_reminder: 'Um encontro da mentoria se aproxima',
  program_plan_published: 'Plano de desenvolvimento disponível',
  program_check_in: 'Check-in da mentoria recebido',
  program_check_in_reply: 'Resposta ao check-in disponível',
  program_final_published: 'Entrega final da mentoria disponível',
  program_final_accepted: 'Entrega da mentoria aceita',
};

export function MarketplaceNotificationsPage({ side = 'client' }: { side?: MarketplaceNotificationSide }) {
  const { org, user } = useAuth();
  const inbox = <Inbox key={`${org?.id}:${user?.id}:${side}`} side={side} />;
  return side === 'mentor' ? <AuthenticatedArea area="mentor">{inbox}</AuthenticatedArea> : <ClientArea>{inbox}</ClientArea>;
}

function Inbox({ side }: { side: MarketplaceNotificationSide }) {
  const [params, setParams] = useSearchParams();
  const number = Number(params.get('page') ?? 1);
  const page = Number.isSafeInteger(number) && number >= 1 && number <= 1000 ? number : 1;
  const read = useJourneyRead<NotificationPage>(`${inboxPath}?side=${side}&page=${page}&pageSize=20`);
  const preferences = useJourneyRead<MarketplaceNotificationPreferences>(`${inboxPath}/preferences`);
  const refreshInbox = read.retry;
  const refreshPreferences = preferences.retry;
  useEffect(() => {
    function onVisibility() {
      if (document.hidden) return;
      refreshInbox();
      refreshPreferences();
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [refreshInbox, refreshPreferences]);

  return (
    <section className="avulso-page container">
      <header className="avulso-heading">
        <div>
          <h1>Notificações</h1>
          <p>{side === 'mentor' ? 'Acompanhe suas propostas e seus atendimentos.' : 'Acompanhe respostas, encontros e entregas dos seus serviços.'}</p>
        </div>
        <button className="button button-secondary" type="button" onClick={refreshInbox}>Atualizar notificações</button>
      </header>
      {!preferences.data || preferences.error ? (
        <RequestState error={preferences.error} retry={refreshPreferences} label="suas preferências" />
      ) : (
        <ReminderPreference initial={preferences.data.optionalReminders} changed={refreshInbox} />
      )}
      {!read.data || read.error ? (
        <RequestState error={read.error} retry={refreshInbox} label="suas notificações" />
      ) : (
        <>
          <NotificationList key={page} data={read.data} side={side} />
          <Pagination page={page} hasMore={read.data.hasMore} label="Páginas das notificações"
            change={next => setParams({ page: String(next) })} />
        </>
      )}
    </section>
  );
}

function ReminderPreference({ initial, changed }: { initial: boolean; changed: () => void }) {
  const [enabled, setEnabled] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const busy = useRef(false);
  async function save(optionalReminders: boolean) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setError(null);
    setNotice('');
    try {
      const result = await apiJson<MarketplaceNotificationPreferences>(`${inboxPath}/preferences`, {
        method: 'PUT', body: { optionalReminders },
      });
      setEnabled(result.optionalReminders);
      setNotice('Preferência salva.');
      changed();
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  return (
    <section className="avulso-card marketplace-reminders" aria-labelledby="marketplace-reminder-title">
      <h2 id="marketplace-reminder-title">Preferências</h2>
      <label>
        <input type="checkbox" checked={enabled} disabled={saving} onChange={event => void save(event.target.checked)} />
        Lembretes opcionais
      </label>
      <p>Receba lembretes de aulas e encontros nos seus perfis de cliente e mentor.</p>
      <MentorError error={error} />
      <div role="status">{saving ? 'Salvando preferência…' : notice}</div>
    </section>
  );
}

function NotificationList({ data, side }: { data: NotificationPage; side: MarketplaceNotificationSide }) {
  const [acknowledged, setAcknowledged] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const consumed = data.notifications.filter(item => !item.readAt && acknowledged[item.id]).length;
  const unread = Math.max(0, data.unreadCount - consumed);
  async function mark(item: MarketplaceNotification) {
    if (busy.current || item.readAt || acknowledged[item.id]) return;
    busy.current = true;
    setPending(item.id);
    setError(null);
    try {
      const { readAt } = await apiJson<{ readAt: string }>(`${inboxPath}/${item.id}/read`, { method: 'POST' });
      setAcknowledged(current => ({ ...current, [item.id]: readAt }));
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      busy.current = false;
      setPending(null);
    }
  }
  const area = side === 'mentor' ? '/mentor' : '/app';
  return (
    <section aria-label="Caixa de notificações">
      <p role="status">{unread === 1 ? '1 notificação não lida' : `${unread} notificações não lidas`}.</p>
      <MentorError error={error} />
      {!data.notifications.length && <p className="avulso-card">Nenhuma notificação nesta página.</p>}
      <ul className="marketplace-notice-list">
        {data.notifications.map(item => {
          const readAt = item.readAt ?? acknowledged[item.id];
          const target = item.orderId ? `${area}/services/${item.orderId}${item.kind === 'message_received' ? '#order-conversation' : ''}`
            : item.proposalId ? `${area}/proposals/${item.proposalId}` : null;
          return (
            <li className="avulso-card marketplace-notice-item" key={item.id}>
              <Bell size={20} aria-hidden="true" />
              <div>
                <h2>{titles[item.kind]}</h2>
                <p><time dateTime={item.availableAt}>{mentorDate(item.availableAt)}</time>{readAt && ' · Lida'}</p>
                <div className="marketplace-notice-actions">
                  {target && <Link className="avulso-inline-link" to={target}>
                    {item.orderId ? 'Abrir pedido' : 'Abrir proposta'}<ArrowRight size={15} aria-hidden="true" />
                  </Link>}
                  {!readAt && <button className="button button-secondary" type="button" disabled={pending !== null}
                    onClick={() => void mark(item)}>
                    {pending === item.id ? 'Registrando leitura…' : 'Marcar como lida'}
                  </button>}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
