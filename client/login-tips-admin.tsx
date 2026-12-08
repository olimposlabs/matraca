import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router';
import { ArrowDown, ArrowLeft, ArrowUp, CircleCheck, Plus, Trash2 } from 'lucide-react';
import { loginTipLimits, type LoginTip } from '../server/login-tip-content';
import { ApiError, apiJson } from './api';
import { AuthenticatedArea } from './auth';
import './login-tips-admin.css';

type LoginTipsSettings = { tips: LoginTip[]; revision: number };
const endpoint = '/api/backoffice/login-tips';

function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : 'Não foi possível concluir esta operação. Tente novamente.';
}

export default function LoginTipsAdminPage() {
  return <AuthenticatedArea area="backoffice"><LoginTipsEditor /></AuthenticatedArea>;
}

function LoginTipsEditor() {
  const [published, setPublished] = useState<LoginTipsSettings | null>(null);
  const [draft, setDraft] = useState<LoginTip[]>([]);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const newTitle = useRef<string | null>(null);
  const saveInProgress = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setNotice('');
    void apiJson<LoginTipsSettings>(endpoint, { signal: controller.signal }).then(current => {
      if (controller.signal.aborted) return;
      setPublished(current);
      setDraft(current.tips);
      setConflict(false);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [loadAttempt]);

  const busy = loading || saving;
  const activeCount = draft.filter(tip => tip.active).length;
  const dirty = published && JSON.stringify(draft) !== JSON.stringify(published.tips);
  const reload = () => setLoadAttempt(attempt => attempt + 1);

  function edit(next: LoginTip[]) {
    setDraft(next);
    setError('');
    setNotice('');
  }

  function update(id: string, fields: Partial<Pick<LoginTip, 'title' | 'text' | 'active'>>) {
    edit(draft.map(tip => tip.id === id ? { ...tip, ...fields } : tip));
  }

  function add() {
    const id = crypto.randomUUID();
    newTitle.current = id;
    edit([...draft, { id, title: '', text: '', active: true, position: draft.length + 1 }]);
  }

  function reorder(next: LoginTip[]) {
    edit(next.map((tip, index) => ({ ...tip, position: index + 1 })));
  }

  function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    const next = [...draft];
    [next[index], next[target]] = [next[target], next[index]];
    reorder(next);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!published || busy || conflict || !dirty || saveInProgress.current) return;
    const tips = draft.map(tip => ({
      ...tip, title: tip.title.trim(), text: tip.text.replace(/[\t\r\n]+/gu, ' ').trim(),
    }));
    if (tips.some(tip => !tip.title || !tip.text)) {
      setError('Preencha o título e a mensagem de cada dica.');
      return;
    }
    saveInProgress.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const current = await apiJson<LoginTipsSettings>(endpoint, {
        method: 'PUT',
        body: { tips, expectedRevision: published.revision },
      });
      setPublished(current);
      setDraft(current.tips);
      setNotice('Alterações publicadas.');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setConflict(true);
      else setError(errorMessage(cause));
    } finally {
      saveInProgress.current = false;
      setSaving(false);
    }
  }

  return <section className="organization-page login-tips-admin container">
    <Link className="button button-text login-tips-admin-return" to="/backoffice">
      <ArrowLeft size={16} aria-hidden="true" /> Voltar para o backoffice
    </Link>
    <header className="organization-heading">
      <div>
        <h1>Dicas de login</h1>
        <p>As dicas visíveis aparecem na ordem desta lista no portal do Matraca e nos portais das organizações.</p>
      </div>
    </header>
    {error && <p className="form-error" role="alert">{error}</p>}
    {!published && (loading ? <p role="status">Carregando dicas…</p> :
      <button type="button" className="button button-secondary" onClick={reload}>Tentar novamente</button>)}
    {published && <form className="organization-form" onSubmit={save} aria-busy={busy}>
      <div className="login-tips-admin-toolbar">
        <p className="login-tips-admin-summary">
          {activeCount ? `${activeCount} de ${draft.length} dicas visíveis` : 'Nenhuma dica visível no carrossel'}
        </p>
        <div className="login-tips-admin-actions">
          <button type="button" className="button button-secondary" onClick={add} disabled={busy || draft.length >= loginTipLimits.count}>
            <Plus size={16} aria-hidden="true" /> Adicionar dica
          </button>
          <button type="submit" className="button button-primary" disabled={busy || conflict || !dirty}>
            {saving ? 'Publicando…' : 'Publicar alterações'}
          </button>
        </div>
      </div>
      {notice && <p className="organization-inline-success" role="status"><CircleCheck size={17} aria-hidden="true" /> {notice}</p>}
      {conflict && <div className="form-error">
        <p role="alert">As dicas foram atualizadas em outra sessão. Suas edições continuam nesta tela.</p>
        <button type="button" className="button button-secondary" onClick={reload} disabled={busy}>
          {loading ? 'Recarregando…' : 'Descartar edições e recarregar'}
        </button>
      </div>}
      <ol className="login-tips-admin-list">
        {draft.map((tip, index) => <li className="login-tips-admin-card" key={tip.id}>
          <fieldset disabled={busy}>
            <legend>Dica {index + 1}</legend>
            <div className="login-tips-admin-fields">
              <label>
                Título
                <input value={tip.title} onChange={event => update(tip.id, { title: event.target.value })}
                  maxLength={loginTipLimits.title} required ref={node => {
                    if (node && newTitle.current === tip.id) {
                      newTitle.current = null;
                      node.focus();
                    }
                  }} />
              </label>
              <label>
                Mensagem
                <textarea value={tip.text} onChange={event => update(tip.id, { text: event.target.value })}
                  maxLength={loginTipLimits.text} required rows={2} />
              </label>
            </div>
            <div className="login-tips-admin-item-actions">
              <label className="login-tips-admin-visible">
                <input type="checkbox" checked={tip.active} onChange={event => update(tip.id, { active: event.target.checked })} />
                Visível no carrossel
              </label>
              <div className="login-tips-admin-order-actions">
                <button type="button" className="icon-button" aria-label={`Subir dica ${index + 1}`} title="Subir" onClick={() => move(index, -1)} disabled={index === 0}>
                  <ArrowUp size={18} aria-hidden="true" />
                </button>
                <button type="button" className="icon-button" aria-label={`Descer dica ${index + 1}`} title="Descer" onClick={() => move(index, 1)} disabled={index === draft.length - 1}>
                  <ArrowDown size={18} aria-hidden="true" />
                </button>
                <button type="button" className="icon-button" aria-label={`Remover dica ${index + 1}`} title="Remover" onClick={() => reorder(draft.filter(value => value.id !== tip.id))}>
                  <Trash2 size={18} aria-hidden="true" />
                </button>
              </div>
            </div>
          </fieldset>
        </li>)}
      </ol>
    </form>}
  </section>;
}
