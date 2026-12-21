import { allowApplyStop, applyRestoreSettled, changedTrialSites, requireApplyUnlatched, trialSettled, trialView, type MigrationState, type Pin } from './fleet-migration';
import { canonicalJson, type Site } from './deploy-wire';
import type { TrialPolicyBindings } from './deploy-ledger-journal-bindings';
import { trialBarrier, replayTrial } from './deploy-migration-record';

type Machine=Site['machine'];
type Head={revision:number;specSha256:string;revoked:boolean};
/** Read under the existing journal lock. Revocation must survive loss of the caller. */
export type TrialPolicyIO={
  current(state:MigrationState):Promise<Head>;
  now():Promise<number>;
  refresh(state:MigrationState,pin:Pin):Promise<Pin>;
  revoke(machine:Machine,state:MigrationState):Promise<void>;
  revokeJournal(state:MigrationState):Promise<void>;
};

export function productionApplyStopPolicy(io:TrialPolicyIO):TrialPolicyBindings {
  if (!io?.current || !io.now || !io.refresh || !io.revoke || !io.revokeJournal) throw Error('apply-policy-bindings-missing');
  async function fresh(state:MigrationState,at:number,restore=false){
    requireApplyUnlatched(state);
    const head=await io.current(state),now=await io.now(),revoked=state.events.some(e=>e.kind==='revoke-permits');
    if (!head || head.revision!==state.revision || head.specSha256!==state.specSha256 || state.outcome!=='active' ||
        !Number.isSafeInteger(now) || now<at || at<state.lastAt || head.revoked!==revoked) throw Error('apply-journal-stale');
    if (restore ? !revoked || !applyRestoreSettled(state) : revoked || at<state.spec.cut.window.start || now>state.spec.cut.window.end)
      throw Error('apply-stop-not-authorized');
    return now;
  }
  return {
    async stopDriver(state){
      requireApplyUnlatched(state);
      const sites=state.spec.machines;
      return {run:state,sites,async check(){await fresh(state,state.lastAt);},stopSet:{
        async refresh(pin){
          const now=await fresh(state,state.lastAt);
          const proof=state.proofs.findLast(p=>p.kind==='permit' && canonicalJson(p.pin)===canonicalJson(pin));
          if (!proof || proof.expiresAt<now || !state.events.some(e=>e.kind==='permit' && canonicalJson(e.pin)===canonicalJson(pin)))
            throw Error('apply-permit-missing');
          const actual=await io.refresh(state,pin);
          if(canonicalJson(actual)!==canonicalJson(pin) || proof.expiresAt<await fresh(state,now))throw Error('apply-permit-stale');
          return actual;
        },
        async revoke(){
          const results=await Promise.allSettled([async()=>io.revokeJournal(state),...sites.map(m=>async()=>io.revoke(m,state))].map(async f=>f()));
          const head=await io.current(state);
          if(results.some(r=>r.status==='rejected') || head.specSha256!==state.specSha256 || head.revoked!==true)
            throw Error('apply-revocation-unconfirmed');
        },
      }};
    },
    async authorizePin(){return false;},
    async authorize(state,event,at){
      const restoring=event.kind==='begin' && event.step==='restore';
      await fresh(state,at,restoring);
      if(restoring)return changedTrialSites(state).includes(event.target);
      if(event.kind!=='intent' || event.step!=='stop' || !event.session)return false;
      allowApplyStop(state,event.target,event.session,at);
      return true;
    },
  };
}

export function productionTrialPolicy(io:TrialPolicyIO):TrialPolicyBindings {
  if (!io?.current || !io.now || !io.refresh || !io.revoke || !io.revokeJournal) throw Error('trial-policy-bindings-missing');
  async function fresh(state:MigrationState,at:number,restore=false) {
    trialView(state);
    const head=await io.current(state), now=await io.now();
    if (!head || head.revision!==state.revision || head.specSha256!==state.specSha256 || state.firstApply || state.outcome!=='active' ||
        !Number.isSafeInteger(now) || now<at || at<state.lastAt) throw Error('trial-journal-stale');
    if (restore) {
      if (!state.events.some(e=>e.kind==='revoke-permits') || !head.revoked || !trialSettled(state)) throw Error('trial-revocation-missing');
    } else {
      if (head.revoked!==false || state.events.some(e=>e.kind==='revoke-permits')) throw Error('trial-permits-revoked');
      if (at<state.spec.cut.window.start || now>state.spec.cut.window.end) throw Error('trial-window-closed');
    }
    return now;
  }
  return {
    async stopDriver(state) {
      trialView(state);
      const sites=state.spec.machines;
      return {run:state,sites,async check(){await fresh(state,state.lastAt);},stopSet:{
        async refresh(pin) {
          const now=await fresh(state,state.lastAt);
          const proof=state.proofs.findLast(p=>p.kind==='permit' && canonicalJson(p.pin)===canonicalJson(pin));
          if (!proof || proof.expiresAt<now || !state.events.some(e=>e.kind==='permit' && canonicalJson(e.pin)===canonicalJson(pin)))
            throw Error('trial-permit-missing');
          const actual=await io.refresh(state,pin);
          if (canonicalJson(actual)!==canonicalJson(pin) || proof.expiresAt<await fresh(state,now)) throw Error('trial-permit-stale');
          return actual;
        },
        async revoke() {
          const results=await Promise.allSettled([async()=>io.revokeJournal(state),...sites.map(m=>async()=>io.revoke(m,state))].map(async f=>f()));
          const head=await io.current(state);
          if (results.some(r=>r.status==='rejected') || head.specSha256!==state.specSha256 || head.revoked!==true)
            throw Error('trial-revocation-unconfirmed');
        },
      }};
    },
    async authorizePin(state,action,at) {
      const now=await fresh(state,at), child=state.planned.at(-1);
      if (!child || child.action!==action || child.target!==state.spec.hub || child.step!=='prepare' ||
          !child.inputsSha256 || state.children.some(c=>c.action===action)) return false;
      const verb=child.verb==='pin:backup-a'?'db:backup-a':child.verb==='pin:backup-b'?'db:backup-b':null;
      return !!verb && state.spec.machines.every(m=>state.children.filter(c=>c.target===m && c.parent===child.parent &&
        c.verb===verb && c.result?.outcome==='success').length===1 && state.proofs.some(p=>p.kind==='cold' && p.pin.machine===m && p.expiresAt>=now));
    },
    async authorize(state,event,at) {
      const restore=event.kind==='begin' && event.step==='restore';
      const now=await fresh(state,at,restore);
      if (restore) return changedTrialSites(state).includes(event.target) && (!state.progress.plan || state.children.every(c=>c.result?.outcome==='success') && state.pendingInputs.length===0);
      const view=trialView(state), trial=replayTrial(view.trial.cut,view.trial.events);
      const phase=trialBarrier(trial,view,now);
      if (event.kind==='child') return phase==='prepare' && state.planned.at(-1)?.action===event.action;
      return event.step===phase && state.spec.machines.includes(event.target);
    },
  };
}
