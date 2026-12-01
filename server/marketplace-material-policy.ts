import type { PublishedOfferDocument } from './mentor-offer-schema.js';
import { MARKETPLACE_CLARIFICATION_HOURS,MARKETPLACE_RESPONSE_HOURS,type MaterialReason } from './marketplace-material-contract.js';

export const marketplaceRecordingPurposes = ['free', 'diagnostic'] as const;
const marketplaceRecordingMimeTypes = ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'video/mp4', 'video/webm'] as const;

export function isMarketplaceRecordingMimeType(mimeType: string): boolean {
  const baseType = mimeType.split(';', 1)[0].trim().toLowerCase();
  return marketplaceRecordingMimeTypes.some(allowed => allowed === baseType);
}

export function materialResourceCompatibility(document:PublishedOfferDocument,recording:{has_audio:boolean;has_video:boolean;duration_us:string}):MaterialReason|null {
 if(document.serviceType!=='human_review') return null;
 if(!document.details.supportedMedia.includes(recording.has_video?'video':'audio')) return 'media_incompatible';
 if(Number(recording.duration_us)>document.details.maxRecordingSeconds*1_000_000) return 'duration_exceeded';
 return null;
}
export function materialCoverageUntil(document:PublishedOfferDocument,now:Date):Date|null {
 return document.serviceType==='human_review'?new Date(now.getTime()+
   (document.details.deliveryHours+MARKETPLACE_CLARIFICATION_HOURS+MARKETPLACE_RESPONSE_HOURS)*3_600_000):null;
}
