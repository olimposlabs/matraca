import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import type { MarketplaceProgramCheckIn, MarketplaceProgramView } from '../server/marketplace-program-contract';
import type { MarketplaceMaterialsView } from '../server/marketplace-material-contract';
import { RequestState, useJourneyRead } from './avulso-journey';
import { mentorDate } from './mentor-shared';
import type { ProgramCommand } from './program-resource';
import { bookingDate } from './service-slots';

export function ProgramCheckIns({ path, program, command, disabled, editReset, fresh }: {
  path: string; program: MarketplaceProgramView; command: ProgramCommand; disabled: boolean; editReset: number; fresh: boolean;
}) {
  return (
    <section className="program-section" aria-labelledby="program-check-ins-title">
      <h3 id="program-check-ins-title">Check-ins</h3>
      {program.checkInWeek !== null && <p>
        Semana {program.checkInWeek} · {program.checkInsRemaining} {program.checkInsRemaining === 1 ? 'check-in disponível' : 'check-ins disponíveis'}.
      </p>}
      {program.checkIns.length ? (
        <ol className="program-list">
          {program.checkIns.map(checkIn => (
            <CheckIn key={checkIn.id} checkIn={checkIn} revision={program.revision} timeZone={program.timeZone}
              fresh={fresh} command={command} disabled={disabled} editReset={editReset} />
          ))}
        </ol>
      ) : <p>Nenhum check-in enviado.</p>}
      {program.canOpenCheckIn && (
        <CheckInEditor key={editReset} path={path} revision={program.revision} command={command} disabled={disabled} />
      )}
    </section>
  );
}

function CheckIn({ checkIn, revision, timeZone, fresh, command, disabled, editReset }: {
  checkIn: MarketplaceProgramCheckIn; revision: number; timeZone: string | null; fresh: boolean;
  command: ProgramCommand; disabled: boolean; editReset: number;
}) {
  const due = timeZone ? bookingDate(checkIn.responseDueAt, timeZone) : mentorDate(checkIn.responseDueAt);
  return (
    <li className="program-entry">
      <h4>Check-in da semana {checkIn.week}</h4>
      <p>Por {checkIn.authorLabel} em {mentorDate(checkIn.submittedAt)}.</p>
      <p className="mentor-preserve-text">{checkIn.message}</p>
      {fresh && checkIn.evidence.state === 'available' && (
        <p><a href="#service-materials-title">Consultar evidência nos materiais deste serviço</a></p>
      )}
      {fresh && checkIn.evidence.state === 'unavailable' && (
        <p className="request-notice">Evidência compartilhada indisponível. O texto do check-in continua consultável.</p>
      )}
      <p>Prazo de resposta <time dateTime={checkIn.responseDueAt}>{due}</time>.
        {checkIn.overdue && <> A resposta está em atraso.</>}
      </p>
      {checkIn.reply && <>
        <p><strong>Resposta de {checkIn.reply.authorLabel}</strong> em {mentorDate(checkIn.reply.repliedAt)}.</p>
        <p className="mentor-preserve-text">{checkIn.reply.message}</p>
      </>}
      {checkIn.canReply && <ReplyEditor key={editReset} checkInId={checkIn.id} revision={revision}
        command={command} disabled={disabled} />}
    </li>
  );
}

function CheckInEditor({ path, revision, command, disabled }: {
  path: string; revision: number; command: ProgramCommand; disabled: boolean;
}) {
  const [message, setMessage] = useState('');
  const [includeEvidence, setIncludeEvidence] = useState(false);
  const [grantId, setGrantId] = useState('');
  const [baseRevision, setBaseRevision] = useState<number | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const saved = await command('/check-ins', baseRevision ?? revision,
      { message: message.trim(), ...(grantId ? { grantId } : {}) }, 'Check-in enviado.');
    if (saved) {
      setMessage('');
      setGrantId('');
      setIncludeEvidence(false);
      setBaseRevision(null);
    }
  }
  return (
    <form className="program-form program-entry" aria-label="Enviar check-in" onSubmit={submit}>
      <fieldset disabled={disabled}>
        <legend>Novo check-in</legend>
        <label>
          Sua mensagem ao mentor
          <textarea required rows={3} maxLength={2000} value={message} onChange={event => {
            setMessage(event.target.value);
            setBaseRevision(current => current ?? revision);
          }} />
        </label>
        {includeEvidence ? (
          <EvidenceOptions path={path + '/materials'} selected={grantId} choose={value => {
            setBaseRevision(current => current ?? revision);
            setGrantId(value);
          }} />
        ) : (
          <button className="button button-text" type="button" onClick={() => setIncludeEvidence(true)}>
            Selecionar evidência compartilhada
          </button>
        )}
        <button className="button button-primary" type="submit">Enviar check-in</button>
      </fieldset>
    </form>
  );
}

function EvidenceOptions({ path, selected, choose }: { path: string; selected: string; choose: (grantId: string) => void }) {
  const label = useId();
  const request = useJourneyRead<MarketplaceMaterialsView>(path);
  if (!request.data || request.error) return <RequestState error={request.error} retry={request.retry} label="os materiais já autorizados" />;
  const grants = request.data.grants.filter(grant => grant.available);
  return (
    <>
      <label>
        <span id={label}>Evidência opcional</span>
        <select aria-labelledby={label} value={selected} onChange={event => choose(event.target.value)}>
          <option value="">Enviar somente o texto</option>
          {grants.map(grant => <option key={grant.id} value={grant.id}>
            {grant.kind === 'recording' ? 'Gravação' : 'Relatório'} · autorizado em {mentorDate(grant.grantedAt)}
          </option>)}
          {selected && !grants.some(grant => grant.id === selected) && <option value={selected}>Evidência indisponível</option>}
        </select>
      </label>
      {grants.length === 0 && <p><a href="#service-materials-title">Compartilhar um material neste pedido</a></p>}
      <button className="button button-text" type="button" onClick={request.retry}>Atualizar evidências autorizadas</button>
    </>
  );
}

function ReplyEditor({ checkInId, revision, command, disabled }: {
  checkInId: string; revision: number; command: ProgramCommand; disabled: boolean;
}) {
  const [draft, setDraft] = useState<{ revision: number; text: string } | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft && await command('/check-ins/' + checkInId + '/reply', draft.revision, { message: draft.text.trim() },
      'Resposta ao check-in enviada.')) setDraft(null);
  }
  return (
    <form className="program-form" aria-label="Responder check-in" onSubmit={submit}>
      <fieldset disabled={disabled}>
        <label>
          Resposta do mentor
          <textarea required rows={3} maxLength={2000} value={draft?.text ?? ''}
            onChange={event => setDraft({ revision: draft?.revision ?? revision, text: event.target.value })} />
        </label>
        <button className="button button-secondary" type="submit">Responder check-in</button>
      </fieldset>
    </form>
  );
}
