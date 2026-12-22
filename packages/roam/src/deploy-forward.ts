import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {readAdmission,revokePermits,setAdmission} from './deploy-admission';
import {journalStep,readInputs} from './deploy-action';
import {readSavedPause,savePause} from './maintenance-cli';
import {privateBytes,publishEvidence} from './fleet-observe';
import {presenceBuild} from './fleet-record';
import {canonicalJson,parseRequest,strictFleetJson,artifactPath,type Request,type Site,type Provider,type Verb} from './deploy-wire';
import {readApplyRoster} from './deploy-ledger-site-evidence';
import {requireConverted} from './deploy-migration-install';
import {requireMigrationRestarters} from './deploy-restarter-check';
import {undoLedgerInhibition} from './deploy-ledger-restarters';
import {observeProcesses} from './deploy-processes';
import {checkLocalHealth,physicalHealth} from './deploy-physical-health';
import {phaseFence} from './deploy-phase-fence';
import {createAdoptionProvider,checkAdoption,parseAdoptionInputs,parseLaunchEvidence} from './deploy-health';
import {restartProvider,parseRestartInputs} from './deploy-supervisor';
import {recoveryJournal} from './deploy-recovery-journal';
import {publishedAction,publishedLaunch,finishGrant} from './deploy-published-action';
import {publishedCensus} from './deploy-published-census';
import {restrictedResume,restrictedService as verifyService} from './deploy-restricted-service';
import {physicalInstall} from './deploy-physical-install';
import {publicationPins,successorSource} from './deploy-publication-pins';
import {sha} from './deploy-site-physical';
import type {LaunchIO} from './deploy-site-launch';
import type {TrialWorkerIO} from './deploy-trial-worker';
import type {RetainedSite} from './deploy-site-record';
import type {PreStopScope} from './deploy-trial-authority';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown):asserts ok {if(!ok)throw Error('published-action-unverified');}

export function publishedAdoption(record:RetainedSite,site:Site,basis:PreStopScope,q:Request):ReturnType<typeof createAdoptionProvider>{
  return createAdoptionProvider({readInputs,fence:phaseFence,async census(target,sessions){
    check(same(site,target) && same(sessions,record.sessions));
    return (await publishedCensus(record,site,basis,q)).snapshot;
  }});
}

