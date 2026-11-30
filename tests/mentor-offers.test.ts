import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { allServices,completeOffer,createMentorOfferFixture,offerProfessional,ownOffers } from './mentor-offer-fixture.js';
import { newOfferDraft,type OfferDraft } from '../server/mentor-offer-schema.js';
import type { OwnOffer } from '../server/mentor-offers.js';

describe('AV07 ofertas próprias, versões e publicação',()=>{
  let f:Awaited<ReturnType<typeof createMentorOfferFixture>>;
  beforeAll(async()=>{f=await createMentorOfferFixture();});
  afterAll(async()=>{await f?.close();});
  const offer=(response:{json:<T>()=>T})=>response.json<{offer:OwnOffer}>().offer;

  it('rascunho parcial tem preview legível e não publica condições ausentes',async()=>{
    const user=await f.approved(),created=await f.create(user,newOfferDraft('human_review'));
    expect(created.statusCode).toBe(201);const draft=offer(created);
    expect(draft).toMatchObject({status:'draft',revision:1,draftRevision:1,published:null,publicVisible:false,pendingChanges:true});
    const preview=await f.preview(user,draft.id);expect(preview.document).toBeNull();expect(preview.publishable).toBe(false);
    expect(preview.issues.map(item=>item.path)).toContain('priceCents');
    expect((await f.publish(user,draft)).statusCode).toBe(400);
    expect((await f.db.query('SELECT 1 FROM mentor_offer_versions WHERE offer_id=$1',[draft.id])).rowCount).toBe(0);
  });

  it.each(allServices)('publica %s com condições tipadas e conserva a disponibilidade por serviço',async service=>{
    const user=await f.approved(),draft=offer(await f.create(user,completeOffer(service))),response=await f.publish(user,draft);
    expect(response.statusCode).toBe(200);const published=offer(response);
    expect(published).toMatchObject({status:'published',revision:2,draftRevision:1,pendingChanges:false,publicVisible:true});
    expect(published.published?.document).toMatchObject({serviceType:service,currency:'BRL',priceCents:10000,policyVersion:'marketplace-demo-v1'});
    expect(published.published?.document.terms.length).toBeGreaterThan(0);
    const capabilities=(await f.call(user,'/api/marketplace/capabilities')).json();
    expect(capabilities.services).toEqual({ private_lesson: false, human_review: true, development_mentoring: false });
    expect(capabilities.capabilities).toMatchObject({publishOffers:true,submitProposals:true,contractServices:false,accessClientMaterials:false});
    expect((await f.db.query('SELECT 1 FROM wallets WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT 1 FROM evaluation_requests WHERE student_id=$1',[user.userId])).rowCount).toBe(0);
  });

  it('edição mantém publicação anterior; republicação conserva versão e termos históricos',async()=>{
    const user=await f.approved();let current=offer(await f.publish(user,offer(await f.create(user))));
    const original=current.published;
    const identical=offer(await f.saveOffer(user,current,current.draft));expect(identical.revision).toBe(current.revision);
    current=offer(await f.saveOffer(user,current,{...current.draft,title:'Nova oferta',priceCents:20000}));
    expect(current).toMatchObject({status:'published',revision:3,draftRevision:2,pendingChanges:true,publicVisible:true});
    expect(current.published).toEqual(original);
    current=offer(await f.publish(user,current));expect(current.published?.version).toBe(2);expect(current.published?.document.priceCents).toBe(20000);
    const history=await f.call(user,`${ownOffers}/${current.id}/versions?pageSize=1`);
    expect(history.json()).toMatchObject({page:1,pageSize:1,hasMore:true});expect(history.json().versions[0].version).toBe(2);
    const older=(await f.call(user,`${ownOffers}/${current.id}/versions?page=2&pageSize=1`)).json();expect(older.versions).toEqual([original]);
    const noop=offer(await f.publish(user,current));expect(noop.revision).toBe(current.revision);
  });

  it('retomar conserva versão anterior mesmo com rascunho alterado; arquivo é terminal',async()=>{
    const user=await f.approved();let current=offer(await f.publish(user,offer(await f.create(user))));
    current=offer(await f.transition(user,current,'pause'));expect(current).toMatchObject({status:'paused',publicVisible:false,pendingChanges:false,draftRevision:1});
    current=offer(await f.saveOffer(user,current,{...current.draft,priceCents:30000}));
    current=offer(await f.transition(user,current,'resume'));expect(current).toMatchObject({status:'published',pendingChanges:true,publicVisible:true});
    expect(current.published?.document.priceCents).toBe(10000);expect(current.published?.version).toBe(1);
    current=offer(await f.transition(user,current,'archive'));expect(current).toMatchObject({status:'archived',publicVisible:false});
    for(const response of [await f.saveOffer(user,current,current.draft),await f.publish(user,current),await f.transition(user,current,'resume')]) expect(response.statusCode).toBe(409);
    expect((await f.call(user,`${ownOffers}/${current.id}/versions`)).json().versions).toHaveLength(1);
    expect((await f.preview(user,current.id)).publishable).toBe(false);
  });

  it('idempotência usa conteúdo normalizado da criação e preserva resultado após edição',async()=>{
    const user=await f.approved(),key=randomUUID(),draft=completeOffer();
    const first=offer(await f.create(user,draft,key));await f.saveOffer(user,first,{...draft,title:'Título editado'});
    const replay=await f.create(user,{...draft,title:`  ${draft.title}  `},key);expect(replay.statusCode).toBe(200);expect(offer(replay).id).toBe(first.id);
    expect(offer(replay).draft.title).toBe('Título editado');expect((await f.create(user,{...draft,priceCents:1},key)).statusCode).toBe(409);
  });

  it('papéis, candidaturas e perfil publicado são exigidos sem permitir promoção por payload',async()=>{
    for(const roles of [['student'],['teacher'],['org_admin']]) {
      const actor=await f.actor('matraca',roles);expect((await f.create(actor)).statusCode).toBe(403);
    }
    const operator=await f.actor('backoffice',['operator']),partner=await f.actor('partner',['teacher']);
    expect((await f.create(operator)).statusCode).toBe(403);expect((await f.create(partner)).statusCode).toBe(403);
    for(const status of ['draft','pending','rejected','suspended','approved']) {
      const actor=await f.mentor();await f.db.query('UPDATE mentor_applications SET status=$2,revision=revision+1 WHERE user_id=$1',[actor.userId,status]);
      expect((await f.create(actor)).statusCode).toBe(403);
    }
    const user=await f.approved();expect((await f.call(user,ownOffers,'POST',{clientKey:randomUUID(),draft:completeOffer(),status:'published'})).statusCode).toBe(400);
  });

  it('owner composto isola detalhe, versões e comandos inclusive outros mentores do mesmo tenant',async()=>{
    const user=await f.approved(),own=offer(await f.create(user));
    const second=await f.seedUser({org:user,roles:['mentor']});const other={...second,cookie:await f.seedSession(second)};
    await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[user.orgId,other.userId]);
    for(const path of [`/${own.id}`,`/${own.id}/preview`,`/${own.id}/versions`]) expect((await f.call(other,ownOffers+path)).statusCode).toBe(404);
    expect((await f.saveOffer(other,own,own.draft)).statusCode).toBe(404);
    expect((await f.call(other,ownOffers)).json().offers).toEqual([]);
    const elsewhere=await f.approved();expect((await f.call(elsewhere,`${ownOffers}/${own.id}`)).statusCode).toBe(404);
  });

  it('preço e condições têm limites e o serviço não muda depois da criação',async()=>{
    const user=await f.approved(),own=offer(await f.create(user));
    for(const priceCents of [0,-1,1.5,100000001]) expect((await f.create(user,{...completeOffer(),priceCents})).statusCode).toBe(400);
    expect((await f.saveOffer(user,own,completeOffer('private_lesson'))).statusCode).toBe(400);
    expect((await f.call(user,`${ownOffers}/${own.id}/publish`,'POST',{expectedRevision:1,policyVersion:'antiga'})).statusCode).toBe(409);
    expect((await f.call(user,`${ownOffers}/${own.id}/publish`,'POST',{expectedRevision:1,policyVersion:'marketplace-demo-v1',priceCents:1})).statusCode).toBe(400);
  });

  it('aprovação de novo perfil oculta oferta incompatível; rascunho pendente conserva perfil anterior',async()=>{
    const user=await f.approved();let current=offer(await f.publish(user,offer(await f.create(user))));
    const view=await f.read(user);await f.save(user,view.profile.revision,{...offerProfessional,languages:['Inglês']});await f.submit(user);
    expect((await f.readOffer(user,current.id)).publicVisible).toBe(true);
    await f.decide(f.operator,user,'approve');current=await f.readOffer(user,current.id);
    expect(current.status).toBe('published');expect(current.publicVisible).toBe(false);
    expect(current.visibilityIssues.some(item=>item.code==='language_not_approved')).toBe(true);
    expect((await f.publish(user,current)).statusCode).toBe(409);
  });

  it('suspensão pausa ofertas e reaprovação exige retomada explícita; conta cliente é preservada',async()=>{
    const user=await f.approved(['mentor','student']);let current=offer(await f.publish(user,offer(await f.create(user))));
    expect((await f.decide(f.operator,user,'suspend')).statusCode).toBe(200);current=await f.readOffer(user,current.id);
    expect(current).toMatchObject({status:'paused',publicVisible:false,revision:3,draftRevision:1});
    expect((await f.saveOffer(user,current,current.draft)).statusCode).toBe(403);
    expect((await f.call(user,'/api/me/today')).statusCode).toBe(200);
    await f.decide(f.operator,user,'reopen');await f.submit(user);await f.decide(f.operator,user,'approve');
    current=await f.readOffer(user,current.id);expect(current).toMatchObject({status:'paused',publicVisible:false});
    current=offer(await f.transition(user,current,'resume'));expect(current).toMatchObject({status:'published',publicVisible:true});
  });

  it('constraints conservam identidade, versões, estado terminal e preço em centavos',async()=>{
    const user=await f.approved();let current=offer(await f.publish(user,offer(await f.create(user))));
    for(const sql of ["UPDATE mentor_offer_versions SET price_cents=1 WHERE offer_id=$1",'DELETE FROM mentor_offer_versions WHERE offer_id=$1',
      "UPDATE mentor_offers SET service_type='private_lesson',revision=revision+1 WHERE id=$1",'DELETE FROM mentor_offers WHERE id=$1'])
      await expect(f.db.query(sql,[current.id])).rejects.toMatchObject({code:'23514'});
    current=offer(await f.transition(user,current,'archive'));
    await expect(f.db.query("UPDATE mentor_offers SET status='published',revision=revision+1 WHERE id=$1",[current.id])).rejects.toMatchObject({code:'23514'});
    const events=(await f.db.query<{metadata:Record<string,unknown>}>('SELECT metadata FROM audit_events WHERE actor_user_id=$1 AND event_type LIKE $2',[user.userId,'mentor_offer_%'])).rows;
    expect(events.length).toBe(3);for(const event of events) expect(Object.keys(event.metadata).sort()).toEqual(['offerId','revision','version']);
  });

  it('lista e versões limitam paginação e não expõem dados internos',async()=>{
    const user=await f.approved();await f.create(user);await f.create(user,completeOffer('private_lesson'));
    const first=(await f.call(user,`${ownOffers}?pageSize=1`)).json();expect(first).toMatchObject({total:2,page:1,pageSize:1});
    expect(first.offers[0]).not.toHaveProperty('fingerprint');expect(first.offers[0]).not.toHaveProperty('clientKey');expect(first.offers[0]).not.toHaveProperty('draft');
    const second=(await f.call(user,`${ownOffers}?pageSize=1&page=2`)).json();expect(second.offers[0].id).not.toBe(first.offers[0].id);
    expect((await f.call(user,`${ownOffers}?pageSize=51`)).statusCode).toBe(400);
    expect((await f.call(user,`${ownOffers}/${first.offers[0].id}/versions?pageSize=21`)).statusCode).toBe(400);
  });

  it('limite de ofertas impede criação sem bloquear replay da primeira chave',async()=>{
    const user=await f.approved(),key=randomUUID(),draft=completeOffer(),first=offer(await f.create(user,draft,key));
    await f.db.query(`INSERT INTO mentor_offers(org_id,mentor_id,service_type,draft,client_key,fingerprint)
      SELECT $1,$2,'human_review',$3,gen_random_uuid(),repeat('a',64) FROM generate_series(1,99)`,[user.orgId,user.userId,draft]);
    expect((await f.create(user)).statusCode).toBe(409);const replay=await f.create(user,draft,key);expect(replay.statusCode).toBe(200);expect(offer(replay).id).toBe(first.id);
  });

  it('não publica dados específicos de outro tipo de serviço',async()=>{
    const user=await f.approved(),draft=completeOffer();
    const forged={...draft,details:{...draft.details,meetingMinutes:50}} as OfferDraft;
    expect((await f.create(user,forged)).statusCode).toBe(400);
  });
});
