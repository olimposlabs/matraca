import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertMutation, browserCookie, SESSION_COOKIE, SESSION_SECONDS } from './auth.js';
import { createPasswordProvider, type PasswordProvider } from './passwords.js';
import { createPasswordIdentity, PASSWORD_ACCEPTED, PasswordIdentityError, verificationCookie } from './password-identity.js';

const email = z.string().trim().max(254).email().transform(value=>value.toLowerCase());
const password = z.string().max(2048);
const registerSchema = z.object({
  name: z.string().trim().min(1).max(120), email, password,
  adultConfirmed: z.literal(true), pilotTermsAccepted: z.literal(true),
}).strict();
const emailSchema = z.object({email}).strict();
const idSchema = z.object({challengeId:z.uuid()}).strict();
const codeSchema = idSchema.extend({code:z.string().regex(/^\d{8}$/u)});
const inviteSchema = codeSchema.extend({password});
const loginSchema = z.object({email,password}).strict();
const resetSchema = z.object({token:z.string().regex(/^[A-Za-z0-9_-]{43}$/u),password}).strict();
const changeSchema = z.object({currentPassword:password,newPassword:password}).strict();
const capabilitySchema = z.object({currentPassword:password}).strict();

function input<T>(request: FastifyRequest, schema: z.ZodType<T>): T {
  assertMutation(request);
  const parsed=schema.safeParse(request.body);
  if (!parsed.success) throw new PasswordIdentityError(400,'Confira os campos informados.');
  return parsed.data;
}
function codeResponse(request: FastifyRequest, reply: FastifyReply, proof: {challengeId:string;intent?:string}) {
  if (proof.intent) reply.setCookie(verificationCookie(proof.challengeId),proof.intent,{...browserCookie(request),maxAge:10*60});
  return reply.code(202).send({message:PASSWORD_ACCEPTED,challengeId:proof.challengeId});
}

export async function registerPasswordIdentity(app: FastifyInstance, provider: PasswordProvider = createPasswordProvider()) {
  const service=await createPasswordIdentity(app,provider);
  const bounded={bodyLimit:8192};
  app.post('/api/auth/register/client',bounded,async(request,reply)=>
    codeResponse(request,reply,await service.register(request,input(request,registerSchema),'student')));
  app.post('/api/auth/register/mentor',bounded,async(request,reply)=>
    codeResponse(request,reply,await service.register(request,input(request,registerSchema),'mentor')));
  app.post('/api/auth/verify-email',bounded,async(request,reply)=>{
    const value=input(request,codeSchema);
    await service.verify(request,value,'registration');
    reply.clearCookie(verificationCookie(value.challengeId),browserCookie(request));
    return reply.code(204).send();
  });
  app.post('/api/auth/resend-code',bounded,async(request,reply)=>
    codeResponse(request,reply,await service.resend(request,input(request,idSchema).challengeId)));
  app.post('/api/auth/request-invitation',bounded,async(request,reply)=>
    codeResponse(request,reply,await service.requestKnown(request,input(request,emailSchema).email,'invitation')));
  app.post('/api/auth/activate-invitation',bounded,async(request,reply)=>{
    const value=input(request,inviteSchema);
    await service.verify(request,value,'invitation');
    reply.clearCookie(verificationCookie(value.challengeId),browserCookie(request));
    return reply.code(204).send();
  });
  app.post('/api/auth/login',bounded,async(request,reply)=>{
    const value=input(request,loginSchema), result=await service.login(request,value.email,value.password);
    reply.setCookie(SESSION_COOKIE,result.sessionToken,{...browserCookie(request),maxAge:SESSION_SECONDS});
    return {destination:result.destination};
  });
  for (const [path,target] of [['enable-mentor','mentor'],['enable-client','student']] as const) {
    app.post(`/api/auth/${path}`,bounded,async(request,reply)=>{
      const value=input(request,capabilitySchema),result=await service.enableCapability(request,value.currentPassword,target);
      if (result.sessionToken) reply.setCookie(SESSION_COOKIE,result.sessionToken,{...browserCookie(request),maxAge:SESSION_SECONDS});
      return {destination:result.destination};
    });
  }
  app.post('/api/auth/forgot-password',bounded,async(request,reply)=>{
    await service.requestKnown(request,input(request,emailSchema).email,'password_reset');
    return reply.code(202).send({message:PASSWORD_ACCEPTED});
  });
  app.post('/api/auth/reset-password',bounded,async(request,reply)=>{
    const value=input(request,resetSchema);
    await service.reset(request,value.token,value.password);
    reply.clearCookie(SESSION_COOKIE,browserCookie(request));
    return reply.code(204).send();
  });
  app.post('/api/auth/change-password',bounded,async(request,reply)=>{
    const value=input(request,changeSchema);
    await service.change(request,value.currentPassword,value.newPassword);
    reply.clearCookie(SESSION_COOKIE,browserCookie(request));
    return reply.code(204).send();
  });
}
