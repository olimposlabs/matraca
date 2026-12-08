import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { createDatabase, type Database } from '../server/db.js';
import { createPasswordProvider } from '../server/passwords.js';
import { requireRuntimeDatabase } from '../server/db-runtime.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { marketplaceMoneySnapshot } from '../server/marketplace-payment-policy.js';
import { settleMarketplaceCaseRefundTx, settleMarketplacePayment } from '../server/marketplace-payments.js';
import { authorizeMarketplacePayoutByDecisionTx } from '../server/marketplace-payouts.js';
import { quoteMarketplaceSlotTx, saveMarketplaceCalendarTx } from '../server/marketplace-calendars.js';
import { confirmMarketplaceBookingHoldTx, insertMarketplaceBookingHoldTx, readAdmissibleMarketplaceBookingHoldTx } from '../server/marketplace-bookings.js';
import { applyMarketplacePaymentEffect } from '../server/marketplace-order-transitions.js';
import type { MarketplaceOrderRow } from '../server/marketplace-order-scope.js';
import { initializeMarketplacePrivateLessonTx, openMarketplacePrivateLessonCaseTx } from '../server/marketplace-private-lessons.js';
import { initializeMarketplaceProgramTx, openMarketplaceProgramCaseTx, readMarketplaceProgramFinanceStateTx } from '../server/marketplace-programs.js';
import { enqueueMarketplaceNotificationTx } from '../server/marketplace-notifications.js';
import { buildPublishedOfferDocument, OFFER_POLICY_VERSION } from '../server/mentor-offer-policy.js';
import { newOfferDraft } from '../server/mentor-offer-schema.js';
import { startPostgresCluster } from './db-start.js';
import { localDatabaseConnection, localDatabaseNames } from '../server/local-database-config.js';
import { provisionLocalDatabase } from './provision-local-db.js';

const dockerHost = startPostgresCluster();
const runningImage = execFileSync('docker', [dockerHost, 'inspect', '--format={{.Config.Image}}', 'matraca-secure-db-postgres-1'], {
  encoding: 'utf8', timeout: 10000,
}).trim();
assert.match(runningImage, /^postgres:17-alpine@sha256:[a-f0-9]{64}$/u);
const temporary = await mkdtemp(join(tmpdir(), 'matraca-runtime-check-'));
const profiles = ['pilot', 'other'].map(name => join(temporary, name));
const bootstrap = createDatabase(localDatabaseConnection('bootstrap'));
function postgresUtility(name: string, databaseUrl: string, args: string[], input?: Buffer) {
  const url = new URL(databaseUrl);
  return execFileSync('docker', [dockerHost, 'exec', '--interactive', '--env', 'PGPASSWORD',
    'matraca-secure-db-postgres-1', name, '-h', '127.0.0.1', '-U', url.username, '-d', url.pathname.slice(1), ...args],
  { env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) }, input, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'] });
}

