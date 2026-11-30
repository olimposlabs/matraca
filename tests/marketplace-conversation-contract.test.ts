import { describe,expect,it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { marketplaceBlockSchema,marketplaceMessageSchema,marketplaceReportDecisionSchema,marketplaceReportSchema } from '../server/marketplace-conversation-contract.js';

describe('marketplace interaction input boundaries',()=>{
  const message=()=>({clientKey:randomUUID(),expectedProposalVersion:1,body:'Texto da conversa.'});
  it('normalizes NFC and surrounding spaces while preserving internal multiline',()=>{
    expect(marketplaceMessageSchema.parse({...message(),body:'  Cafe\u0301\n\tOutra linha  '}).body).toBe('Café\n\tOutra linha');
  });
  it.each(['\0','x'.repeat(2001),'   '])('rejects invalid message text',body=>{
    expect(marketplaceMessageSchema.safeParse({...message(),body}).success).toBe(false);
  });
  it('rejects client-controlled authors, uploads, timestamps and organization',()=>{
    for(const field of ['senderId','attachments','createdAt','orgId']) expect(marketplaceMessageSchema.safeParse({...message(),[field]:'unexpected'}).success).toBe(false);
  });
  it('permits initial block revision zero, rejects negative or fractional revisions',()=>{
    expect(marketplaceBlockSchema.parse({expectedBlockRevision:0})).toEqual({expectedBlockRevision:0});
    for(const value of [-1,0.5]) expect(marketplaceBlockSchema.safeParse({expectedBlockRevision:value}).success).toBe(false);
  });
  it('requires a bounded reason and only permits hiding when resolving a report',()=>{
    const decision={expectedRevision:1,action:'resolve',hideMessage:true,reason:'Contexto inadequado.'};
    expect(marketplaceReportDecisionSchema.safeParse(decision).success).toBe(true);
    expect(marketplaceReportDecisionSchema.safeParse({...decision,action:'dismiss'}).success).toBe(false);
    expect(marketplaceReportDecisionSchema.safeParse({...decision,reason:'\0'}).success).toBe(false);
    expect(marketplaceReportDecisionSchema.safeParse({...decision,messageId:randomUUID()}).success).toBe(false);
  });
  it('requires an explicit proposal version and permits a proposal-level report without a message',()=>{
    const report={clientKey:randomUUID(),expectedProposalVersion:1,messageId:null,category:'privacy',description:'Contexto descrito pela pessoa.'};
    expect(marketplaceReportSchema.safeParse(report).success).toBe(true);
    expect(marketplaceReportSchema.safeParse({...report,expectedProposalVersion:0}).success).toBe(false);
    expect(marketplaceReportSchema.safeParse({...report,description:'x'.repeat(1001)}).success).toBe(false);
  });
});
