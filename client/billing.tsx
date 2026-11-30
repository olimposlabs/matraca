import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { CircleCheck, FileText, Plus, ReceiptText, RefreshCw, Trash2 } from 'lucide-react';
import { apiJson, ApiError } from './api';
import { AuthenticatedArea, LogoutButton, useAuth } from './auth';
import './billing.css';

type Tier = { from: number; to: number | null; unitPriceCents: number };
type PriceTable = { mode: 'volume' | 'progressive'; tiers: Tier[] };
type Licenses = { organizationCents: number; schoolCents: number; studentCents: number };
type Contract = { id: string; effectiveFrom: string; revision: number; licenses: Licenses; credits: PriceTable; extraTerms: string; createdAt: string };
type Preview = {
  consumptionMonth: string; licenseMonth: string; totalCents: number; adjustmentsCents: number;
  provisional: boolean; clockAdvancedBeyondRealTime: boolean; observedUntil: string; cutoff: string;
  usage: { consumedCredits: number; refundedCredits: number; netCredits: number; pricing: { totalCents: number; mode: string } };
  licenses: { schools: number; students: number; totalCents: number };
  lines: { kind: string; month: string; quantity: number; unitPriceCents: number; subtotalCents: number }[];
  adjustments: { id?: string; reason: string; amountCents: number }[];
};
type PeriodPreviewResult = { preview: Preview } & (
  { closedInvoiceId: null; closureAvailable: boolean } | { closedInvoiceId: string }
);
type Invoice = { id: string; consumptionMonth: string; totalCents: number; state: 'open' | 'settled'; closedAt: string; settledAt: string | null; snapshot: Preview };
type InvoiceDetail = { invoice: Invoice; adjustments: { id: string; reason: string; amountCents: number; appliedInvoiceId: string | null }[]; settlement: { createdAt: string; amountCents: number } | null };
type Org = { id: string; name: string; kind: string };
const currency = (cents: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
const dateTime = (value: string) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
const errorMessage = (error: unknown) => error instanceof ApiError ? error.message : 'Não foi possível concluir esta operação. Tente novamente.';
function currentMonth() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  return `${parts.find(part => part.type === 'year')!.value}-${parts.find(part => part.type === 'month')!.value}`;
}
function moneyInput(value: number) { return (value / 100).toFixed(2); }
function cents(value: string): number {
  const normalized = value.trim().replace(',', '.');
  if (!/^-?\d+(\.\d{1,2})?$/.test(normalized)) throw new Error('Informe valores em reais com até duas casas decimais.');
  const negative = normalized.startsWith('-'), [whole, fraction = ''] = normalized.replace('-', '').split('.');
  const amount = (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))) * (negative ? -1n : 1n);
  if (amount < -BigInt(Number.MAX_SAFE_INTEGER) || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('O valor informado excede o limite permitido.');
  return Number(amount);
}

