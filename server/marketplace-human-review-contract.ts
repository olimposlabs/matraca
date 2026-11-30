import { z } from 'zod';
import type { MarketplaceOrderViewer } from './marketplace-order-contract.js';
const text=z.string().trim().max(2000).refine(value=>!value.includes('\0'),'Texto inválido.');
const reviewLines=z.array(text).transform(lines=>lines.filter(line=>line.length>0)).pipe(z.array(z.string()).max(8));
export const humanReviewDocumentSchema=z.object({summary:text,strengths:reviewLines,practicePlan:reviewLines,observations:z.array(z.object({
 criterionId:z.string().min(1).max(100).refine(value=>!value.includes('\0')),level:z.number().int().min(1).max(4).nullable(),rationale:text,recommendation:text,
 evidence:z.array(z.object({startUs:z.number().int().nonnegative(),endUs:z.number().int().positive(),label:text}).strict()).max(8),
}).strict()).max(20)}).strict();
const command=z.object({expectedRevision:z.number().int().min(0).max(2147483647),clientKey:z.uuid()}).strict();
export const humanReviewStartSchema=command.extend({grantId:z.uuid()}).strict();
export const humanReviewDraftSchema=command.extend({document:humanReviewDocumentSchema}).strict();
export const humanReviewSubmitSchema=command;
export const humanReviewClarificationSchema=command.extend({message:text.min(1)}).strict();
export const humanReviewAcceptSchema=command;
export type HumanReviewDocument=z.infer<typeof humanReviewDocumentSchema>;
export type HumanReviewStartInput=z.infer<typeof humanReviewStartSchema>;
export type HumanReviewDraftInput=z.infer<typeof humanReviewDraftSchema>;
export type HumanReviewCommandInput=z.infer<typeof command>;
export type HumanReviewClarificationInput=z.infer<typeof humanReviewClarificationSchema>;
export interface HumanReviewCriterion {id:string;title:string;modality:'audio'|'visual'|'both';weight:number;descriptors:readonly string[];observable:boolean}
export interface HumanReviewContext {objective:string;rubricVersion:string;criteria:HumanReviewCriterion[];modality:'audio_only'|'video_only'|'audio_video';durationSeconds:number}
export interface HumanReviewDelivery {version:number;document:HumanReviewDocument;deliveredAt:string;authorLabel:string}
export interface HumanReviewView {
 viewer:MarketplaceOrderViewer;state:'awaiting_inputs'|'in_progress'|'delivered'|'in_revision'|'completed'|'removed';revision:number;
 availableGrantId:string|null;sourceGrantId:string|null;context:HumanReviewContext|null;draft:HumanReviewDocument|null;latest:HumanReviewDelivery|null;
 versions:{version:number;deliveredAt:string}[];clarification:string|null;workStartedAt:string|null;deliveryDueAt:string|null;
 clarificationUntil:string|null;clarificationDueAt:string|null;completedAt:string|null;
 canStart:boolean;canDraft:boolean;canDeliver:boolean;canClarify:boolean;canAccept:boolean;attentionReason:string|null;serverNow:string;
 nextPracticePath:string|null;
}
export interface HumanReviewCommandResult {review:HumanReviewView;replay:boolean}
export class HumanReviewError extends Error {constructor(public readonly statusCode:400|403|404|409,message:string){super(message);}}
export function newHumanReviewDraft(context:HumanReviewContext):HumanReviewDocument {
 return {summary:'',strengths:[],practicePlan:[],observations:context.criteria.map(c=>({criterionId:c.id,level:null,rationale:'',recommendation:'',evidence:[]}))};
}