async function checkRuntimeTables(db: Database) {
  const catalogRights = (await db.query(`SELECT
    has_table_privilege('login_tip_catalog','SELECT') AS can_read,
    has_table_privilege('login_tip_catalog','UPDATE') AS can_update,
    has_table_privilege('login_tip_catalog','INSERT') AS can_insert,
    has_table_privilege('login_tip_catalog','DELETE') AS can_delete`)).rows[0];
  assert.deepEqual(catalogRights, { can_read: true, can_update: true, can_insert: false, can_delete: false });
  const encoded = await createPasswordProvider().hash('Senha sintética para ensaio do runtime 42!');
  await db.transaction(async client => {
    await client.query('SAVEPOINT password_runtime_probe');
    const orgId = (await client.query<{ id: string }>("SELECT id FROM orgs WHERE slug='matraca'")).rows[0].id;
    const userId = randomUUID(), challengeId = randomUUID();
    const email = `${userId}@example.test`;
    await client.query(`INSERT INTO users(id,org_id,email,name,roles,status)
      VALUES($1,$2,$3,'Ensaio de credencial',ARRAY['mentor'],'active')`, [userId, orgId, email]);
    await client.query(`INSERT INTO password_credentials(org_id,user_id,password_hash,email_verified_at)
      VALUES($1,$2,$3,clock_timestamp())`, [orgId, userId, encoded]);
    await client.query('UPDATE password_credentials SET revision=revision+1 WHERE user_id=$1', [userId]);
    assert.equal((await client.query('SELECT revision FROM password_credentials WHERE user_id=$1', [userId])).rows[0].revision, 2);
    await client.query(`INSERT INTO identity_challenges(id,org_id,hostname,user_id,purpose,recipient,secret_hash,expires_at)
      VALUES($1,$2,'localhost',$3,'password_reset',$4,$5,clock_timestamp()+interval '15 minutes')`,
    [challengeId, orgId, userId, email, createHash('sha256').update(challengeId).digest('hex')]);
    await client.query('UPDATE identity_challenges SET attempts=attempts+1 WHERE id=$1', [challengeId]);
    assert.equal((await client.query('SELECT attempts FROM identity_challenges WHERE id=$1', [challengeId])).rows[0].attempts, 1);
    await client.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [orgId, userId]);
    await client.query('DELETE FROM mentor_applications WHERE user_id=$1', [userId]);
    await client.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [orgId, userId]);
    const avatarId = randomUUID(), objectKey = `mentor-asset-probe/${orgId}/${avatarId}`;
    await client.query(`INSERT INTO mentor_assets(id,org_id,user_id,kind,object_key,content_type,width,height,byte_length)
      VALUES($1,$2,$3,'avatar',$4,'image/webp',32,32,100)`, [avatarId, orgId, userId, objectKey]);
    await client.query(`INSERT INTO mentor_profiles(org_id,user_id,avatar_asset_id,draft)
      VALUES($1,$2,$3,'{"displayName":"Ensaio sintético"}')`, [orgId, userId, avatarId]);
    await client.query(`UPDATE mentor_profiles SET review_status='pending',submitted_revision=revision
      WHERE org_id=$1 AND user_id=$2`, [orgId, userId]);
    await client.query(`INSERT INTO mentor_profile_events(org_id,user_id,profile_revision,application_revision,action,actor_org_id,actor_user_id)
      VALUES($1,$2,1,1,'submit',$1,$2)`, [orgId, userId]);
    assert.deepEqual((await client.query(`SELECT p.review_status,e.action,s.bytes::int AS bytes
      FROM mentor_profiles p JOIN mentor_profile_events e ON (e.org_id,e.user_id)=(p.org_id,p.user_id)
      JOIN mentor_assets a ON a.id=p.avatar_asset_id JOIN stored_uploads s ON s.object_key=a.object_key
      WHERE p.org_id=$1 AND p.user_id=$2`, [orgId, userId])).rows[0], { review_status: 'pending', action: 'submit', bytes: 100 });
    await client.query('UPDATE mentor_assets SET retired_at=clock_timestamp(),removed_at=clock_timestamp() WHERE id=$1', [avatarId]);
    assert.equal((await client.query('SELECT 1 FROM stored_uploads WHERE object_key=$1', [objectKey])).rowCount, 0);

    await client.query(`UPDATE mentor_profiles SET review_status='approved',submitted_revision=NULL,
      published='{}',published_revision=revision,published_at=clock_timestamp() WHERE org_id=$1 AND user_id=$2`, [orgId, userId]);
    await client.query(`UPDATE mentor_applications SET status='approved' WHERE org_id=$1 AND user_id=$2`, [orgId, userId]);
    const offerId = randomUUID();
    const offerFingerprint = createHash('sha256').update(offerId).digest('hex');
    await client.query(`INSERT INTO mentor_offers(id,org_id,mentor_id,service_type,draft,client_key,fingerprint)
      VALUES($1,$2,$3,'human_review','{"serviceType":"human_review"}',$4,$5)`,
    [offerId, orgId, userId, randomUUID(), offerFingerprint]);
    await client.query(`INSERT INTO mentor_offer_versions(org_id,offer_id,mentor_id,version,source_draft_revision,profile_published_revision,
      title,description,currency,price_cents,language,format,capacity,data)
      VALUES($1,$2,$3,1,1,1,'Oferta de ensaio','Descrição sintética da oferta profissional.','BRL',12000,'Português','online',1,'{}')`,
    [orgId, offerId, userId]);
    await client.query("UPDATE mentor_offers SET revision=revision+1,status='published',published_version=1 WHERE id=$1", [offerId]);
    assert.deepEqual((await client.query(`SELECT o.published_version,v.price_cents FROM mentor_offers o JOIN mentor_offer_versions v
      ON (v.offer_id,v.org_id,v.mentor_id,v.version)=(o.id,o.org_id,o.mentor_id,o.published_version) WHERE o.id=$1`, [offerId])).rows[0],
    { published_version: 1, price_cents: 12000 });
    await client.query('SAVEPOINT immutable_offer_version_probe');
    await assert.rejects(() => client.query('UPDATE mentor_offer_versions SET price_cents=100 WHERE offer_id=$1', [offerId]), { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT immutable_offer_version_probe');
    const lessonOfferId = randomUUID();
    await client.query(`INSERT INTO mentor_offers(id,org_id,mentor_id,service_type,draft,client_key,fingerprint)
      VALUES($1,$2,$3,'private_lesson','{"serviceType":"private_lesson"}',$4,$5)`,
    [lessonOfferId, orgId, userId, randomUUID(), offerFingerprint]);
    await client.query(`INSERT INTO mentor_offer_versions(org_id,offer_id,mentor_id,version,source_draft_revision,profile_published_revision,
      title,description,currency,price_cents,language,format,capacity,data)
      VALUES($1,$2,$3,1,1,1,'Aula de ensaio','Descrição sintética da aula particular.','BRL',8000,'Português','online',1,'{}')`,
    [orgId, lessonOfferId, userId]);
    await client.query("UPDATE mentor_offers SET revision=revision+1,status='published',published_version=1 WHERE id=$1", [lessonOfferId]);
    const programOfferId = randomUUID();
    const programDraft = {
      ...newOfferDraft('development_mentoring'), title: 'Mentoria de ensaio',
      description: 'Acompanhamento sintético para conferir o programa após restauração.',
      included: ['Diagnóstico e plano'], requiredInputs: ['Objetivo de prática'],
      objectives: ['Preparar uma apresentação'], priceCents: 16000, language: 'Português',
    };
    const programDocument = buildPublishedOfferDocument(programDraft, OFFER_POLICY_VERSION);
    await client.query(`INSERT INTO mentor_offers(id,org_id,mentor_id,service_type,draft,client_key,fingerprint)
      VALUES($1,$2,$3,'development_mentoring',$4,$5,$6)`,
    [programOfferId, orgId, userId, programDraft, randomUUID(), offerFingerprint]);
    await client.query(`INSERT INTO mentor_offer_versions(org_id,offer_id,mentor_id,version,source_draft_revision,profile_published_revision,
      title,description,currency,price_cents,language,format,capacity,data)
      VALUES($1,$2,$3,1,1,1,$4,$5,'BRL',$6,'Português','online',1,'{}')`,
    [orgId, programOfferId, userId, programDocument.title, programDocument.description, programDocument.priceCents]);
    await client.query("UPDATE mentor_offers SET revision=revision+1,status='published',published_version=1 WHERE id=$1", [programOfferId]);

    await client.query("UPDATE mentor_applications SET status='suspended' WHERE user_id=$1", [userId]);
    assert.equal((await client.query('SELECT status FROM mentor_applications WHERE user_id=$1', [userId])).rows[0].status, 'suspended');
    await client.query('DELETE FROM identity_challenges WHERE id=$1', [challengeId]);
    await client.query('DELETE FROM password_credentials WHERE user_id=$1', [userId]);
    const clientId = randomUUID(), goalId = randomUUID();
    await client.query(`INSERT INTO users(id,org_id,email,name,roles,status)
      VALUES($1,$2,$3,'Ensaio de jornada',ARRAY['student'],'active')`, [clientId, orgId, `${clientId}@example.test`]);
    const fingerprint = createHash('sha256').update(goalId).digest('hex');
    await client.query(`INSERT INTO practice_goals(id,org_id,user_id,client_key,fingerprint,objective)
      VALUES($1,$2,$3,$4,$5,'Preparar uma apresentação.')`, [goalId, orgId, clientId, randomUUID(), fingerprint]);
    await client.query(`INSERT INTO client_onboarding(org_id,user_id,intent,current_goal_id)
      VALUES($1,$2,'prepare_speech',$3)`, [orgId, clientId, goalId]);
    await client.query('UPDATE practice_goals SET revision=revision+1 WHERE id=$1', [goalId]);
    await client.query('UPDATE client_onboarding SET available_minutes=10 WHERE user_id=$1', [clientId]);
    assert.deepEqual((await client.query(`SELECT g.revision,o.available_minutes FROM client_onboarding o
      JOIN practice_goals g ON g.id=o.current_goal_id WHERE o.org_id=$1 AND o.user_id=$2`, [orgId, clientId])).rows[0],
    { revision: 2, available_minutes: 10 });
    await client.query('DELETE FROM client_onboarding WHERE user_id=$1', [clientId]);
    await client.query('DELETE FROM practice_goals WHERE id=$1', [goalId]);
    await client.query(`INSERT INTO practice_routines(org_id,user_id,sessions_per_week,minutes_per_session,status)
      VALUES($1,$2,3,10,'active')`, [orgId, clientId]);
    await client.query("UPDATE practice_routines SET status='paused',revision=revision+1 WHERE user_id=$1", [clientId]);
    const taskId = randomUUID(), taskKey = randomUUID();
    await client.query(`INSERT INTO practice_tasks(id,org_id,user_id,client_key,fingerprint,title)
      VALUES($1,$2,$3,$4,$5,'Preparar um argumento.')`, [taskId, orgId, clientId, taskKey, fingerprint]);
    await client.query(`INSERT INTO practice_task_events(task_id,org_id,user_id,revision,client_key,fingerprint,changed_fields,status)
      VALUES($1,$2,$3,1,$4,$5,ARRAY['created'],'planned')`, [taskId, orgId, clientId, taskKey, fingerprint]);
    assert.deepEqual((await client.query(`SELECT r.status AS routine,e.status AS task FROM practice_routines r
      JOIN practice_task_events e ON e.org_id=r.org_id AND e.user_id=r.user_id WHERE e.task_id=$1`, [taskId])).rows[0],
    { routine: 'paused', task: 'planned' });
    const requestId = randomUUID(), proposalId = randomUUID(), selectionId = randomUUID();
    await client.query(`INSERT INTO marketplace_requests(id,org_id,client_id,service_type,draft,client_key,fingerprint)
      VALUES($1,$2,$3,'human_review','{"serviceType":"human_review"}',$4,$5)`,
    [requestId, orgId, clientId, randomUUID(), offerFingerprint]);
    await client.query(`INSERT INTO marketplace_request_versions(org_id,request_id,client_id,version,source_draft_revision,summary,publication_days)
      VALUES($1,$2,$3,1,1,'{"title":"Pedido sintético"}',7)`, [orgId, requestId, clientId]);
    await client.query(`UPDATE marketplace_requests SET status='open',published_version=1,
      revision=revision+1,expires_at=clock_timestamp()+interval '7 days' WHERE id=$1`, [requestId]);
    await client.query(`INSERT INTO marketplace_proposals(id,org_id,request_id,client_id,mentor_id,current_version,client_key,fingerprint)
      VALUES($1,$2,$3,$4,$5,1,$6,$7)`, [proposalId, orgId, requestId, clientId, userId, randomUUID(), offerFingerprint]);
    await client.query(`INSERT INTO marketplace_proposal_versions(org_id,proposal_id,request_id,client_id,mentor_id,version,request_version,document,valid_until)
      VALUES($1,$2,$3,$4,$5,1,1,'{"priceCents":8000}',clock_timestamp()+interval '1 hour')`,
    [orgId, proposalId, requestId, clientId, userId]);
    await client.query(`INSERT INTO marketplace_messages(org_id,request_id,proposal_id,client_id,mentor_id,sender_id,proposal_version,body,client_key,fingerprint)
      VALUES($1,$2,$3,$4,$5,$4,1,'Mensagem de ensaio',$6,$7)`, [orgId, requestId, proposalId, clientId, userId, randomUUID(), offerFingerprint]);
    await client.query(`INSERT INTO marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version,
      client_key,fingerprint,expires_at) VALUES($1,$2,$3,$4,$5,$6,1,1,$7,$8,clock_timestamp()+interval '10 minutes')`,
    [selectionId, orgId, requestId, clientId, userId, proposalId, randomUUID(), offerFingerprint]);
    assert.deepEqual((await client.query(`SELECT s.status,m.proposal_version
      FROM marketplace_selections s JOIN marketplace_messages m ON (m.org_id,m.proposal_id)=(s.org_id,s.proposal_id)
      WHERE s.id=$1`, [selectionId])).rows[0], { status: 'reserved', proposal_version: 1 });
    await client.query('SAVEPOINT immutable_marketplace_probe');
    await assert.rejects(() => client.query("UPDATE marketplace_proposal_versions SET document='{}' WHERE proposal_id=$1", [proposalId]),
      { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT immutable_marketplace_probe');
    const block = (await client.query<{ id: string }>(`INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active)
      VALUES($1,$2,$3,true) RETURNING id`, [orgId, clientId, userId])).rows[0];
    assert.ok(block.id && block.id !== clientId && block.id !== userId);
    assert.deepEqual((await client.query(`UPDATE marketplace_blocks SET active=false,revision=revision+1,updated_at=clock_timestamp()
      WHERE org_id=$1 AND blocker_id=$2 AND id=$3 RETURNING id,active,revision`, [orgId, clientId, block.id])).rows[0],
    { id: block.id, active: false, revision: 2 });
    await client.query('SAVEPOINT block_identity_probe');
    await assert.rejects(() => client.query('UPDATE marketplace_blocks SET id=gen_random_uuid(),revision=revision+1 WHERE id=$1', [block.id]),
      { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT block_identity_probe');
    const orderId = randomUUID();
    const money = marketplaceMoneySnapshot(8000);
    await client.query(`INSERT INTO marketplace_orders
      (id,org_id,client_id,mentor_id,service_type,source_kind,request_id,request_version,proposal_id,proposal_version,
       selection_id,currency,gross_cents,commission_bps,commission_cents,mentor_cents,policy_version,
       client_key,fingerprint,checkout_expires_at,content_expires_at)
      VALUES($1,$2,$3,$4,'human_review','selection',$5,1,$6,1,$7,'BRL',$8,$9,$10,$11,$12,$13,$14,
         clock_timestamp()+interval '10 minutes',clock_timestamp()+interval '364 days')`,
    [orderId, orgId, clientId, userId, requestId, proposalId, selectionId, money.grossCents, money.commissionBps,
      money.commissionCents, money.mentorCents, money.policyVersion, randomUUID(), offerFingerprint]);
    await client.query(`INSERT INTO marketplace_order_documents(org_id,order_id,document)
      VALUES($1,$2,'{"priceCents":8000}')`, [orgId, orderId]);
    await client.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)', [orgId, orderId]);
    const receipt = { orgId, orderId, money, actor: { orgId, userId: clientId } };
    const captured = await settleMarketplacePayment(client, {
      ...receipt, eventId: randomUUID(), action: 'simulate', outcome: 'approved', orderStatus: 'awaiting_payment',
    }, async () => true);
    assert.equal(captured.effect, 'activate');
    await client.query(`UPDATE marketplace_orders SET status='awaiting_inputs',revision=revision+1,contracted_at=clock_timestamp()
      WHERE org_id=$1 AND id=$2`, [orgId, orderId]);
    const recordingId = randomUUID(), grantId = randomUUID(), leaseId = randomUUID();
    await client.query(`INSERT INTO recordings
      (id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,has_audio,has_video,container,probe,
       objective,purpose,scenario,maximum_seconds,source)
      VALUES($1,$2,$3,$4,'ensaio.wav','audio/wav',15,1000000,true,false,'wav','{}','Ensaio','free','one_on_one',300,'upload')`,
    [recordingId, orgId, clientId, `recordings/${recordingId}`]);
    await client.query(`INSERT INTO marketplace_order_materials(org_id,order_id,client_id,mentor_id,revision)
      VALUES($1,$2,$3,$4,1)`, [orgId, orderId, clientId, userId]);
    await client.query(`INSERT INTO marketplace_material_grants
      (id,org_id,order_id,client_id,mentor_id,resource_type,recording_id,purpose,notice_version,materials_revision,resource_expires_at,expires_at)
      VALUES($1,$2,$3,$4,$5,'recording',$6,'human_review','marketplace-human-material-v1',1,
        clock_timestamp()+interval '20 days',clock_timestamp()+interval '7 days')`, [grantId, orgId, orderId, clientId, userId, recordingId]);
    await client.query(`INSERT INTO marketplace_material_read_leases
      (id,org_id,order_id,grant_id,recording_id,actor_org_id,actor_user_id,lease_until,hard_expires_at)
      VALUES($1,$2,$3,$4,$5,$2,$6,clock_timestamp()+interval '4 seconds',clock_timestamp()+interval '9 seconds')`,
    [leaseId, orgId, orderId, grantId, recordingId, userId]);
    await client.query(`INSERT INTO marketplace_material_access_events
      (org_id,actor_org_id,actor_user_id,order_id,grant_id,action,outcome,bucket)
      VALUES($1,$1,$2,$3,$4,'media','allowed',date_trunc('minute',clock_timestamp()))`, [orgId, userId, orderId, grantId]);
    await client.query('UPDATE marketplace_material_read_leases SET cancelled_at=clock_timestamp() WHERE id=$1', [leaseId]);
    await client.query('SAVEPOINT grant_identity_probe');
    await assert.rejects(() => client.query('UPDATE marketplace_material_grants SET expires_at=expires_at+interval \'1 day\' WHERE id=$1', [grantId]),
      { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT grant_identity_probe');
    await client.query('SAVEPOINT human_review_probe');
    const started = (await client.query<{ started_at: Date }>(`UPDATE marketplace_orders SET
      human_review_work_started_at=clock_timestamp(),revision=revision+1,updated_at=clock_timestamp()
      WHERE org_id=$1 AND id=$2 RETURNING human_review_work_started_at AS started_at`, [orgId, orderId])).rows[0];
    await client.query(`INSERT INTO marketplace_human_reviews(org_id,order_id,client_id,mentor_id,recording_id,recording_grant_id,
      status,context,draft,inputs_accepted_at,work_started_at,delivery_due_at)
      VALUES($1,$2,$3,$4,$5,$6,'in_progress','{}','{}',$7,$7,$7::timestamptz+interval '2 days')`,
    [orgId, orderId, clientId, userId, recordingId, grantId, started.started_at]);
    await client.query(`INSERT INTO marketplace_human_review_deliveries(org_id,order_id,version,author_id,document)
      VALUES($1,$2,1,$3,'{"summary":"Ensaio humano"}')`, [orgId, orderId, userId]);
    await client.query(`UPDATE marketplace_human_reviews SET status='delivered',published_version=1,revision=2,
      delivered_at=clock_timestamp(),clarification_until=clock_timestamp()+interval '48 hours' WHERE org_id=$1 AND order_id=$2`, [orgId, orderId]);
    await client.query(`INSERT INTO marketplace_human_review_outbox(org_id,order_id,recipient_id,event_key,kind,version)
      VALUES($1,$2,$3,$4,'delivered',1)`, [orgId, orderId, clientId, `${orderId}:delivered:1`]);
    await client.query('SAVEPOINT human_delivery_immutable');
    await assert.rejects(() => client.query("UPDATE marketplace_human_review_deliveries SET document='{}' WHERE order_id=$1", [orderId]),
      { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT human_delivery_immutable');
    await client.query(`UPDATE marketplace_orders SET human_review_cancellation_pending_at=clock_timestamp(),
      human_review_cancellation_reason='client_requested',revision=revision+1,updated_at=clock_timestamp()
      WHERE org_id=$1 AND id=$2`, [orgId, orderId]);
    assert.equal((await client.query('SELECT status FROM marketplace_payments WHERE order_id=$1', [orderId])).rows[0].status, 'approved');
    await client.query('ROLLBACK TO SAVEPOINT human_review_probe');
    const refunded = await settleMarketplacePayment(client, {
      ...receipt, eventId: randomUUID(), action: 'cancel_order', orderStatus: 'awaiting_inputs',
    }, async () => false);
    assert.equal(refunded.payment.status, 'refunded');
    assert.deepEqual((await client.query(`SELECT kind,gross_delta_cents,commission_delta_cents,mentor_delta_cents
      FROM marketplace_money_entries WHERE order_id=$1 ORDER BY kind`, [orderId])).rows, [
      { kind: 'capture', gross_delta_cents: 8000, commission_delta_cents: 800, mentor_delta_cents: 7200 },
      { kind: 'full_refund', gross_delta_cents: -8000, commission_delta_cents: -800, mentor_delta_cents: -7200 },
    ]);
    await client.query('SAVEPOINT order_ledger_probe');
    await assert.rejects(() => client.query('DELETE FROM marketplace_money_entries WHERE order_id=$1', [orderId]), { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT order_ledger_probe');
    const calendar = await saveMarketplaceCalendarTx(client, orgId, userId, {
      expectedRevision: 0, timeZone: 'UTC', weekly: [{ weekday: 1, startMinute: 0, endMinute: 1440 }],
      exceptions: [], minNoticeMinutes: 0, bufferBeforeMinutes: 5, bufferAfterMinutes: 5,
    });
    assert.equal(calendar.revision, 1);
    const lessonMoney = marketplaceMoneySnapshot(8000, 'private_lesson');
    const lessonOrder = (await client.query<MarketplaceOrderRow>(`INSERT INTO marketplace_orders
      (org_id,client_id,mentor_id,service_type,source_kind,offer_id,offer_version,currency,
       gross_cents,commission_bps,commission_cents,mentor_cents,policy_version,client_key,fingerprint,
       checkout_expires_at,content_expires_at)
      VALUES($1,$2,$3,'private_lesson','offer',$4,1,'BRL',$5,$6,$7,$8,$9,$10,$11,
        clock_timestamp()+interval '15 minutes',clock_timestamp()+interval '365 days') RETURNING *`,
    [orgId, clientId, userId, lessonOfferId, lessonMoney.grossCents, lessonMoney.commissionBps,
      lessonMoney.commissionCents, lessonMoney.mentorCents, lessonMoney.policyVersion, randomUUID(), offerFingerprint])).rows[0];
    await client.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)', [orgId, lessonOrder.id]);
    await client.query(`INSERT INTO marketplace_order_documents(org_id,order_id,document)
      VALUES($1,$2,'{"serviceType":"private_lesson","priceCents":8000}')`, [orgId, lessonOrder.id]);
    const nextMonday = new Date(lessonOrder.created_at);
    nextMonday.setUTCDate(nextMonday.getUTCDate() + ((8 - nextMonday.getUTCDay()) % 7 || 7));
    nextMonday.setUTCHours(12, 0, 0, 0);
    const endsAt = new Date(nextMonday.getTime() + 30 * 60_000);
    const held = await insertMarketplaceBookingHoldTx(client, lessonOrder, {
      slot: { startsAt: nextMonday.toISOString(), endsAt: endsAt.toISOString(), timeZone: calendar.timeZone },
      calendarRevision: calendar.revision, busyStartsAt: new Date(nextMonday.getTime() - 5 * 60_000),
      busyEndsAt: new Date(endsAt.getTime() + 5 * 60_000),
    }, lessonOrder.created_at);
    assert.equal(held.status, 'held');
    const approvedAt = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
    const currentHold = await readAdmissibleMarketplaceBookingHoldTx(client, orgId, lessonOrder.id, approvedAt);
    assert.ok(currentHold);
    const lessonCapture = await settleMarketplacePayment(client, {
      ...receipt, orderId: lessonOrder.id, eventId: randomUUID(), action: 'simulate',
      outcome: 'approved', orderStatus: 'awaiting_payment',
    }, async () => true);
    const confirmed = await confirmMarketplaceBookingHoldTx(client, currentHold, approvedAt);
    await applyMarketplacePaymentEffect(client, lessonOrder, lessonCapture.effect, receipt.actor, null);
    await initializeMarketplacePrivateLessonTx(client, lessonOrder, confirmed, approvedAt);
    assert.equal((await client.query('SELECT count(*)::int AS total FROM marketplace_private_lesson_outbox WHERE order_id=$1 AND booking_id=$2',
      [lessonOrder.id, confirmed.id])).rows[0].total, 2);
    await client.query('SAVEPOINT booking_immutable_probe');
    await assert.rejects(() => client.query("UPDATE marketplace_bookings SET starts_at=starts_at+interval '1 minute' WHERE id=$1",
      [confirmed.id]), { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT booking_immutable_probe');
    await openMarketplacePrivateLessonCaseTx(client, lessonOrder, { reason: 'late_cancellation', actor: 'client' });
    assert.deepEqual((await client.query(`SELECT p.status,c.reason FROM marketplace_payments p
      JOIN marketplace_private_lesson_cases c USING(org_id,order_id) WHERE order_id=$1`, [lessonOrder.id])).rows[0],
    { status: 'approved', reason: 'late_cancellation' });

    const programMoney = marketplaceMoneySnapshot(programDocument.priceCents, 'development_mentoring');
    const programOrder = (await client.query<MarketplaceOrderRow>(`INSERT INTO marketplace_orders
      (org_id,client_id,mentor_id,service_type,source_kind,offer_id,offer_version,currency,
       gross_cents,commission_bps,commission_cents,mentor_cents,policy_version,client_key,fingerprint,
       checkout_expires_at,content_expires_at)
      VALUES($1,$2,$3,'development_mentoring','offer',$4,1,'BRL',$5,$6,$7,$8,$9,$10,$11,
        clock_timestamp()+interval '15 minutes',clock_timestamp()+interval '365 days') RETURNING *`,
    [orgId, clientId, userId, programOfferId, programMoney.grossCents, programMoney.commissionBps,
      programMoney.commissionCents, programMoney.mentorCents, programMoney.policyVersion, randomUUID(), offerFingerprint])).rows[0];
    await client.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)', [orgId, programOrder.id]);
    await client.query('INSERT INTO marketplace_order_documents(org_id,order_id,document) VALUES($1,$2,$3)',
      [orgId, programOrder.id, programDocument]);
    const programStart = new Date(nextMonday);
    programStart.setUTCHours(14);
    const quote = await quoteMarketplaceSlotTx(client, {
      orgId, mentorId: userId, durationMinutes: 50, availableFrom: null, latestEndsAt: programOrder.content_expires_at,
      programWindow: { durationWeeks: 4, responseBusinessDays: 2 },
    }, programStart.toISOString(), programOrder.created_at);
    assert.ok(quote);
    await insertMarketplaceBookingHoldTx(client, programOrder, quote, programOrder.created_at);
    const programApprovedAt = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
    const programHold = await readAdmissibleMarketplaceBookingHoldTx(client, orgId, programOrder.id, programApprovedAt);
    assert.ok(programHold);
    const programCapture = await settleMarketplacePayment(client, {
      ...receipt, orderId: programOrder.id, money: programMoney, eventId: randomUUID(), action: 'simulate',
      outcome: 'approved', orderStatus: 'awaiting_payment',
    }, async () => true);
    const firstMeeting = await confirmMarketplaceBookingHoldTx(client, programHold, programApprovedAt);
    await applyMarketplacePaymentEffect(client, programOrder, programCapture.effect, receipt.actor, null);
    await initializeMarketplaceProgramTx(client, programOrder, firstMeeting, programApprovedAt);
    assert.deepEqual((await client.query(`SELECT meeting_number,booking_id FROM marketplace_program_meetings
      WHERE order_id=$1 ORDER BY meeting_number`, [programOrder.id])).rows, [
      { meeting_number: 1, booking_id: firstMeeting.id }, { meeting_number: 2, booking_id: null },
    ]);
    await client.query(`INSERT INTO marketplace_program_plan_versions(org_id,order_id,version,author_id,author_label,document,published_at)
      VALUES($1,$2,1,$3,'Mentor de ensaio','{"diagnosis":"Ensaio"}',clock_timestamp())`, [orgId, programOrder.id, userId]);
    await client.query(`UPDATE marketplace_development_programs SET plan_version=1,activity_started_at=clock_timestamp(),
      revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND order_id=$2`, [orgId, programOrder.id]);
    await client.query('SAVEPOINT program_immutable_probe');
    await assert.rejects(() => client.query("UPDATE marketplace_program_plan_versions SET document='{}' WHERE order_id=$1", [programOrder.id]),
      { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT program_immutable_probe');
    await openMarketplaceProgramCaseTx(client, programOrder, { reason: 'cancellation_requested', actor: 'client' });
    const programState = await readMarketplaceProgramFinanceStateTx(client, programOrder);
    assert.equal(programState.activityStarted, true);
    assert.equal(programState.case?.reason, 'cancellation_requested');

    const messageId = randomUUID();
    await client.query(`INSERT INTO marketplace_order_messages
      (id,org_id,order_id,client_id,mentor_id,sender_id,revision,body,client_key,fingerprint)
      VALUES($1,$2,$3,$4,$5,$4,1,'Mensagem sintética da restauração',$6,$7)`,
    [messageId, orgId, programOrder.id, clientId, userId, randomUUID(), createHash('sha256').update(messageId).digest('hex')]);
    await client.query(`INSERT INTO marketplace_order_conversation_reads
      (org_id,order_id,client_id,mentor_id,reader_id,last_read_revision) VALUES($1,$2,$3,$4,$4,1)`,
    [orgId, programOrder.id, clientId, userId]);
    const notice = {
      kind: 'message_received' as const, orgId, recipientId: userId, recipientSide: 'mentor' as const,
      orderId: programOrder.id, sourceKey: messageId,
    };
    await enqueueMarketplaceNotificationTx(client, notice);
    await enqueueMarketplaceNotificationTx(client, notice);
    const noticeRows = (await client.query(`SELECT n.recipient_id,d.state FROM marketplace_notification_events n
      JOIN marketplace_notification_deliveries d ON (d.org_id,d.event_id)=(n.org_id,n.id)
      WHERE (n.org_id,n.order_id,n.kind)=($1,$2,'message_received')`, [orgId, programOrder.id])).rows;
    assert.deepEqual(noticeRows, [{ recipient_id: userId, state: 'queued' }]);
    await client.query(`INSERT INTO marketplace_notification_preferences(org_id,user_id,optional_reminders)
      VALUES($1,$2,false)`, [orgId, userId]);
    await client.query('SAVEPOINT paid_conversation_immutable_probe');
    await assert.rejects(() => client.query("UPDATE marketplace_order_messages SET body='Outro texto' WHERE id=$1", [messageId]),
      { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT paid_conversation_immutable_probe');

    const operationalCase = (await client.query<{ id: string; reason: string }>(`
      SELECT id,reason FROM marketplace_service_cases WHERE (org_id,order_id)=($1,$2) AND status='open'`,
    [orgId, programOrder.id])).rows[0];
    assert.equal(operationalCase.reason, 'cancellation_requested');
    const operatorOrg = (await client.query<{ id: string }>(
      "SELECT id FROM orgs WHERE kind='backoffice' ORDER BY id LIMIT 1")).rows[0].id;
    const operator = { orgId: operatorOrg, userId: randomUUID() };
    await client.query(`INSERT INTO users(id,org_id,email,name,roles,status)
      VALUES($1,$2,$3,'Operação sintética',ARRAY['operator'],'active')`,
    [operator.userId, operator.orgId, `${operator.userId}@example.test`]);
    await client.query(`INSERT INTO marketplace_curation_events
      (org_id,target_kind,target_id,owner_id,revision,publication_version,action,reason_code,
       actor_org_id,actor_id,client_key,decided_at,last_hidden_at)
      VALUES($1,'offer',$2,$3,1,1,'hide','temporary_review',$4,$5,$6,clock_timestamp(),clock_timestamp())`,
    [orgId, programOfferId, userId, operator.orgId, operator.userId, randomUUID()]);
    await client.query('SAVEPOINT restricted_curation_retention');
    await client.query("SELECT set_config('matraca.privacy_maintenance','on',true)");
    await assert.rejects(() => client.query('DELETE FROM marketplace_curation_events WHERE target_id=$1', [programOfferId]),
      { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT restricted_curation_retention');
    assert.deepEqual((await client.query('SELECT revision,action FROM marketplace_curation_events WHERE target_id=$1',
      [programOfferId])).rows, [{ revision: 1, action: 'hide' }]);
    const decisionId = randomUUID();
    await client.query(`INSERT INTO marketplace_service_case_decisions
      (id,org_id,order_id,case_id,action,release_payout,policy_version,requested_gross_cents,
       refund_remaining,balance_before_cents,actor_org_id,actor_user_id,decided_at)
      VALUES($1,$2,$3,$4,'refund',true,$5,3333,false,$6,$7,$8,clock_timestamp())`,
    [decisionId, orgId, programOrder.id, operationalCase.id, programOrder.policy_version, programMoney.grossCents,
      operator.orgId, operator.userId]);
    const partial = await settleMarketplaceCaseRefundTx(client, programOrder, {
      caseId: operationalCase.id, decisionId, actor: operator, grossCents: 3333,
    });
    assert.equal(partial.payment.status, 'approved');
    assert.deepEqual(
      [partial.refund.grossCents, partial.refund.commissionCents, partial.refund.mentorCents, partial.refund.remainingGrossCents],
      [3333, 333, 3000, programMoney.grossCents - 3333],
    );
    assert.deepEqual((await client.query(`SELECT amount_cents,origin FROM avulso_funnel_events
      WHERE org_id=$1 AND stage='simulated_refund' AND event_key=avulso_funnel_key($2)`,
    [orgId, partial.refund.entryId])).rows, [{ amount_cents: -3333, origin: 'unknown' }]);
    await client.query(`UPDATE marketplace_service_cases SET status='resolved',resolved_at=clock_timestamp(),revision=revision+1
      WHERE id=$1`, [operationalCase.id]);
    await authorizeMarketplacePayoutByDecisionTx(client, programOrder, { caseId: operationalCase.id, decisionId });
    assert.deepEqual((await client.query('SELECT state,attempts FROM marketplace_payout_jobs WHERE order_id=$1', [programOrder.id])).rows,
      [{ state: 'queued', attempts: 0 }]);
    await client.query('SAVEPOINT partial_refund_immutable_probe');
    await assert.rejects(() => client.query('DELETE FROM marketplace_money_entries WHERE id=$1', [partial.refund.entryId]), { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT partial_refund_immutable_probe');
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    // User creation also writes historical billing references. Roll back the whole synthetic probe.
    await client.query('ROLLBACK TO SAVEPOINT password_runtime_probe');
  });
}
try {
  const primary = await provisionLocalDatabase(profiles[0]);
  const originalTarget = await provisionLocalDatabase(profiles[1]);
  const targetNames = localDatabaseNames(profiles[1]);
  await bootstrap.query(`DROP DATABASE ${targetNames.name}`);
  await bootstrap.query(`DROP ROLE ${targetNames.runtime}`);
  const migrationTarget = await provisionLocalDatabase(profiles[1], { rotateRuntime: true });
  assert.ok(migrationTarget.runtimeUrl !== originalTarget.runtimeUrl, 'A rotação vale mesmo após recriar o papel.');
  for (const task of ['db:migrate', 'db:seed']) execFileSync('npm', ['run', task], {
    env: { ...process.env, DATABASE_URL: primary.runtimeUrl, MATRACA_MIGRATION_DATABASE_URL: primary.migrationUrl },
    stdio: 'inherit', timeout: 30000,
  });
  for (const task of ['db:migrate', 'db:seed']) {
    const rejected = spawnSync('npm', ['run', task], {
      env: { ...process.env, APP_MODE: 'nonlocal-validation', MATRACA_MIGRATION_DATABASE_URL: primary.migrationUrl },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(rejected.status, 1);
    assert.ok(rejected.stderr.includes('APP_MODE=local'));
  }
  const previous = createDatabase(primary.migrationUrl);
  try {
    await previous.query("UPDATE orgs SET name='Histórico sintético a preservar' WHERE slug='matraca'");
  } finally { await previous.close(); }
  const backup = postgresUtility('pg_dump', primary.migrationUrl, ['--schema=public', '--format=custom', '--no-owner', '--no-acl']);
  postgresUtility('pg_restore', migrationTarget.migrationUrl, ['--clean', '--if-exists', '--no-owner', '--no-acl', '--exit-on-error'], backup);
  const migrated = await provisionLocalDatabase(profiles[1]);
  const targetDb = createDatabase(migrated.runtimeUrl);
  try {
    await requireRuntimeDatabase(targetDb, migrated.runtimeUrl);
    await checkRuntimeTables(targetDb);
    assert.equal((await targetDb.query("SELECT name FROM orgs WHERE slug='matraca'")).rows[0].name, 'Histórico sintético a preservar');
  } finally { await targetDb.close(); }
  const replacement = await provisionLocalDatabase(profiles[1], { rotateRuntime: true });
  const restarted = await provisionLocalDatabase(profiles[1]);
  assert.ok(restarted.runtimeUrl === replacement.runtimeUrl);
  await unlink(join(profiles[1], 'migration.password'));
  const recovered = await provisionLocalDatabase(profiles[1]);
  assert.ok(recovered.migrationUrl !== restarted.migrationUrl);
  const obsolete = createDatabase(migrated.runtimeUrl);
  try { await assert.rejects(() => obsolete.query('SELECT 1'), { code: '28P01' }); }
  finally { await obsolete.close(); }
  const rotated = createDatabase(replacement.runtimeUrl);
  try { await requireRuntimeDatabase(rotated, replacement.runtimeUrl); } finally { await rotated.close(); }
  const app = await createApp({ databaseUrl: primary.runtimeUrl, storageRoot: join(temporary, 'objects') });
  const owner = createDatabase(primary.migrationUrl);
  const current = await app.db.pool.connect();
  try {
    await requireRuntimeDatabase(app.db, primary.runtimeUrl);
    await checkRuntimeTables(app.db);
    await assert.rejects(() => requireRuntimeDatabase(owner, primary.migrationUrl), /papel de runtime/u);
    const alteredRole = new URL(localDatabaseConnection('bootstrap'));
    alteredRole.pathname = new URL(primary.runtimeUrl).pathname;
    alteredRole.searchParams.set('options', `-c role=${primary.runtimeRole}`);
    const privilegedSession = createDatabase(alteredRole.href);
    try { await assert.rejects(() => requireRuntimeDatabase(privilegedSession, alteredRole.href), /papel de runtime/u); }
    finally { await privilegedSession.close(); }
    assert.equal((await app.inject({ method: 'GET', url: '/api/context', headers: { host: 'localhost' } })).statusCode, 200);
    await assert.rejects(() => app.db.query('CREATE SCHEMA synthetic_restricted_check'), { code: '42501' });
    await assert.rejects(() => app.db.query('SELECT name FROM schema_migrations LIMIT 1'), { code: '42501' });
    const privacy = await privacyPlan(owner, app.storage, {});
    await assert.rejects(() => applyPrivacy(app.db, app.storage, {}, privacy.fingerprint), /papel de migração/u);
    const foreignUrl = new URL(primary.runtimeUrl);
    foreignUrl.pathname = '/' + localDatabaseNames(profiles[1]).name;
    const foreign = createDatabase(foreignUrl.href);
    try { await assert.rejects(() => foreign.query('SELECT 1'), { code: '42501' }); }
    finally { await foreign.close(); }
    await current.query('BEGIN');
    const pid = (await current.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const active = await app.db.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND datname=current_database() AND xact_start IS NOT NULL AND state<>'idle'", [pid]);
    assert.equal(active.rowCount, 1, 'O faturamento enxerga transações da API e do worker no papel de runtime.');
    await current.query('ROLLBACK');
    process.stdout.write('Papéis isolados, identidade e jornada com runtime restrito antes e após restauração, rotação, API e faturamento conferidos.\n');
  } finally { current.release(true); await app.close(); await owner.close(); }
} finally {
  try {
    for (const profile of profiles) {
      const names = localDatabaseNames(profile);
      await bootstrap.query(`DROP DATABASE IF EXISTS ${names.name}`);
      await bootstrap.query(`DROP ROLE IF EXISTS ${names.runtime},${names.migration}`);
    }
  } finally { await bootstrap.close(); await rm(temporary, { recursive: true, force: true }); }
}
