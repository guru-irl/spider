import {join} from 'node:path';
import {userInfo} from 'node:os';
import {privateBytes} from './fleet-observe';
import {canonicalJson,strictFleetJson,type Site} from './deploy-wire';
import {readMovePolicy} from './relocate/move-policy';
import {readLocalRoamIdentity} from './local-identity';
import {readVerifiedPeer,type PeerSlots,type MacDriverPorts} from './deploy-mac-driver';
import {parseInstalledInputs} from './deploy-installed';
import {sha} from './deploy-site-physical';
import type {MigrationState} from './fleet-migration';
import type {RetainedSite} from './deploy-site-record';
import type {SitePorts} from './deploy-site';
import type {ComposedTrial,TrialHeader} from './deploy-trial-compose';
import type {OwnerDeployment} from './deploy-compose';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown):asserts ok {if(!ok)throw Error('peer-unverified');}

/** Only the hub has the original outbox and the remote actor's sealed reply.
 * None of the new route fields come from the mutable peer configuration. */
export function verifiedBox(hub:Site,state:MigrationState,machine:string,before:PeerSlots):{after:PeerSlots;proof:import('./deploy-box').InstallRef}{
  const {spec,specSha256}=state,{run}=spec;
  const entries=state.targets.find(t=>t.target===machine)?.history.filter(e=>e.intent.step==='verify' && e.result?.kind==='success');
  const entry=entries?.[0];
  check(hub.role==='hub' && spec.hub===hub.machine && machine!==spec.hub && spec.cut.mode==='apply' &&
    entries?.length===1 && entry?.result?.kind==='success' && entry.intent.target===machine && before.peer.machineId===machine && same(before.peer,before.route));
  const action=entry.intent.action,dir=join(hub.runDir,run);
  const data=privateBytes(join(dir,`${action}.inputs`),1048576),claim=privateBytes(join(dir,'evidence',action,'act','claim.json'),1048576);
  check(sha(data)===entry.inputsSha256 && sha(claim)===entry.result.digest);
  const input=parseInstalledInputs(strictFleetJson(data)),cli=join(input.installedRoot,'dist/roam/cli.mjs');
  const facts=strictFleetJson(claim) as {run:string;step:string;revision:number;specSha256:string;filesSha256:string;launchSha256:string;
    generation:number;settingsSha256:string;pointerSha256:string;shimSha256:string;releaseSha256:string;native:{ok:boolean;launchSha256:string}};
  const launch=sha(canonicalJson({launcher:input.launcher.sha256,service:input.service.sha256,node:input.node.sha256,cli}));
  check(input.installedRoot.endsWith(`/spider-releases/${spec.archiveSha256}/node_modules/@guru-irl/spider`) && input.cli.path===cli &&
    input.manifest.from.run===run && input.archiveSha256===spec.archiveSha256 && input.workerSha256===spec.workers[machine] &&
    input.settings.sha256===spec.settings[machine] && input.generation===spec.generations[machine] && input.releaseSha256===spec.releaseSha256 &&
    facts.specSha256===specSha256 && facts.run===run && facts.step==='verify' && facts.revision===entry.revision &&
    facts.filesSha256===input.workerSha256 && facts.generation===input.generation && facts.releaseSha256===input.releaseSha256 &&
    facts.settingsSha256===input.settings.sha256 && facts.pointerSha256===input.pointer.sha256 && facts.shimSha256===input.shim.sha256 &&
    facts.launchSha256===launch && facts.native?.ok===true && facts.native.launchSha256===launch);
  const peer={...before.peer,node:input.node.path,cli};
  return {after:{peer,route:{...peer}},proof:{from:{run,action,slot:'act'},artifact:{name:'claim.json',bytes:claim.length,sha256:sha(claim)}}};
}

export function peerVerifier(record:RetainedSite):MacDriverPorts['verifyPeer']{
  return async(site,machine,proof,before)=>{
    const state=await record.current();
    check(state.revision===record.state.revision && state.specSha256===record.state.specSha256 && same(site,record.site));
    const checked=verifiedBox(site,state,machine,before);
    check(same(checked.proof,proof));return checked.after;
  };
}

export function peerAdapters(owner:OwnerDeployment,{spec,record,facts}:TrialHeader&Pick<ComposedTrial,'record'>):Pick<SitePorts,'peerBindings'|'eligiblePeers'>{
  const machines=spec.machines.filter(m=>m!==spec.hub);
  return {async eligiblePeers(run,machine){
    check(run.spec.run===spec.run && spec.machines.includes(machine));return machine===spec.hub?machines:[];
  },async peerBindings(run){
    const state=await record.read(),hub=owner.sites.get(spec.hub)?.ctx.site,pin=facts?.[spec.hub];
    check(hub && pin && machines.length===7 && state.specSha256===run.specSha256 && run.spec.run===spec.run);
    const switched=state.targets.find(t=>t.target===spec.hub)?.history.some(e=>e.intent.step==='install' && e.result?.kind==='success');
    const config=readLocalRoamIdentity(hub.root),policy=readMovePolicy(hub.root,userInfo().homedir);
    check(config.peers.length===machines.length && config.machineId===spec.hub && config.role==='hub' && config.enabled &&
      policy.sha256===pin.policySha256 && (switched || sha(canonicalJson(config))===pin.configSha256));
    const rows=await Promise.all(machines.map(async machine=>{
      const peer=owner.sites.get(machine)?.peer;check(peer);
      const before={peer,route:peer},value=verifiedBox(hub,state,machine,before),actual=await readVerifiedPeer(hub,machine);
      const expected=switched?value.after:before;
      check(same(expected,actual) && same(actual.peer,config.peers.find(p=>p.machineId===machine)));
      return {expected,actual,entry:{machine,outcome:'installed' as const,proof:value.proof,beforeSha256:sha(canonicalJson(before))}};
    }));
    check((await record.read()).revision===state.revision);
    return {peers:rows.map(r=>r.entry),expected:{peers:rows.map(r=>r.expected.peer),routes:rows.map(r=>r.expected.route),policySha256:pin.policySha256},
      actual:{peers:config.peers,routes:rows.map(r=>r.actual.route),policySha256:policy.sha256}};
  }};
}
