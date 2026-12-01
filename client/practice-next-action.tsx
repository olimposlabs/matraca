import { Link } from 'react-router';
import { ArrowRight } from 'lucide-react';
import type { PracticeNextAction as NextPracticeAction } from '../server/client-practice-insights';
import './practice-routine.css';

export function taskPracticePath(task: { id: string }) { return `/app/recordings?${new URLSearchParams({ practiceTaskId: task.id })}`; }
export function NextPractice({ action, context = 'UM PRÓXIMO PASSO POSSÍVEL' }: { action: NextPracticeAction; context?: string }) {
  const destination = action.kind === 'resume_routine' ? '/app/routine' : action.kind === 'practice_task' ? taskPracticePath({ id: action.taskId }) : action.kind === 'practice_goal' ? `/app/recordings?goalId=${action.goalId}` : '/app/recordings';
  const reason = action.kind === 'resume_routine' ? 'Sua rotina está pausada. Retome quando fizer sentido para você.' : action.kind === 'practice_task' ? 'Esta é sua tarefa pendente com o prazo mais próximo; tarefas sem prazo vêm depois.' : action.kind === 'practice_goal' ? 'Você não tem tarefas pendentes. Seu objetivo atual pode orientar a próxima fala.' : 'Você não tem tarefa pendente nem objetivo preenchido. Uma prática livre é um começo possível.';
  return <article className="avulso-card practice-next-action"><span className="eyebrow">{context}</span><h2>{action.kind === 'practice_task' ? action.title : action.kind === 'practice_goal' ? action.objective : action.kind === 'resume_routine' ? 'Retomar no seu ritmo' : 'Começar uma prática livre'}</h2><p>{reason}</p><div className="avulso-actions"><Link className="button button-primary" to={destination}>{action.kind === 'resume_routine' ? 'Ver minha rotina' : 'Praticar agora'}<ArrowRight size={16} aria-hidden="true" /></Link>{action.kind !== 'free_practice' && <Link className="button button-text" to="/app/recordings">Prática livre</Link>}</div></article>;
}
