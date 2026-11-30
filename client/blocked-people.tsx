import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { OwnBlocksPage, OwnMarketplaceBlock } from '../server/marketplace-conversation-contract';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea } from './auth';
import { ClientArea, RequestState, useJourneyRead } from './avulso-journey';
import { MentorError, mentorDate, mentorError } from './mentor-shared';
import { Pagination } from './mentor-offers';
import './marketplace-requests.css';

const path = '/api/marketplace/me/blocks';

export function BlockedPeoplePage({ mentor = false }: { mentor?: boolean }) {
  const content = <BlockedPeople mentor={mentor} />;
  return mentor ? (
    <AuthenticatedArea area="mentor">{content}</AuthenticatedArea>
  ) : (
    <ClientArea>{content}</ClientArea>
  );
}
function BlockedPeople({ mentor }: { mentor: boolean }) {
  const [params, setParams] = useSearchParams();
  const value = Number(params.get('page') ?? 1);
  const page = Number.isInteger(value) && value >= 1 && value <= 1000 ? value : 1;
  const request = useJourneyRead<OwnBlocksPage>(`${path}?page=${page}&pageSize=20`);
  const [notice, setNotice] = useState('');
  return (
    <section className="avulso-page container">
      <Link className="button button-text" to={mentor ? '/mentor/requests' : '/app/requests'}>
        {mentor ? 'Mural de pedidos de ajuda' : 'Meus pedidos de ajuda'}
      </Link>
      <h1>Pessoas bloqueadas</h1>
      <p>
        Aqui aparecem somente os bloqueios que você fez. Você pode removê-los mesmo quando a proposta ou
        conversa original não estiver mais disponível.
      </p>
      {notice && (
        <p className="request-notice" role="status">
          {notice}
        </p>
      )}
      {!request.data || request.error ? (
        <RequestState error={request.error} retry={request.retry} label="seus bloqueios" />
      ) : (
        <>
          <div className="offer-list">
            {request.data.blocks.map((block) => (
              <BlockedPerson
                key={`${block.blockId}:${block.revision}`}
                block={block}
                reload={request.retry}
                removed={() => {
                  setNotice(
                    'Seu bloqueio foi removido. Novas interações continuam sujeitas às condições do marketplace.',
                  );
                  request.retry();
                }}
              />
            ))}
            {!request.data.blocks.length && (
              <p className="avulso-card">Nenhum bloqueio feito por você nesta página.</p>
            )}
          </div>
          <Pagination
            page={page}
            hasMore={request.data.hasMore}
            label="Páginas de pessoas bloqueadas"
            change={(next) => {
              setNotice('');
              setParams({ page: String(next) });
            }}
          />
        </>
      )}
      <button
        className="button button-text"
        onClick={() => {
          setNotice('');
          request.retry();
        }}
      >
        Atualizar meus bloqueios
      </button>
    </section>
  );
}
function BlockedPerson({
  block,
  reload,
  removed,
}: {
  block: OwnMarketplaceBlock;
  reload: () => void;
  removed: () => void;
}) {
  const [confirming, setConfirming] = useState(false),
    [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false);
  async function unblock() {
    if (pending) return;
    setPending(true);
    setError(null);
    setConflict(false);
    try {
      await apiJson(`${path}/${block.blockId}/unblock`, {
        method: 'POST',
        body: { expectedRevision: block.revision },
      });
      removed();
    } catch (cause) {
      setError(mentorError(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally {
      setPending(false);
    }
  }
  return (
    <article className="avulso-card blocked-person-card" aria-labelledby={`blocked-person-${block.blockId}`}>
      <h2 id={`blocked-person-${block.blockId}`}>{block.peerLabel}</h2>
      <p>
        Bloqueio criado em {mentorDate(block.createdAt)} · Referência {block.blockId.slice(0, 8)}.
      </p>
      <p>Última alteração: {mentorDate(block.updatedAt)}.</p>
      {confirming ? (
        <div className="request-notice">
          <p>
            Remover o bloqueio que você fez desta pessoa? Isso não restaura conteúdo removido nem garante
            novas interações.
          </p>
          <div className="avulso-actions">
            <button
              className="button button-secondary"
              disabled={pending}
              onClick={() => setConfirming(false)}
            >
              Manter bloqueio
            </button>
            <button
              className="button button-primary"
              disabled={pending || conflict}
              onClick={() => void unblock()}
            >
              Confirmar desbloqueio
            </button>
          </div>
        </div>
      ) : (
        <button className="button button-secondary" onClick={() => setConfirming(true)}>
          Desbloquear pessoa
        </button>
      )}
      <MentorError error={error} conflict={conflict} reload={reload} />
    </article>
  );
}
