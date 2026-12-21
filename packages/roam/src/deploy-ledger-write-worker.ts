import { createHash } from 'node:crypto';
import type { HomeProof } from '@spider/db-core/roam/upgrade-contracts';
import { childProvider,readInputs } from './deploy-action';
import { privateBytes,publishEvidence } from './fleet-observe';
import { requireApplyState,type MigrationState } from './fleet-migration';
import { artifactPath,canonicalJson,strictFleetJson,type Site,type Request,type Provider } from './deploy-wire';
import { confirmedManifest } from './ledger-upgrade';
import { confirmUpgrade } from './ledger-upgrade-check';
import { homeProofKey,orderLedger } from './deploy-ledger-order';
import { materializeEvidence } from './deploy-ledger-transfer';
import { pendingChild } from './deploy-ledger-grant';
import { bindLocalWritePorts,createApplyProviders,type WriteInputs } from './deploy-ledger-apply';
import { dependencies,readBound } from './deploy-ledger-receipts';
import type { At,Cold,Ref,WriteVerb } from './deploy-migration';
import type { LedgerPlan,StagedLedger } from './deploy-ledger-plan';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown,reason:string):asserts ok {if (!ok) throw Error(reason);}
export function distributedPlan(state:MigrationState,machine:string,plan:LedgerPlan):import('./fleet-migration').Pin {
  const rows=state.children.filter(c=>c.target===machine && c.step==='prepare' && c.verb==='db:distribute');
  const result=rows[0]?.result;
  check(rows.length===1 && result?.outcome==='success' && same(result.pin.ref.artifact,plan.plan),'ledger-distribution-missing');
  return result.pin;
}
export async function reopenPlan(site:Site,plan:LedgerPlan,from:At):Promise<{paths:{manifest:string;plan:string};bundle:ReturnType<typeof confirmedManifest>;files:ReturnType<typeof confirmUpgrade>['files'];units:ReturnType<typeof orderLedger>}> {
  const path=(artifact:Ref['artifact'])=>materializeEvidence(site,{machine:site.machine,ref:{from,artifact}},256*1024*1024);
  const paths={manifest:await path(plan.manifest),plan:await path(plan.plan)};
  const bundle=confirmedManifest(paths.manifest,paths.plan);
  const files=confirmUpgrade(bundle,plan.cohort,plan.confirm,[]).files;
  check(bundle.evidence?.plan.releaseDigest===plan.release && bundle.evidence.plan.limit===plan.limit &&
    plan.cohort===`ledger-${from.run}`,'ledger-plan-drift');
  return {paths,bundle,files,units:orderLedger(bundle,plan.confirm)};
}

export async function priorHomes(state:MigrationState,site:Site,plan:LedgerPlan,reopened:Awaited<ReturnType<typeof reopenPlan>>):Promise<HomeProof[]>{
  const {units,files}=reopened;
  const homes=new Map<string,HomeProof>();
  const read=(ref:Ref)=>privateBytes(artifactPath(site,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name),1048576);
  for (const child of state.children) {
    if (child.verb!=='db:proof' || child.target!==site.machine || child.result?.outcome!=='success') continue;
    check(child.document && state.applyIntent?.child.parent===child.parent,'ledger-proof-inputs-missing');
    const doc=readBound(child.document.ref,read(child.document.ref)) as WriteInputs;
    const unit=units.find(u=>u.id===doc.unit && u.machine===site.machine);
    check(unit,'ledger-proof-unit-missing');
    const required=unit.requires.map(id=>units.find(u=>u.id===id)!);
    const result=await dependencies(state,child.parent,unit,units,plan.confirm,files,read).proof(site,child.result.pin.ref,unit,required);
    for (const home of result.homes) {
      const key=homeProofKey(files,home),prior=homes.get(key);
      check(!prior || same(prior,home),'ledger-home-conflict');homes.set(key,home);
    }
  }
  return [...homes.values()];
}