export function BillingPage({ central = false }: { central?: boolean }) {
  return <AuthenticatedArea area={central ? 'backoffice' : 'admin'}><BillingConsole central={central} /></AuthenticatedArea>;
}
function BillingConsole({ central }: { central: boolean }) {
  const { org, user } = useAuth();
  const [orgs, setOrgs] = useState<Org[]>([]), [orgId, setOrgId] = useState('');
  const [error, setError] = useState<string | null>(null), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!central) return;
    const controller = new AbortController(); setError(null);
    void apiJson<{ orgs: Org[] }>('/api/backoffice/orgs', { signal: controller.signal }).then(result => setOrgs(result.orgs.filter(item => item.kind === 'partner'))).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [central, attempt]);
  if (!central && (!user?.roles.includes('org_admin') || org?.kind !== 'partner')) return <section className="container billing-page"><h1>Faturamento da organização</h1><p>Esta área está disponível ao administrador da organização parceira.</p></section>;
  const selected = central ? orgs.find(item => item.id === orgId) : org;
  return <section className="container billing-page"><div className="organization-heading"><div><span className="eyebrow">{central ? 'OPERAÇÃO MATRACA' : org?.name}</span><h1>Uma conta que faz sentido.</h1><p>Licenças do próximo mês, práticas do mês encerrado e ajustes com histórico.</p></div><LogoutButton /></div>
    <div className="billing-simulation"><ReceiptText size={22} /><p><strong>Faturamento simulado do piloto.</strong> Nenhuma cobrança é enviada ao banco ou a um meio de pagamento.</p></div>
    {central && <div className="organization-form billing-org"><label>Organização parceira<select aria-label="Organização parceira" value={orgId} onChange={event => setOrgId(event.target.value)}><option value="">Selecione uma organização</option>{orgs.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>{error && <p className="form-error" role="alert">{error}<button type="button" className="button button-text" onClick={() => setAttempt(value => value + 1)}>Tentar novamente</button></p>}</div>}
    {selected ? <BillingWorkspace key={selected.id} central={central} prefix={central ? `/api/backoffice/billing/orgs/${selected.id}` : '/api/billing'} /> : <div className="billing-empty"><FileText size={32} /><h2>Escolha uma organização.</h2><p>Os contratos e demonstrativos são separados por parceiro.</p></div>}
  </section>;
}
function BillingWorkspace({ central, prefix }: { central: boolean; prefix: string }) {
  const [tab, setTab] = useState<'preview' | 'invoices' | 'contracts'>('invoices');
  const [contracts, setContracts] = useState<Contract[]>([]), [coverage, setCoverage] = useState<string | null>(null);
  const [invoices, setInvoices] = useState<{ items: Invoice[]; total: number } | null>(null), [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const reload = () => setRevision(value => value + 1);
  useEffect(() => {
    const controller = new AbortController(); setError(null);
    void Promise.all([apiJson<{ items: Contract[]; coverage: { trackedSince: string } | null }>(`${prefix}/contracts`, { signal: controller.signal }), apiJson<{ items: Invoice[]; total: number }>(`${prefix}/invoices?page=${page}&pageSize=10`, { signal: controller.signal })]).then(([rules, bills]) => { setContracts(rules.items); setCoverage(rules.coverage?.trackedSince ?? null); setInvoices(bills); }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [prefix, page, revision]);
  const changed = (message: string) => { setNotice(message); reload(); };
  return <>{notice && <p className="organization-inline-success" role="status"><CircleCheck size={18} />{notice}</p>}{error && <p className="form-error" role="alert">{error}<button type="button" className="button button-text" onClick={reload}>Tentar novamente</button></p>}
    <div className="education-tabs" aria-label="Faturamento">{([{ value: 'invoices', label: 'Faturas' }, { value: 'preview', label: 'Prévia mensal' }, { value: 'contracts', label: 'Contratos e preços' }] as const).map(item => <button key={item.value} type="button" aria-pressed={tab === item.value} onClick={() => { setTab(item.value); setSelected(null); }}>{item.label}</button>)}</div>
    {tab === 'preview' && <PeriodPreview prefix={prefix} central={central} onClosed={id => { changed('Competência fechada e demonstrativo preservado.'); setSelected(id); setTab('invoices'); }} />}
    {tab === 'contracts' && <><div className="billing-section-title"><h2>Valores por vigência</h2><p>{coverage ? `Histórico de elegibilidade disponível desde ${dateTime(coverage)}.` : 'Consultando início do histórico…'} O corte usa o horário de São Paulo.</p></div>{central ? <ContractEditor prefix={prefix} contracts={contracts} changed={changed} reload={reload} /> : <ContractHistory contracts={contracts} />}</>}
    {tab === 'invoices' && (selected ? <><button type="button" className="button button-text" onClick={() => setSelected(null)}>← Todas as faturas</button><InvoicePanel key={`${selected}-${revision}`} prefix={prefix} id={selected} central={central} changed={changed} /></> : <div className="billing-panel"><h2>Demonstrativos fechados</h2>{!invoices ? <p role="status">Carregando faturas…</p> : <><div className="billing-invoices">{invoices.items.map(item => <article key={item.id}><span className="billing-file"><FileText size={24} /></span><div><strong>Consumo de {item.consumptionMonth}</strong><span>Fechado em {dateTime(item.closedAt)}</span></div><span className={`organization-status ${item.state === 'settled' ? 'active' : 'suspended'}`}>{item.state === 'settled' ? 'Liquidada · simulação' : 'Em aberto'}</span><strong>{currency(item.totalCents)}</strong><button type="button" className="button button-secondary" onClick={() => setSelected(item.id)}>Ver demonstrativo</button></article>)}</div>{!invoices.items.length && <p className="billing-empty">Nenhuma competência fechada. Consulte a prévia para conferir o período.</p>}<div className="education-pagination"><span>{invoices.total} faturas · página {page}</span><div><button type="button" className="button button-secondary" disabled={page === 1} onClick={() => setPage(value => value - 1)}>Anterior</button><button type="button" className="button button-secondary" disabled={page * 10 >= invoices.total} onClick={() => setPage(value => value + 1)}>Próxima</button></div></div></>}</div>)}
  </>;
}
function PeriodPreview({ prefix, central, onClosed }: { prefix: string; central: boolean; onClosed: (id: string) => void }) {
  const [month, setMonth] = useState(currentMonth), [result, setResult] = useState<PeriodPreviewResult | null>(null);
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
  async function load(event: FormEvent) {
    event.preventDefault();
    setPending(true); setError(null); setResult(null);
    try { setResult(await apiJson<PeriodPreviewResult>(`${prefix}/preview?month=${month}`)); }
    catch (reason) { setError(errorMessage(reason)); } finally { setPending(false); }
  }

  async function close() {
    if (!central || !result || result.closedInvoiceId !== null || !result.closureAvailable || pending) return;
    setPending(true); setError(null);
    try {
      const closed = await apiJson<{ invoice: Invoice }>(`${prefix}/close`, { method: 'POST', body: { month: result.preview.consumptionMonth } });
      onClosed(closed.invoice.id);
    } catch (reason) { setError(errorMessage(reason)); } finally { setPending(false); }
  }

  return <div className="billing-panel">
    <h2>Confira a competência</h2>
    <form className="organization-form billing-month-form" onSubmit={event => void load(event)}>
      <label>Mês do consumo<input type="month" value={month} onChange={event => { setMonth(event.target.value); setResult(null); }} required disabled={pending} /></label>
      <button type="submit" className="button button-primary" disabled={pending}><RefreshCw size={16} />{pending ? 'Consultando…' : 'Consultar prévia'}</button>
    </form>
    {error && <p className="form-error" role="alert">{error}</p>}
    {result && <>
      <Statement preview={result.preview} />
      {result.closedInvoiceId !== null ? <p className="billing-note">Este demonstrativo já foi fechado. Os valores preservam o registro original.</p> : <>
        {result.preview.provisional && <p className="billing-note">Competência em andamento. Os valores podem mudar até o fechamento.</p>}
        {central && (result.closureAvailable ?
          <button type="button" className="button button-primary" disabled={pending} onClick={() => void close()}>Fechar competência simulada</button> :
          !result.preview.provisional && <p className="billing-note">O fechamento segue o corte real de {dateTime(result.preview.cutoff)} no horário de São Paulo.</p>)}
      </>}
    </>}
  </div>;
}
const lineLabels: Record<string, string> = { organization_license: 'Licença da organização', school_license: 'Escolas ativas', student_license: 'Alunos elegíveis', credit_usage: 'Créditos consumidos' };
function Statement({ preview }: { preview: Preview }) {
  return <div className="billing-statement"><div className="billing-totals"><article><span>Licenças de {preview.licenseMonth}</span><strong>{currency(preview.licenses.totalCents)}</strong><small>{preview.licenses.schools} escolas · {preview.licenses.students} alunos</small></article><article><span>Consumo de {preview.consumptionMonth}</span><strong>{currency(preview.usage.pricing.totalCents)}</strong><small>{preview.usage.consumedCredits} consumidos − {preview.usage.refundedCredits} estornados = {preview.usage.netCredits} líquidos</small></article><article className="billing-total"><span>{preview.totalCents < 0 ? 'Saldo a favor' : 'Total do demonstrativo'}</span><strong>{currency(Math.abs(preview.totalCents))}</strong><small>{preview.totalCents < 0 ? 'Crédito financeiro da organização' : 'Inclui ajustes registrados'}</small></article></div>
    <div className="billing-table-scroll"><table><caption>Composição por competência</caption><thead><tr><th>Descrição</th><th>Competência</th><th>Quantidade</th><th>Valor unitário</th><th>Subtotal</th></tr></thead><tbody>{preview.lines.map((line, index) => <tr key={`${line.kind}-${index}`}><td>{lineLabels[line.kind] ?? 'Parcela'}</td><td>{line.month}</td><td>{line.quantity}</td><td>{currency(line.unitPriceCents)}</td><td>{currency(line.subtotalCents)}</td></tr>)}</tbody></table></div>
    {preview.adjustments.length > 0 && <div className="billing-adjustments"><h3>Ajustes nesta competência</h3>{preview.adjustments.map((item, index) => <p key={item.id ?? index}><span>{item.reason}</span><strong>{currency(item.amountCents)}</strong></p>)}</div>}
    {preview.clockAdvancedBeyondRealTime && <p className="billing-note">Relógio financeiro avançado para simulação. A apuração usa os eventos já registrados; mudanças futuras de alunos e escolas não são presumidas.</p>}
  </div>;
}
function InvoicePanel({ prefix, id, central, changed }: { prefix: string; id: string; central: boolean; changed: (message: string) => void }) {
  const [detail, setDetail] = useState<InvoiceDetail | null>(null), [error, setError] = useState<string | null>(null), [pending, setPending] = useState(false), [attempt, setAttempt] = useState(0);
  const [amount, setAmount] = useState(''), [reason, setReason] = useState(''), [adjustmentKey, setAdjustmentKey] = useState(() => crypto.randomUUID());
  const [settlementKey] = useState(() => crypto.randomUUID());
  useEffect(() => { const controller = new AbortController(); setError(null); void apiJson<InvoiceDetail>(`${prefix}/invoices/${id}`, { signal: controller.signal }).then(setDetail).catch(failure => { if (!controller.signal.aborted) setError(errorMessage(failure)); }); return () => controller.abort(); }, [prefix, id, attempt]);
  async function adjust(event: FormEvent) { event.preventDefault(); setPending(true); setError(null); try { const amountCents = cents(amount); if (!amountCents) throw new Error('O ajuste deve ter valor diferente de zero.'); await apiJson(`${prefix}/invoices/${id}/adjustments`, { method: 'POST', body: { clientKey: adjustmentKey, amountCents, reason } }); changed('Ajuste registrado. Ele será aplicado uma vez em uma próxima competência elegível.'); } catch (failure) { setError(failure instanceof ApiError ? failure.message : failure instanceof Error ? failure.message : errorMessage(failure)); } finally { setPending(false); } }
  async function settle() { setPending(true); setError(null); try { await apiJson(`${prefix}/invoices/${id}/settle`, { method: 'POST', body: { eventId: settlementKey } }); changed('Liquidação simulada registrada. Nenhuma transação externa foi realizada.'); } catch (failure) { setError(errorMessage(failure)); } finally { setPending(false); } }
  return <div className="billing-panel">{error && <p className="form-error" role="alert">{error}<button type="button" className="button button-text" onClick={() => setAttempt(value => value + 1)}>Recarregar demonstrativo</button></p>}{!detail ? <p role="status">Carregando demonstrativo…</p> : <><div className="billing-section-title"><h2>Consumo de {detail.invoice.consumptionMonth}</h2><p>Fechado em {dateTime(detail.invoice.closedAt)} · {detail.invoice.state === 'settled' ? 'Liquidado em simulação' : 'Em aberto'}</p></div><Statement preview={detail.invoice.snapshot} />{detail.adjustments.length > 0 && <div className="billing-adjustments"><h3>Histórico de ajustes relacionados</h3>{detail.adjustments.map(item => <p key={item.id}><span>{item.reason}<small>{item.appliedInvoiceId ? 'Aplicado em demonstrativo' : 'Aguardando próxima competência'}</small></span><strong>{currency(item.amountCents)}</strong></p>)}</div>}{detail.settlement && <p className="billing-note">Liquidação simulada de {currency(detail.settlement.amountCents)} em {dateTime(detail.settlement.createdAt)}.</p>}
    {central && <div className="billing-actions"><section><h3>Liquidação</h3><p>Registre a confirmação fictícia de pagamento deste demonstrativo.</p><button type="button" className="button button-primary" disabled={pending || detail.invoice.state === 'settled'} onClick={() => void settle()}>{detail.invoice.state === 'settled' ? 'Liquidação já registrada' : 'Simular liquidação'}</button></section><form className="organization-form" onSubmit={event => void adjust(event)}><h3>Ajuste rastreável</h3><p>A fatura original é preservada. Um valor negativo gera abatimento na próxima apuração elegível.</p><label>Valor do ajuste (R$)<input inputMode="decimal" value={amount} onChange={event => { setAmount(event.target.value); setAdjustmentKey(crypto.randomUUID()); }} placeholder="-10,00" required disabled={pending} /></label><label>Motivo<textarea value={reason} onChange={event => { setReason(event.target.value); setAdjustmentKey(crypto.randomUUID()); }} maxLength={1000} required disabled={pending} /></label><button type="submit" className="button button-secondary" disabled={pending}>Registrar ajuste</button></form></div>}
  </>}</div>;
}
function ContractHistory({ contracts, select }: { contracts: Contract[]; select?: (contract: Contract) => void }) {
  return <div className="billing-contract-history">{contracts.length === 0 ? <p className="billing-empty">Nenhum contrato publicado.</p> : contracts.map(item => <article className="billing-panel" key={item.id}><div className="billing-section-title"><h3>Desde {item.effectiveFrom} · revisão {item.revision}</h3>{select && <button type="button" className="button button-secondary" onClick={() => select(item)}>Usar como base</button>}</div><p>Organização: <strong>{currency(item.licenses.organizationCents)}</strong> · escola: <strong>{currency(item.licenses.schoolCents)}</strong> · aluno: <strong>{currency(item.licenses.studentCents)}</strong> por mês.</p><p>Consumo {item.credits.mode === 'volume' ? 'por volume: a faixa alcançada vale para todos os créditos.' : 'progressivo: cada faixa precifica apenas sua parcela.'}</p><ul>{item.credits.tiers.map(tier => <li key={tier.from}>{tier.from} a {tier.to ?? '∞'} créditos: {currency(tier.unitPriceCents)} por crédito</li>)}</ul>{item.extraTerms && <p className="billing-terms">{item.extraTerms}</p>}</article>)}</div>;
}
type TierDraft = { from: string; to: string; price: string };
function ContractEditor({ prefix, contracts, changed, reload }: { prefix: string; contracts: Contract[]; changed: (message: string) => void; reload: () => void }) {
  const [month, setMonth] = useState(currentMonth), [revision, setRevision] = useState(0), [mode, setMode] = useState<'volume' | 'progressive'>('volume');
  const [organization, setOrganization] = useState('1000.00'), [school, setSchool] = useState('100.00'), [student, setStudent] = useState('1.00');
  const [tiers, setTiers] = useState<TierDraft[]>([{ from: '1', to: '', price: '1.00' }]), [terms, setTerms] = useState('');
  const [quantity, setQuantity] = useState('100'), [schools, setSchools] = useState('3'), [students, setStudents] = useState('50');
  const [quote, setQuote] = useState<{ consumption: { totalCents: number }; licenses: { totalCents: number }; totalCents: number } | null>(null);
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null), [conflict, setConflict] = useState(false);
  function select(item: Contract) { if (pending) return; setMonth(item.effectiveFrom); setRevision(item.revision); setMode(item.credits.mode); setOrganization(moneyInput(item.licenses.organizationCents)); setSchool(moneyInput(item.licenses.schoolCents)); setStudent(moneyInput(item.licenses.studentCents)); setTiers(item.credits.tiers.map(tier => ({ from: String(tier.from), to: tier.to === null ? '' : String(tier.to), price: moneyInput(tier.unitPriceCents) }))); setTerms(item.extraTerms); setQuote(null); setError(null); setConflict(false); }
  function payload() { return { licenses: { organizationCents: cents(organization), schoolCents: cents(school), studentCents: cents(student) }, credits: { mode, tiers: tiers.map(tier => ({ from: Number(tier.from), to: tier.to === '' ? null : Number(tier.to), unitPriceCents: cents(tier.price) })) }, extraTerms: terms }; }
  async function act(event: FormEvent, publish: boolean) { event.preventDefault(); setPending(true); setError(null); setConflict(false); try { const input = payload(); if (publish) { const saved = await apiJson<{ contract: Contract }>(`${prefix}/contracts`, { method: 'POST', body: { ...input, effectiveFrom: month, expectedRevision: revision } }); setRevision(saved.contract.revision); changed('Versão contratual publicada. Faturas fechadas mantêm seus valores.'); } else { setQuote(await apiJson(`${prefix}/contracts/preview`, { method: 'POST', body: { licenses: input.licenses, credits: input.credits, quantity: Number(quantity), schools: Number(schools), students: Number(students) } })); } } catch (failure) { setError(failure instanceof Error ? failure.message : errorMessage(failure)); setConflict(failure instanceof ApiError && failure.status === 409); } finally { setPending(false); } }
  const updateTier = (index: number, field: keyof TierDraft, value: string) => { setTiers(current => current.map((tier, position) => position === index ? { ...tier, [field]: value } : tier)); setQuote(null); };
  return <div className="billing-contract-layout"><form className="organization-form billing-panel" onSubmit={event => void act(event, true)}><h3>Publicar valores por competência</h3><p>Selecione uma versão abaixo para revisar sua vigência, ou escolha um mês futuro para uma nova versão.</p><fieldset disabled={pending}><div className="billing-fields"><label>Vigência a partir de<input type="month" value={month} onChange={event => { setMonth(event.target.value); setRevision(0); setQuote(null); }} required /></label><label>Organização / mês (R$)<input inputMode="decimal" value={organization} onChange={event => { setOrganization(event.target.value); setQuote(null); }} required /></label><label>Escola / mês (R$)<input inputMode="decimal" value={school} onChange={event => { setSchool(event.target.value); setQuote(null); }} required /></label><label>Aluno / mês (R$)<input inputMode="decimal" value={student} onChange={event => { setStudent(event.target.value); setQuote(null); }} required /></label></div><label>Modo de cobrança por crédito<select value={mode} onChange={event => { setMode(event.target.value as 'volume' | 'progressive'); setQuote(null); }}><option value="volume">Volume · faixa alcançada para todos</option><option value="progressive">Progressivo · preço de cada parcela</option></select></label><h4>Faixas de consumo</h4><p>Comece em 1, sem lacunas. Na última faixa, deixe o limite final vazio.</p>{tiers.map((tier, index) => <div className="billing-tier" key={index}><label>De<input aria-label={`Faixa ${index + 1}: início`} type="number" min={1} step={1} required value={tier.from} onChange={event => updateTier(index, 'from', event.target.value)} /></label><label>Até<input aria-label={`Faixa ${index + 1}: fim`} type="number" min={1} step={1} value={tier.to} placeholder="Sem limite" onChange={event => updateTier(index, 'to', event.target.value)} /></label><label>Preço (R$)<input aria-label={`Faixa ${index + 1}: preço`} inputMode="decimal" required value={tier.price} onChange={event => updateTier(index, 'price', event.target.value)} /></label><button type="button" className="button button-text" aria-label={`Remover faixa ${index + 1}`} disabled={tiers.length === 1} onClick={() => { setTiers(current => current.filter((_, position) => position !== index)); setQuote(null); }}><Trash2 size={18} /></button></div>)}<button type="button" className="button button-secondary" onClick={() => { setTiers(current => [...current, { from: '', to: '', price: '' }]); setQuote(null); }}><Plus size={16} />Adicionar faixa</button><label>Condições adicionais<textarea value={terms} maxLength={2000} onChange={event => setTerms(event.target.value)} /></label><div className="billing-simulator"><h4>Conferir valores de exemplo</h4><div className="billing-fields"><label>Créditos<input type="number" min={0} step={1} required value={quantity} onChange={event => { setQuantity(event.target.value); setQuote(null); }} /></label><label>Escolas<input type="number" min={0} step={1} required value={schools} onChange={event => { setSchools(event.target.value); setQuote(null); }} /></label><label>Alunos<input type="number" min={0} step={1} required value={students} onChange={event => { setStudents(event.target.value); setQuote(null); }} /></label></div><button type="button" className="button button-secondary" onClick={event => void act(event, false)}>Calcular exemplo</button>{quote && <p role="status">Licenças {currency(quote.licenses.totalCents)} + consumo {currency(quote.consumption.totalCents)} = <strong>{currency(quote.totalCents)}</strong></p>}</div></fieldset>{error && <p className="form-error" role="alert">{error}</p>}{conflict && <p className="billing-note">Seu formulário foi preservado. Recarregue as versões e escolha “Usar como base” para retomar a revisão vigente.<button type="button" className="button button-text" onClick={reload}>Recarregar versões</button></p>}<button type="submit" className="button button-primary" disabled={pending}>{pending ? 'Processando…' : 'Publicar contrato'}</button></form><div><h3>Histórico contratual</h3><ContractHistory contracts={contracts} select={select} /></div></div>;
}
