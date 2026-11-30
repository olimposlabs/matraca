import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { writeIdentityMail } from '../server/identity-mail.js';

it('inbox exibe códigos e recuperação válidos, filtra destinatário e ignora links antigos ou externos', async () => {
  const root=await mkdtemp(join(tmpdir(),'matraca-inbox-')), storage=join(root,'objects');
  const orgId=randomUUID(), host='inbox.matraca.localhost', email='pessoa@example.test';
  const base=(id=randomUUID())=>({id,challengeId:id,orgId,hostname:host,to:email,subject:'Teste sintético',
    createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+600_000).toISOString()});
  try {
    await writeIdentityMail(storage,{...base(),purpose:'registration',code:'01234567'});
    await writeIdentityMail(storage,{...base(),purpose:'invitation',code:'76543210'});
    const recovery=`http://${host}:5173/reset-password#${randomBytes(32).toString('base64url')}`;
    await writeIdentityMail(storage,{...base(),purpose:'password_reset',link:recovery});
    await writeIdentityMail(storage,{...base(),to:'outra@example.test',purpose:'registration',code:'99999999'});
    const foreign=`http://outside.example/reset-password#${randomBytes(32).toString('base64url')}`;
    await writeIdentityMail(storage,{...base(),purpose:'password_reset',link:foreign});
    const old=base();
    await writeFile(join(root,'mailbox',orgId,`${old.id}.json`),JSON.stringify({...old,purpose:'login',link:`http://${host}:5173/api/auth/consume?token=retired-secret`}),{mode:0o600});
    const {stdout}=await promisify(execFile)(process.execPath,['node_modules/tsx/dist/cli.mjs','scripts/inbox.ts','--host',host,'--email',email],
      {env:{...process.env,APP_MODE:'local',STORAGE_ROOT:storage}});
    expect(stdout).toContain('Código de cadastro: 01234567');
    expect(stdout).toContain('Código de convite: 76543210');
    expect(stdout).toContain(`Redefinir senha: ${recovery}`);
    expect(stdout).not.toContain('99999999');
    expect(stdout).not.toContain(foreign);
    expect(stdout).not.toContain('retired-secret');
    expect(stdout).not.toContain('/api/auth/consume');
  } finally { await rm(root,{recursive:true,force:true}); }
});
