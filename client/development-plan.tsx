import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  MarketplaceProgramPlan,
  MarketplaceProgramPlanItem,
  MarketplaceProgramProgress,
  MarketplaceProgramView,
} from '../server/marketplace-program-contract';
import { apiJson } from './api';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import type { ProgramCommand } from './program-resource';

const kindLabels = { milestone: 'Marco', task: 'Tarefa' };
const progressLabels = { planned: 'Planejado', in_progress: 'Em andamento', completed: 'Concluído' };
const itemLimit = 24;
const objectiveLimit = 8;
const displayDueOn = (day: string) => new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'UTC', dateStyle: 'short',
}).format(new Date(day + 'T12:00:00Z'));

function emptyItem(kind: MarketplaceProgramPlanItem['kind']): MarketplaceProgramPlanItem {
  return { id: crypto.randomUUID(), kind, title: '', description: '', dueOn: null, required: true };
}

export function DevelopmentPlan({ path, program, command, disabled, editReset }: {
  path: string; program: MarketplaceProgramView; command: ProgramCommand; disabled: boolean; editReset: number;
}) {
  const [editing, setEditing] = useState(false);
  const plan = program.plan;
  return (
    <section className="program-section" aria-labelledby="development-plan-title">
      <h3 id="development-plan-title">Diagnóstico e plano de desenvolvimento</h3>
      {plan ? (
        <>
          <PlanSummary plan={plan} />
          <h4>Marcos e tarefas desta versão</h4>
          <ul className="program-list">
            {plan.items.map(item => (
              <PlanItem key={item.id} item={item} progress={program.progress.find(entry => entry.itemId === item.id)}
                command={command} disabled={disabled} editable={program.canUpdateProgress} revision={program.revision}
                editReset={editReset} />
            ))}
          </ul>
        </>
      ) : <p>O diagnóstico e o plano serão publicados pelo mentor.</p>}
      {program.canPublishPlan && (editing ? (
        <PlanEditor key={editReset} program={program} command={command} disabled={disabled} close={() => setEditing(false)} />
      ) : (
        <div className="avulso-actions">
          <button className="button button-secondary" type="button" disabled={disabled} onClick={() => setEditing(true)}>
            {plan ? 'Preparar nova versão do plano' : 'Registrar diagnóstico e plano'}
          </button>
        </div>
      ))}
      {program.planHistory.length > 0 && <PlanHistory key={plan?.version} path={path}
        versions={program.planHistory} more={program.planHistoryHasMore} />}
    </section>
  );
}

