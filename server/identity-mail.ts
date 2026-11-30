import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mailboxRoot } from './auth.js';

interface PasswordMailBase {
  id: string;
  challengeId: string;
  orgId: string;
  userId?: string;
  hostname: string;
  to: string;
  subject: string;
  createdAt: string;
  expiresAt: string;
}
export type PasswordIdentityMail = PasswordMailBase & (
  { purpose: 'registration' | 'invitation'; code: string; link?: never }
  | { purpose: 'password_reset'; link: string; code?: never }
);

export async function writeIdentityMail(storageRoot: string, mail: PasswordIdentityMail): Promise<string> {
  const root = mailboxRoot(storageRoot), directory = join(root, mail.orgId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  await chmod(directory, 0o700);
  const path = join(directory, `${mail.id}.json`);
  try { await writeFile(path, `${JSON.stringify(mail)}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) { await unlink(path).catch(() => {}); throw error; }
  return path;
}
