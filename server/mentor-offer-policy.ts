import { OfferContractError, offerPublicationIssues, publishableOfferSchema, publishedOfferDocumentSchema,
  type OfferService, type PublishedOfferDocument } from './mentor-offer-schema.js';

export const OFFER_POLICY_VERSION = 'marketplace-demo-v1' as const;
export interface OfferPolicy { version: typeof OFFER_POLICY_VERSION; terms: readonly string[] }

const common = [
  'Condições de demonstração local, com pagamento e repasse simulados. Os valores não representam uma tabela comercial definitiva.',
  'O preço do serviço humano é informado em reais e não utiliza créditos de IA. Pagamento simulado não autoriza chamadas reais de IA.',
  'Materiais do cliente só podem ser compartilhados com autorização específica; a contratação não libera acesso automático ao histórico.',
  'Cancelamento pelo mentor permite reembolso simulado integral ou reagendamento aceito pelo cliente.',
  'Atraso, ausência, trabalho parcial, qualidade contestada ou perda de insumos exigem tratamento pela operação. Não há multa automática nem aceite por silêncio.',
] as const;
const specific: Record<OfferService, readonly string[]> = {
  private_lesson: [
    'Inclui um encontro individual com a duração indicada, resumo e próximo passo. O horário e o acesso ao encontro são definidos no pedido; disponibilidade declarada não é reserva.',
    'Não há gravação automática do encontro.',
    'Cancelamento pelo cliente com antecedência de pelo menos 24 horas do encontro tem reembolso simulado integral. Com menos de 24 horas, o caso exige decisão da operação, mesmo que a aula ainda não tenha começado.',
  ],
  human_review: [
    'Inclui análise humana de um arquivo de áudio ou vídeo até o limite indicado, com autoria, evidências, pontos fortes e prioridades.',
    'O prazo de entrega é contado em horas corridas e começa somente após pagamento confirmado e disponibilidade de mídia válida.',
    'Inclui uma rodada de esclarecimento: o cliente solicita em até 48 horas corridas após a entrega e o mentor responde em até 48 horas corridas após a solicitação.',
    'Correção por descumprimento do escopo é distinta de nova avaliação sobre outra gravação; uma nova mídia não está incluída.',
    'A mídia deve permanecer disponível até o último prazo dependente dela, incluindo esclarecimento. A contratação não prorroga sua retenção.',
    'Cancelamento pelo cliente antes de o mentor iniciar o trabalho tem reembolso simulado integral. Após o início, o caso exige decisão da operação.',
  ],
  development_mentoring: [
    'Inclui plano de desenvolvimento, metas, tarefas, marcos, os encontros e check-ins quantificados na oferta e uma revisão final.',
    'O prazo de resposta aos check-ins é contado em dias úteis conforme a oferta. O acompanhamento tem duração e quantidades limitadas; não há suporte ilimitado implícito.',
    'Os horários dos encontros são definidos no pedido; disponibilidade declarada não é reserva. Não há gravação automática.',
    'Cancelamento pelo cliente antes de qualquer atividade tem reembolso simulado integral somente se o primeiro encontro também estiver a pelo menos 24 horas. Os demais casos consideram componentes já entregues em decisão da operação.',
  ],
};

/** Server-owned policy, also safe to display in browser code. Callers cannot mutate the registry. */
export function getOfferPolicy(serviceType: OfferService): OfferPolicy {
  if (!Object.hasOwn(specific, serviceType)) throw new OfferContractError(400, 'Selecione um tipo de serviço válido.');
  return Object.freeze({ version: OFFER_POLICY_VERSION, terms: Object.freeze([...common, ...specific[serviceType]]) });
}

/** Materialize terms only on publication. Reading a stored version never calls this function. */
export function buildPublishedOfferDocument(draft: unknown, expectedPolicyVersion: string): PublishedOfferDocument {
  const parsed = publishableOfferSchema.safeParse(draft);
  if (!parsed.success) throw new OfferContractError(400, 'Complete as condições da oferta antes de publicar.', offerPublicationIssues(draft));
  const policy = getOfferPolicy(parsed.data.serviceType);
  if (expectedPolicyVersion !== policy.version) throw new OfferContractError(409, 'As condições da demonstração mudaram. Revise a prévia novamente.');
  return publishedOfferDocumentSchema.parse({ ...parsed.data, currency: 'BRL', policyVersion: policy.version, terms: [...policy.terms] });
}