function PlanHistory({ path, versions, more }: { path: string; versions: MarketplaceProgramPlan[]; more: boolean }) {
  const [older, setOlder] = useState<MarketplaceProgramPlan[]>([]);
  const [next, setNext] = useState(more ? versions.at(-1)?.version ?? null : null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function readOlder() {
    if (!next || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await apiJson<{ versions: MarketplaceProgramPlan[]; nextBeforeVersion: number | null }>(
        path + '/plan/history?beforeVersion=' + next,
      );
      setOlder(current => [...current, ...result.versions]);
      setNext(result.nextBeforeVersion);
    } catch (cause) {
      setError(mentorError(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <details className="program-history">
      <summary>Ver versões anteriores do plano</summary>
      <div className="program-list">
        {[...versions, ...older].map(previous => (
          <article className="program-entry" key={previous.version}>
            <PlanSummary plan={previous} />
            <ul>
              {previous.items.map(item => <li key={item.id}><ItemDefinition item={item} /></li>)}
            </ul>
          </article>
        ))}
      </div>
      <MentorError error={error} />
      {next !== null && <button className="button button-secondary" type="button" disabled={pending}
        onClick={() => void readOlder()}>Carregar versões mais antigas</button>}
    </details>
  );
}

function PlanSummary({ plan }: { plan: MarketplaceProgramPlan }) {
  return (
    <>
      <p><strong>Plano versão {plan.version}</strong> · Por {plan.authorLabel} em {mentorDate(plan.publishedAt)}.</p>
      <h4>Diagnóstico do mentor</h4>
      <p className="mentor-preserve-text">{plan.diagnosis}</p>
      <h4>Objetivos do plano</h4>
      <ul>{plan.objectives.map(objective => <li key={objective}>{objective}</li>)}</ul>
    </>
  );
}

function ItemDefinition({ item }: { item: MarketplaceProgramPlanItem }) {
  return (
    <>
      <p><strong>{item.title}</strong> · {kindLabels[item.kind]} {item.required ? 'obrigatório' : 'opcional'}.</p>
      {item.description && <p className="mentor-preserve-text">{item.description}</p>}
      {item.dueOn && <p>Prazo <time dateTime={item.dueOn}>{displayDueOn(item.dueOn)}</time>.</p>}
    </>
  );
}

function PlanItem({ item, progress, command, disabled, editable, revision, editReset }: {
  item: MarketplaceProgramPlanItem; progress?: MarketplaceProgramProgress; command: ProgramCommand;
  disabled: boolean; editable: boolean; revision: number; editReset: number;
}) {
  return (
    <li className="program-entry">
      <ItemDefinition item={item} />
      <p><strong>{progressLabels[progress?.status ?? 'planned']}</strong>
        {progress && <> · Por {progress.authorLabel} em {mentorDate(progress.updatedAt)}.</>}
      </p>
      {progress?.response && <p className="mentor-preserve-text">{progress.response}</p>}
      {editable && <ProgressEditor key={editReset} item={item} progress={progress} command={command}
        disabled={disabled} revision={revision} />}
    </li>
  );
}

function ProgressEditor({ item, progress, command, disabled, revision }: {
  item: MarketplaceProgramPlanItem; progress?: MarketplaceProgramProgress; command: ProgramCommand;
  disabled: boolean; revision: number;
}) {
  const [draft, setDraft] = useState<{ revision: number; status: MarketplaceProgramProgress['status']; response: string } | null>(null);
  const formId = useId();
  const status = draft?.status ?? progress?.status ?? 'planned';
  const response = draft?.response ?? progress?.response ?? '';

  function update(fields: Partial<Pick<NonNullable<typeof draft>, 'status' | 'response'>>) {
    setDraft({ revision: draft?.revision ?? revision, status, response, ...fields });
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    if (await command('/progress', draft.revision, { itemId: item.id, status, response: response.trim() }, 'Progresso registrado.')) {
      setDraft(null);
    }
  }

  return (
    <details className="program-history">
      <summary>Atualizar progresso</summary>
      <form className="program-form" aria-label={'Atualizar progresso · ' + item.title} onSubmit={submit}>
        <fieldset disabled={disabled}>
          <label>
            <span id={formId + '-status'}>Situação do item</span>
            <select aria-labelledby={formId + '-status'} value={status} onChange={event => update({ status: event.target.value as typeof status })}>
              <option value="planned">Planejado</option>
              <option value="in_progress">Em andamento</option>
              <option value="completed">Concluído</option>
            </select>
          </label>
          <label>
            <span id={formId + '-response'}>Seu relato de progresso</span>
            <textarea aria-labelledby={formId + '-response'} value={response} rows={2} maxLength={2000}
              onChange={event => update({ response: event.target.value })} />
          </label>
          <button className="button button-secondary" type="submit" disabled={!draft}>Salvar progresso</button>
        </fieldset>
      </form>
    </details>
  );
}

function PlanEditor({ program, command, disabled, close }: {
  program: MarketplaceProgramView; command: ProgramCommand; disabled: boolean; close: () => void;
}) {
  const [source] = useState(program);
  const [diagnosis, setDiagnosis] = useState(source.plan?.diagnosis ?? '');
  const [objectives, setObjectives] = useState((source.plan?.objectives ?? source.objectives).join('\n'));
  const [items, setItems] = useState(() => source.plan?.items ?? [emptyItem('milestone'), emptyItem('task')]);
  const [validation, setValidation] = useState('');
  const formId = useId();
  const published = new Set(source.plan?.items.map(item => item.id));
  const withProgress = new Set(program.progress.map(item => item.itemId));

  function changeItem(id: string, fields: Partial<MarketplaceProgramPlanItem>) {
    setItems(current => current.map(item => item.id === id ? { ...item, ...fields } : item));
    setValidation('');
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const lines = objectives.split('\n').map(value => value.normalize('NFC').trim()).filter(Boolean);
    const distinct = new Set(lines);
    if (!lines.length || lines.length > objectiveLimit || lines.some(value => value.length > 180) || distinct.size !== lines.length) {
      setValidation('Informe de um a oito objetivos distintos, com até 180 caracteres por linha.');
      return;
    }
    if (!items.some(item => item.kind === 'milestone' && item.required)
      || !items.some(item => item.kind === 'task' && item.required)) {
      setValidation('Inclua pelo menos um marco obrigatório e uma tarefa obrigatória.');
      return;
    }
    setValidation('');
    const normalized = items.map(item => ({ ...item, title: item.title.trim(), description: item.description.trim() }));
    if (await command('/plan', source.revision, { diagnosis: diagnosis.trim(), objectives: lines, items: normalized }, 'Versão do plano publicada.')) close();
  }

  return (
    <form className="program-form program-entry" aria-label="Publicar diagnóstico e plano" onSubmit={submit}>
      <fieldset disabled={disabled}>
        <legend>{source.plan ? 'Nova versão do plano' : 'Diagnóstico e primeira versão do plano'}</legend>
        <label>
          <span id={formId + '-diagnosis'}>Diagnóstico</span>
          <textarea aria-labelledby={formId + '-diagnosis'} required value={diagnosis} rows={4} maxLength={3000}
            onChange={event => setDiagnosis(event.target.value)} />
        </label>
        <label>
          <span id={formId + '-objectives'}>Objetivos do plano</span>
          <textarea aria-labelledby={formId + '-objectives'} required value={objectives} rows={3} maxLength={1447}
            onChange={event => setObjectives(event.target.value)} />
        </label>
        <p className="avulso-muted">Escreva um objetivo por linha.</p>
        {source.plan && <p>Para revisar um item sem progresso, retire o anterior e adicione um novo.</p>}
        <div className="program-list">
          {items.map((item, index) => published.has(item.id) ? (
            <div className="program-entry" key={item.id}>
              <ItemDefinition item={item} />
              {withProgress.has(item.id)
                ? <p className="avulso-muted">O progresso deste item acompanha a nova versão.</p>
                : <button className="button button-text" type="button"
                  onClick={() => setItems(current => current.filter(entry => entry.id !== item.id))}>
                  Retirar {item.title} desta versão
                </button>}
            </div>
          ) : (
            <fieldset className="program-entry" key={item.id}>
              <legend>{kindLabels[item.kind]} {index + 1}</legend>
              <label>
                {item.kind === 'task' ? 'Título da tarefa' : 'Título do marco'}
                <input required value={item.title} maxLength={160} onChange={event => changeItem(item.id, { title: event.target.value })} />
              </label>
              <label>
                Descrição
                <textarea value={item.description} rows={2} maxLength={1000}
                  onChange={event => changeItem(item.id, { description: event.target.value })} />
              </label>
              <label>
                Prazo
                <input type="date" value={item.dueOn ?? ''} onChange={event => changeItem(item.id, { dueOn: event.target.value || null })} />
              </label>
              <label className="booking-choice">
                <input type="checkbox" checked={item.required} onChange={event => changeItem(item.id, { required: event.target.checked })} />
                Obrigatório para a revisão final
              </label>
              <button className="button button-text" type="button"
                onClick={() => setItems(current => current.filter(entry => entry.id !== item.id))}>Retirar item</button>
            </fieldset>
          ))}
        </div>
        <div className="avulso-actions">
          <button className="button button-secondary" type="button" disabled={items.length >= itemLimit}
            onClick={() => setItems(current => [...current, emptyItem('milestone')])}>Adicionar marco</button>
          <button className="button button-secondary" type="button" disabled={items.length >= itemLimit}
            onClick={() => setItems(current => [...current, emptyItem('task')])}>Adicionar tarefa</button>
        </div>
        {validation && <p className="avulso-save-error" role="alert">{validation}</p>}
        <div className="avulso-actions">
          <button className="button button-primary" type="submit">Publicar versão do plano</button>
          <button className="button button-text" type="button" onClick={close}>Fechar edição</button>
        </div>
      </fieldset>
    </form>
  );
}
