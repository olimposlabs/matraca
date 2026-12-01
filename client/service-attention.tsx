import type { MarketplaceOrderAction, MarketplaceOrderAttention } from '../server/marketplace-order-attention-contract';
import { mentorDate } from './mentor-shared';

export const serviceActionLabels: Record<MarketplaceOrderAction, string> = {
  payment: 'Confirmar pagamento simulado',
  checkout_expired: 'Prazo de contratação encerrado',
  operation: 'Atendimento pela operação',
  unavailable: 'Atendimento indisponível',
  share_recording: 'Compartilhar gravação para a avaliação',
  start_review: 'Iniciar avaliação humana',
  deliver_review: 'Entregar avaliação humana',
  reply_to_clarification: 'Responder ao pedido de esclarecimento',
  open_review: 'Consultar devolutiva da avaliação',
  add_meeting_location: 'Informar como participar do encontro',
  upcoming_meeting: 'Consultar o horário e o acesso ao encontro',
  report_attendance: 'Registrar presença no encontro',
  respond_to_reschedule: 'Responder à proposta de reagendamento',
  publish_lesson_summary: 'Entregar resumo da aula',
  accept_lesson_summary: 'Conferir o resumo da aula',
  publish_program_plan: 'Publicar plano de desenvolvimento',
  update_program_progress: 'Atualizar tarefas do plano',
  schedule_program_meeting: 'Agendar um encontro da mentoria',
  reply_to_check_in: 'Responder ao check-in da mentoria',
  publish_program_final: 'Entregar fechamento da mentoria',
  accept_program_final: 'Conferir entrega da mentoria',
  program_ended: 'Prazo do programa encerrado',
};

const queueStates: Record<MarketplaceOrderAttention['state'], string> = {
  action: 'Sua próxima ação',
  waiting: 'Acompanhar situação',
  operation: 'Em análise',
};

export function ServiceAttention({ attention }: { attention: MarketplaceOrderAttention }) {
  return (
    <div className="service-order-attention">
      <p><strong>{queueStates[attention.state]}</strong> · {serviceActionLabels[attention.action]}.</p>
      {attention.dueAt && (
        <p>{attention.overdue ? 'Prazo vencido' : 'Prazo'}{' '}
          <time dateTime={attention.dueAt}>{mentorDate(attention.dueAt)}</time>.
        </p>
      )}
    </div>
  );
}