export function physicalApply(record:RetainedSite,site:Site,cold:TrialWorkerIO['preparation']['cold'],basis:PreStopScope,
    launch:LaunchIO):ReadonlyMap<Verb,Provider>{
  const {state,run}=record,{machine}=site;
  async function authorize(target:Site,q:Request){
    check(same(target,site) && same(record.site,site) && q.parent===run && q.target===machine);
    const head=await record.current();requireConverted(head,machine);
    check(state.specSha256===head.specSha256 && head.revision===state.revision);
    publishedAction(head,machine,q,Date.now());
    const source=successorSource(record),{spec}=head;
    const pins=publicationPins(site,source.stage,source.approval,record.manifest,source.platforms,record.snapshot,record.snapshot.publication!.piVersion);
    const generation=spec.generations[machine],settingsSha256=sha(privateBytes(join(site.agentDir,'settings.json'),1048576));
    check(settingsSha256===spec.settings[machine] && generation===pins.rosterGeneration);
    const saved=readApplyRoster(head,site);
    const base={run,step:q.step,revision:q.revision,specSha256:q.specSha256,generation,settingsSha256};
    return {base,saved,pins,build:presenceBuild(spec.build)};
  }
  const restart=restartProvider({...launch.restart,readInputs,expectedWorker:()=>record.approved.workers[machine],snapshot:observeProcesses,
    clock:{now:Date.now,async wait(ms){await delay(ms);}},
    async exact(_,inputs,q){return {...await launch.restart.exact(site,inputs,q),journal:recoveryJournal(site,q,inputs)};},
    migration:(_,q,preparing)=>publishedCensus(record,site,basis,q,preparing),
  });
  async function checkedRestart(target:Site,q:Request){
    const {base,saved,pins,build}=await authorize(target,q);
    check(q.step==='restart');
    if(!q.session){
      check(!saved.roster.sessions.length);return publishedAdoption(record,site,basis,q);
    }
    const input=readInputs(site,q,parseRestartInputs);
    check(input.strict==='migration' && input.generation===base.generation && same(input.sessions,saved.roster.sessions) &&
      same(input.pi,pins.pi) && same(input.core,record.managers.route) && input.expectedBuild===build && input.settingsSha256===base.settingsSha256);
    return restart;
  }
  function exactReply(action:string,session:string){
    const file=(name:string)=>privateBytes(artifactPath(site,run,action,'act',name),1048576);
    const actor=parseRequest(file('request.json')),inputs=readInputs(site,actor,parseRestartInputs);
    const rows=recoveryJournal(site,actor,inputs).read(action),index=inputs.sessions.findIndex(row=>row.home.sessionId===session);
    check(index>=0 && actor.action===action && actor.session===session && actor.specSha256===state.specSha256 && rows.length===3);
    const name=`launch-${index}.json`,data=file(name),proof=parseLaunchEvidence(strictFleetJson(data));
    check(proof.action===action && proof.session===session && proof.run===run && rows[2].result.terminalId===proof.terminal.new);
    return {from:{run,action,slot:'act'},artifact:{name,bytes:data.length,sha256:sha(data)}};
  }
  const start:Provider={
    async act(target,q){
      const provider=await checkedRestart(target,q);
      return journalStep(site,q,0,q.inputsSha256!,async()=>{
        const a=await readAdmission(site.root);
        check(a.state==='valid' && a.run===run && a.generation===state.spec.generations[machine] && (a.mode==='services'||a.mode==='roster'));
        if(a.mode==='services'){
          const ready=state.roots.find(r=>r.intent.step==='ready');check(ready?.result?.kind==='success');
          await verifyService(record,site,ready.intent.action,'verify');
          await authorize(target,q);await setAdmission(site.root,run,'roster');
        }
        const result=await provider.act(site,q);
        if(q.session)exactReply(q.action,q.session);
        await authorize(target,q);return result;
      });
    },async observe(target,q,nonce){
      const provider=await checkedRestart(target,q);
      if(q.session)exactReply(q.action,q.session);
      const result=await provider.observe(site,q,nonce);await authorize(target,q);return result;
    },
  };
  async function adoption(target:Site,q:Request){
    const {base,saved,pins,build}=await authorize(target,q);
    const input=readInputs(site,q,parseAdoptionInputs);
    check(q.step==='adoption' && input.strictness==='migration' && input.build===build && input.generation===base.generation &&
      input.brokerSha256===pins.brokerSha256 && input.pi===pins.pi.path && same(input.roster,saved.inputs.roster) && same(input.writers,saved.inputs.writers));
    if(q.session)check(same(input.launch,exactReply(publishedLaunch(state,machine,q.session),q.session)));
  }
  const adopt:Provider={async act(target,q){await adoption(target,q);return publishedAdoption(record,site,basis,q).act(site,q);},
    async observe(target,q,nonce){await adoption(target,q);return publishedAdoption(record,site,basis,q).observe(site,q,nonce);}};

  async function final(target:Site,q:Request,normal:boolean){
    const {base,saved,pins,build}=await authorize(target,q);
    check(q.step==='finish' && !q.session);
    const status=await readSavedPause(site.root,run);
    check(status.record.machine===machine && status.record.action===saved.pause.nonce && status.phase===(normal?'restored':'resuming'));
    const view=await publishedCensus(record,site,basis,q,false,normal);
    const input=readInputs(site,q,v=>v as {adoption:unknown;finish:unknown});
    const a=parseAdoptionInputs(input.adoption);
    check(same(input.finish,finishGrant(state,machine,view.receipt)) && a.mode==='final' && a.strictness==='migration' && a.build===build &&
      a.generation===base.generation && a.pi===pins.pi.path && a.brokerSha256===pins.brokerSha256 && same(a.roster,saved.inputs.roster) &&
      same(a.writers,saved.inputs.writers) && a.adopted.length===saved.roster.sessions.length);
    for(const row of saved.roster.sessions){
      const id=row.home.sessionId,proof=exactReply(publishedLaunch(state,machine,id),id),bound=a.adopted.find(v=>v.session===id);
      check(bound && same(bound.launch,proof) && same(view.census.homes.find(h=>h.sessionId===id)?.owner,{pid:bound.pid,birth:bound.birth}));
      const checked=await checkAdoption(site,row,build,{run,generation:base.generation,pi:a.pi,launch:proof,brokerSha256:a.brokerSha256,
        previousBrokers:saved.writers.brokers.map(({pid,birth})=>({pid,birth}))},'final');
      check(checked.ok);
    }
    await authorize(target,q);
    return {status,view,facts:{...base,restored:true,homes:view.census.homes}};
  }
  const finish:Provider={
    async act(target,q){
      await authorize(target,q);await checkLocalHealth(record);
      return journalStep(site,q,0,q.inputsSha256!,async()=>{
        const {view,status}=await final(target,q,false);
        await revokePermits(site.root,run);
        await authorize(target,q);await setAdmission(site.root,run,'normal');
        const restored=await undoLedgerInhibition(site,view.external,view.journal,true,view.terminals,{run,action:q.action,slot:'act'});
        requireMigrationRestarters(restored);
        check(!restored.warnings?.length);
        await savePause(site.root,{...status,phase:'restored'},'resuming');
        const {facts}=await final(target,q,true),bytes=Buffer.from(canonicalJson(facts)+'\n');
        publishEvidence(artifactPath(site,run,q.action,'act','claim.json'),bytes);
        return {name:'claim.json',bytes:bytes.length,sha256:sha(bytes)};
      });
    },async observe(target,q,nonce){
      const {facts}=await final(target,q,true),bytes=Buffer.from(canonicalJson(facts)+'\n');
      check(privateBytes(artifactPath(site,run,q.action,'act','claim.json'),1048576).equals(bytes));
      const at=Date.now();return {at,job:nonce,action:q.action,target:machine,facts:{...facts,censusAt:at},digest:sha(bytes)};
    },
  };
  const {install,verify}=physicalInstall(record,site,cold);
  return new Map<Verb,Provider>([['install',install],['verify',verify],['resume',restrictedResume(record,site)],
    ['health',physicalHealth(record,site)],['restart',start],['adoption',adopt],['finish',finish]]);
}
