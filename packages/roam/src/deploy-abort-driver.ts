import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { actionId, canonicalJson, parseRequest, type Request } from './deploy-wire';
import { privateBytes } from './fleet-observe';
import { settle, recoverOutcome } from './deploy-action';
import { openRun, transition, type Entry, type FleetEvent, type FleetRun } from './fleet-record';
import { pinnedRequest, publishRestoreIntent, type PreconditionSource } from './fleet-step';
import type { Action } from './fleet-order';
import type { SitePipeline } from './deploy-driver';

export type AbortGuard = {publication:'not-started'|'started'|'unknown';settled:boolean;affected:readonly string[]};
export type AbortSite = SitePipeline & {
  /** Authenticate the saved old pin, exclusion, affected owners and publication state from the run. */
  authorizeAbort(run:FleetRun,failed:Entry,request:Request|null):Promise<AbortGuard|null>;
  /** Pin canonical restore inputs, including the original pause and continuation references. */
  restoreInputs(run:FleetRun,failed:Entry,action:Action):Promise<string>;
};
export type AbortDriverPorts = {sites:ReadonlyMap<string,SitePipeline>;preconditions:PreconditionSource};
export type AbortAnswer = Extract<FleetEvent,{kind:'abort'}> | (Entry['result'] & {kind:'hold'|'observe'}) | null;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);

/** A retry only settles the durable action; it never launches an old grant again. */
export function createRestoreBeforePublication(ports:AbortDriverPorts):(run:FleetRun,failed:Entry)=>Promise<AbortAnswer> {
  return async (initial,failed)=>{
    let run=await openRun(initial.directory);
    if (run.spec.version!==2 || run.specSha256!==initial.specSha256) return null;
    const target=failed.intent.target, candidate=ports.sites.get(target), site=run.targets.find(t=>t.target===target);
    if (!candidate || typeof (candidate as Partial<AbortSite>).authorizeAbort!=='function' || typeof (candidate as Partial<AbortSite>).restoreInputs!=='function') return null;
    const pipeline=candidate as AbortSite;
    const original=site?.history.find(e=>e.intent.action===failed.intent.action);
    if (!site || !pipeline || !original || !same(original,failed) || site.abort || original.result?.kind!=='failed' ||
        !['pause','stop'].includes(original.intent.step) || site.history.some(e=>e.intent.step==='install')) return null;
    const hasUnsettled=(current:FleetRun)=>current.targets.some(t=>t.history.some(e=>
      (!e.result || e.result.kind==='observe' || e.result.kind==='hold') && !(t.target===target && e.restoreOf===original.intent.action)));
    if (hasUnsettled(run)) return null;
    async function guard(request:Request|null) {
      const current=await openRun(run.directory), state=current.targets.find(t=>t.target===target);
      if (current.specSha256!==run.specSha256 || current.revision!==run.revision || !state || state.abort ||
          state.history.some(e=>e.intent.step==='install') || hasUnsettled(current)) return null;
      const proof=await pipeline.authorizeAbort(current,original!,request);
      if (!proof || proof.publication!=='not-started' || !proof.settled || !Array.isArray(proof.affected) ||
          new Set(proof.affected).size!==proof.affected.length || proof.affected.some(id=>!run.spec.homes.some(h=>h.machine===target && h.sessionId===id)) ||
          original!.intent.step==='pause' && proof.affected.length) return null;
      return proof;
    }
    let proof=await guard(null);
    if (!proof) return null;
    let latest=site.history.at(-1), fresh=false;
    if (!latest || latest.intent.action===original.intent.action || latest.restoreOf===original.intent.action && latest.result?.kind==='hold') {
      const action:Action={target,step:'resume',operationId:actionId(run.spec.run,target,'resume',run.specSha256,site.history.length)};
      const inputsSha256=await pipeline.restoreInputs(run,original,action);
      if (!/^[a-f0-9]{64}$/.test(inputsSha256)) throw Error('not-authorized');
      const current=await openRun(run.directory);
      if (current.revision!==run.revision || current.specSha256!==run.specSha256) throw Error('revision-conflict');
      run=await transition(run.directory,run.revision,{kind:'restore-intent',target,step:'resume',action:action.operationId,
        failed:original.intent.action,inputsSha256});
      latest=run.targets.find(t=>t.target===target)!.history.at(-1)!; fresh=true;
    }
    if (!latest || latest.restoreOf!==original.intent.action) return null;
    if (latest.result?.kind==='success') {
      if (!latest.result.receiptSha256) return null;
      return {...original.intent,kind:'abort',reason:original.result.reason as 'busy'|'explicit-failure',affected:[...proof.affected],
        digest:latest.result.digest,restore:{action:latest.intent.action,receiptSha256:latest.result.receiptSha256}};
    }
    if (latest.result && latest.result.kind!=='observe') return null;
    const action:Action={target,step:'resume',operationId:latest.intent.action};
    const outbox=join(run.directory,'outbox',`${action.operationId}.json`);
    let q:Request;
    if (fresh) {
      q=pinnedRequest(run,action);
      try {run=await publishRestoreIntent(run,action,ports.preconditions);}
      catch {
        return transition(run.directory,run.revision,{...latest.intent,kind:'hold',reason:'unavailable'}).then(()=>({...latest!.intent,kind:'hold',reason:'unavailable'} as const));
      }
      try {
        proof=await guard(q);
        if (!proof) throw Error('not-authorized');
        await pipeline.upload(run,q);
        proof=await guard(q);
        if (!proof) throw Error('not-authorized');
        await (pipeline.route ?? pipeline.ctx.local!).startJob(pipeline.ctx.site,q,pipeline.ctx.stage,pipeline.ctx.verify);
      } catch { /* The original grant might have reached the worker; only settle it. */ }
    } else {
      if (!lstatSync(outbox,{throwIfNoEntry:false})) {
        const hold={...latest.intent,kind:'hold',reason:'unavailable'} as const;
        await transition(run.directory,run.revision,hold);return hold;
      }
      q=parseRequest(privateBytes(outbox,65536));
      if (q.action!==latest.intent.action || q.target!==target || q.revision!==latest.revision || q.nonce!==latest.nonce || q.inputsSha256!==latest.inputsSha256) throw Error('receipt-invalid');
    }
    let result=await settle(run,q,pipeline.route,pipeline.ctx);
    if (result.kind==='observe' && !pipeline.route) result=await recoverOutcome(run,q,pipeline.ctx);
    if (result.kind==='success') {
      if (await pipeline.capture(run,q,result)==='hold') result={...latest.intent,kind:'hold',reason:'evidence-conflict'};
      else {
        const receiptSha256=digest(privateBytes(join(run.directory,'evidence',q.action,'act','_receipt'),65536));
        run=await transition(run.directory,run.revision,{...result,receiptSha256});
        proof=await guard(q);
        if (!proof) return null;
        return {...original.intent,kind:'abort',reason:original.result.reason as 'busy'|'explicit-failure',affected:[...proof.affected],
          digest:result.digest,restore:{action:q.action,receiptSha256}};
      }
    }
    if (result.kind==='observe') {
      if (!latest.result) await transition(run.directory,run.revision,result);
      return {...result,kind:'observe' as const};
    }
    const hold={...latest.intent,kind:'hold',reason:result.kind==='hold'?result.reason:result.kind==='failed'?'explicit-failure':'unavailable'} as const;
    await transition(run.directory,run.revision,hold);
    return hold;
  };
}
