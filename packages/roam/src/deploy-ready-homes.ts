import {findBoundLaunch,readCompletedLaunch} from './deploy-admission';
import {presenceBuild,type Home} from './fleet-record';
import type {ProcessSnapshot} from './deploy-processes';
import type {RetainedSite} from './deploy-site-record';

function check(ok:unknown):asserts ok {if(!ok)throw Error('readiness-owner');}
/** A scheduler needs one row per original home. A missing presence by
 * itself is never evidence of an authorized stop. */
export function readinessHomes(record:RetainedSite,sample:ProcessSnapshot):Home[]{
  const {site,state,sessions}=record,{machine}=site;
  const history=state.targets.find(t=>t.target===machine)?.history;
  check(history && !sample.unknown && !sample.rosterProblems?.length && !sample.unknownWriters?.length &&
    sample.rows.every(r=>r.home && sessions.some(s=>s.home.sessionId===r.home?.sessionId)));
  return sessions.map(({home,boot})=>{
    const {sessionId,owner}=home;
    check(boot===sample.boot && owner && home.machine===machine);
    const stopped=history.some(e=>e.intent.step==='stop' && e.intent.session===sessionId && e.result?.kind==='success');
    const restart=history.find(e=>e.intent.step==='restart' && e.intent.session===sessionId && e.result?.kind==='success');
    const rows=sample.rows.filter(r=>r.home?.sessionId===sessionId);
    const absent=sample.absent.some(a=>a.pid===owner.pid && a.birth===owner.birth);
    if(stopped && !restart){check(absent && !rows.length);return {...home,owner:null};}
    const row=rows[0],current=row?.home;
    check(rows.length===1 && current?.owner && row.process.kind==='live' && current.owner.pid===row.process.pid &&
      current.owner.birth===row.process.birth && current.machine===machine && current.epoch===home.epoch);
    if(restart){
      check(stopped && absent && state.progress.ready && state.spec.cut.mode==='apply' && current.build===presenceBuild(state.spec.build));
      const generation=state.spec.generations[machine],action=restart.intent.action;
      const binding=findBoundLaunch(site.root,record.run,generation,sessionId)??readCompletedLaunch(site.root,record.run,generation,sessionId,action);
      check(binding && binding.permit.action===action && binding.pid===current.owner.pid && binding.birth===current.owner.birth);
    }else check(!absent && current.owner.pid===owner.pid && current.owner.birth===owner.birth && current.build===home.build);
    return {...current,role:home.role};
  });
}
