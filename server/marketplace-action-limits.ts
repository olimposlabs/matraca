import type { PoolClient } from 'pg';

export class MarketplaceInteractionError extends Error {
  constructor(public readonly statusCode:400|401|403|404|409|429,message:string){super(message);}
}
/** Accepted-action budgets share the mutation transaction. Call after authorization and replay checks. */
export async function consumeMarketplaceAction(client:PoolClient,orgId:string,actorId:string,action:string,
  scopeKey:string,maximum:number,windowSeconds:900|86400):Promise<void> {
  const result=await client.query(`INSERT INTO marketplace_action_limits(org_id,actor_id,action,scope_key,quantity,window_started_at,window_seconds)
    VALUES($1,$2,$3,$4,1,clock_timestamp(),$6)
    ON CONFLICT(org_id,actor_id,action,scope_key) DO UPDATE SET
      quantity=CASE WHEN marketplace_action_limits.window_started_at+make_interval(secs=>marketplace_action_limits.window_seconds)<=clock_timestamp()
        THEN 1 ELSE marketplace_action_limits.quantity+1 END,
      window_started_at=CASE WHEN marketplace_action_limits.window_started_at+make_interval(secs=>marketplace_action_limits.window_seconds)<=clock_timestamp()
        THEN clock_timestamp() ELSE marketplace_action_limits.window_started_at END,
      window_seconds=EXCLUDED.window_seconds
    WHERE marketplace_action_limits.window_started_at+make_interval(secs=>marketplace_action_limits.window_seconds)<=clock_timestamp()
      OR marketplace_action_limits.quantity<$5 RETURNING quantity`,[orgId,actorId,action,scopeKey,maximum,windowSeconds]);
  if(!result.rowCount) throw new MarketplaceInteractionError(429,'Aguarde antes de realizar novas interações.');
}