/** Construct write authority per request, including on a fresh observation process. */
export function siteWrites(state:MigrationState,site:Site,cold:Cold,staged:StagedLedger,
    authorize:(q:Request)=>Promise<void>):ReadonlyMap<WriteVerb,Provider> {
  requireApplyState(state);
  const {spec}=state;
  function path(from:At,name:string) {
    check(from.run===spec.run,'ledger-wrong-run');
    return artifactPath(site,from.run,from.action,from.slot,name);
  }
  const read=(ref:Ref)=>privateBytes(path(ref.from,ref.artifact.name),1048576);
  function publish(at:At,name:string,value:unknown) {
    const data=Buffer.from(canonicalJson(value));
    check(data.length<=1048576,'ledger-proof-too-large');
    publishEvidence(path(at,name),data);
    return {name,sha256:createHash('sha256').update(data).digest('hex'),bytes:data.length};
  }
  async function bind(q:Request,verb:WriteVerb) {
    const child=pendingChild(state,q),intent=state.applyIntent;
    check(child.document && child.verb===verb && child.step==='convert' && child.target===site.machine && intent &&
      state.firstApply && state.progress.plan && same(intent.firstApply,state.firstApply.ref) && intent.child.parent===child.parent,'ledger-latch-missing');
    const result=state.children.find(c=>c.verb==='db:plan')?.result;
    check(result?.outcome==='success' && result.summary && same(state.progress.plan,result.pin),'ledger-plan-missing');
    const plan=result.summary;
    check(plan.confirm===intent.plan && plan.release===spec.cut.release,'ledger-plan-drift');
    const distributed=distributedPlan(state,site.machine,plan);
    const reopened=await reopenPlan(site,plan,distributed.ref.from),{paths,files,units}=reopened;
    const inputs=readBound(child.document.ref,read(child.document.ref)) as WriteInputs;
    const unit=units.find(u=>u.id===inputs.unit);
    check(unit && unit.machine===site.machine && same(inputs.plan,distributed.ref) &&
      Object.keys(inputs).sort().join() === 'completed,exports,key,plan,proof,unit' &&
      Array.isArray(inputs.completed) && Array.isArray(inputs.exports),'ledger-unit-mismatch');
    check(intent.unit===units[0].id && intent.child.target===units[0].machine &&
      (intent.firstApply.from.action!==child.document.ref.from.action || intent.unit===unit.id),'ledger-first-unit-mismatch');
    const evidence=dependencies(state,child.parent,unit,units,plan.confirm,files,read);
    const ports=bindLocalWritePorts({
      async bind(){return {cut:spec.cut,plan,unit,inputs,intent};},cold,authorize:(_,request)=>authorize(request),
      async checked(){return files;},
      async readCompleted(_,refs,required){
        check(same(required,unit.requires),'ledger-unit-mismatch');
        return evidence.completed(refs);
      },
      async readHomes(_,refs){return evidence.homes(refs);},
      async writeProof(c,homes,completed){return publish(c.at,'dependencies.json',{version:1,unit:unit.id,plan:plan.confirm,homes,completed});},
      async exportHome(c,source,key){
        check(source.files.length===1 && source.exports.includes(key),'ledger-export-unplanned');
        const output=path(c.at,'committed-homes.json');
        await staged(['inspect','--manifest',paths.manifest,'--plan',paths.plan,'--committed-home',source.files[0],'--out',output]);
        const homes=strictFleetJson(privateBytes(output,1048576)) as HomeProof[];
        check(Array.isArray(homes),'ledger-home-proof-missing');
        const matching=homes.filter(home=>homeProofKey(files,home)===key);
        check(matching.length===1,'ledger-home-proof-missing');
        return publish(c.at,'home.json',matching[0]);
      },
    },{async materialize(){return paths;},proof:evidence.proof,priorHomes:await priorHomes(state,site,plan,reopened)});
    return createApplyProviders(ports)(readInputs).get(verb)!;
  }
  function provider(verb:WriteVerb):Provider {
    return childProvider({
      async act(target,q){return (await bind(q,verb)).act(target,q);},
      async observe(target,q,nonce){return (await bind(q,verb)).observe(target,q,nonce);},
    });
  }
  const verbs:WriteVerb[]=['db:apply','db:export','db:proof','db:committed'];
  return new Map(verbs.map(v=>[v,provider(v)]));
}
