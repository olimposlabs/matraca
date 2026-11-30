import { z } from 'zod';
import { offerDateSchema, OFFER_LIMITS } from './mentor-offer-schema.js';
import type { MarketplaceService } from './marketplace-access.js';

export const REQUEST_LIMITS = Object.freeze({title:100,objective:800,desiredOutcome:400,privateNotes:2000,
  language:40,availability:7,publicationDays:{min:1,max:30},maxRequests:100,maxPageSize:50});
const text=(max:number)=>z.string().refine(value=>!value.includes('\u0000'),'O texto contém caractere não permitido.')
  .transform(value=>value.normalize('NFC').trim()).pipe(z.string().max(max));
const timezone=z.string().max(80).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}},'Informe um fuso horário válido.');
export const requestDraftSchema=z.object({
  serviceType:z.enum(['private_lesson','human_review','development_mentoring']),title:text(REQUEST_LIMITS.title),
  objective:text(REQUEST_LIMITS.objective),situation:z.enum(['presentation','interview','meeting','pitch','other']),
  desiredOutcome:text(REQUEST_LIMITS.desiredOutcome),language:text(REQUEST_LIMITS.language),format:z.enum(['online','in_person']),
  desiredBy:offerDateSchema.nullable(),availability:z.array(z.object({weekday:z.number().int().min(0).max(6),
    period:z.enum(['morning','afternoon','evening'])}).strict()).max(7)
    .refine(items=>new Set(items.map(item=>`${item.weekday}:${item.period}`)).size===items.length,'Não repita períodos.'),
  timezone,budgetMaxCents:z.number().int().min(1).max(OFFER_LIMITS.priceCents.max).nullable(),
  privateNotes:text(REQUEST_LIMITS.privateNotes),publicationDays:z.number().int().min(1).max(30),
}).strict().refine(value=>value.serviceType!=='human_review'||value.format==='online',{
  path:['format'],message:'A avaliação de gravação é online.'});
export type RequestDraft=z.infer<typeof requestDraftSchema>;
export type PublicRequestSummary=Omit<RequestDraft,'privateNotes'|'publicationDays'>;
export interface RequestIssue {path:string;message:string}
export class MarketplaceRequestError extends Error {
  constructor(public readonly statusCode:400|401|403|404|409|429,message:string){super(message);}
}
export function newRequestDraft(serviceType:MarketplaceService):RequestDraft {
  return {serviceType,title:'',objective:'',situation:'other',desiredOutcome:'',language:'',format:'online',desiredBy:null,
    availability:[],timezone:'America/Sao_Paulo',budgetMaxCents:null,privateNotes:'',publicationDays:7};
}
export function normalizeRequestDraft(value:unknown):RequestDraft {
  const parsed=requestDraftSchema.safeParse(value);
  if(!parsed.success) throw new MarketplaceRequestError(400,'Confira os campos do pedido.');
  return parsed.data;
}
/** Explicit allowlist: private notes and identity never become a mentor briefing. */
export function publicRequestSummary(draft:RequestDraft):PublicRequestSummary {
  return {serviceType:draft.serviceType,title:draft.title,objective:draft.objective,situation:draft.situation,
    desiredOutcome:draft.desiredOutcome,language:draft.language,format:draft.format,desiredBy:draft.desiredBy,
    availability:draft.availability,timezone:draft.timezone,budgetMaxCents:draft.budgetMaxCents};
}
export function readPublicRequestSummary(value:unknown):PublicRequestSummary|null {
  if(!value||typeof value!=='object'||Array.isArray(value)||'privateNotes' in value||'publicationDays' in value) return null;
  const parsed=requestDraftSchema.safeParse({...value,privateNotes:'',publicationDays:7});
  return parsed.success?publicRequestSummary(parsed.data):null;
}
export function requestPublicationIssues(draft:RequestDraft):RequestIssue[] {
  const issues:RequestIssue[]=[];
  if(draft.title.length<2) issues.push({path:'title',message:'Escreva um título com pelo menos 2 caracteres.'});
  if(draft.objective.length<20) issues.push({path:'objective',message:'Explique o objetivo em pelo menos 20 caracteres.'});
  if(!draft.language) issues.push({path:'language',message:'Informe o idioma.'});
  if(draft.serviceType!=='human_review'&&!draft.availability.length) issues.push({path:'availability',message:'Indique ao menos um período para encontros.'});
  // Conservative recognition supplements the explicit preview; it is not an anonymity guarantee.
  const contact=/(?:https?:\/\/|www\.|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|(?:\+?\d[\s().-]*){10,})/iu;
  for(const path of ['title','objective','desiredOutcome','language'] as const) {
    if(contact.test(draft[path])) issues.push({path,message:'Retire contatos, links e documentos do resumo para mentores.'});
  }
  return issues;
}
