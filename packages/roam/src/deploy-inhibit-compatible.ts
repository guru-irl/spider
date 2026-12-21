import { createHash } from "node:crypto";
import { canonicalJson, strictFleetJson, type Artifact, type Site, type Stage } from "./deploy-wire";
import { readAdmission, readServicePermit, withDeployAdmission } from "./deploy-admission";
import { maintenanceEnrolled } from "./maintenance";
import type { Check, ManagerCommandPorts } from "./maintenance-jobs";
import { managers, serviceMode, type Managed } from "./deploy-inhibit-managers";
import type { InhibitionJournal, PinnedCoreRoute } from "./deploy-inhibit-types";
import { parseReplacements, type ReplacementsRef } from "./deploy-replacements";

type Location = Stage["manifest"]["from"];
type Binding = {address:string;createdAt:number;pid:number;birth:string;session:string;ownerPid:number;ownerBirth:string};
type Pane = {address:string;createdAt:number;pid:number|null;live:boolean;holder:boolean;keep:boolean};
type SavedPane = Binding & {keep:boolean};
export type TerminalPorts = {
  roster():Promise<Binding[]>;
  snapshot():Promise<Pane[]>;
  setKeep(address:string,keep:boolean,expected:Binding):Promise<void>;
  sync(address:string,createdAt:number,keep:boolean):Promise<void>;
};
type Owner = {label:string;pid:number;birth:string};
export type CompatibleSources = {manager:ManagerCommandPorts;boot():Promise<string>;owner?(run:string):Promise<Owner>;terminals?:TerminalPorts};
type Ports = Required<CompatibleSources> & {
  config():Buffer|null;
  write(site:Site,at:Location,name:string,data:unknown):Artifact;
  bytes(site:Site,from:Location,ref:Artifact):Buffer;
  generation(site:Site,ref:Artifact,from:Location,journal:InhibitionJournal|null):number|null;
};
function check(ok:unknown):asserts ok { if (!ok) throw Error("restarter-unverified"); }
const equal = (a:unknown,b:unknown) => canonicalJson(a) === canonicalJson(b);
const exact = (value:unknown,keys:string) => !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).sort().join(",")===keys;
// Herdr addresses count from t1 to t9, then t10 through t9z in base 30.
export function registryId(address:string):number {
  check(typeof address === "string" && /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,6}$/.test(address));
  let index = Number(address[1])-1, before = 0, width = 9;
  for (const symbol of address.slice(2)) {
    index = 30*index+"0123456789bcdfghjkmnpqrstvwxyz".indexOf(symbol);
    before += width; width *= 30;
  }
  const id = before+index+1;
  check(id<=0xffffffff);
  return id;
}
const positive = (n:number) => Number.isSafeInteger(n) && n>0;
function lookup(rows:Pane[],id:string) {
  check(registryId(id) && Array.isArray(rows) && rows.length<=4096);
  const matches = rows.filter(t=>t.address===id);
  check(matches.length<=1);
  const t = matches[0];
  if (!t || t.live === false) return null;
  check(t.live === true && t.holder === true && !!t.pid && positive(t.pid) && positive(t.createdAt) && typeof t.keep === "boolean");
  return t;
}
async function capturePanes(client:TerminalPorts):Promise<SavedPane[]> {
  const roster = await client.roster(), rows = await client.snapshot();
  check(roster.length<=2048 && new Set(roster.map(t=>t.address)).size===roster.length && new Set(roster.map(t=>t.session)).size===roster.length);
  return roster.map(t=>{
    const live = lookup(rows,t.address);
    check(live && live.createdAt===t.createdAt && live.pid===t.pid && t.birth && t.session && positive(t.ownerPid) && t.ownerBirth);
    return {...t,keep:live.keep};
  }).sort((a,b)=>a.address<b.address ? -1 : 1);
}
async function setPane(client:TerminalPorts,prior:SavedPane,target:string,restore:boolean,fence:()=>Promise<void>) {
  if (restore && !lookup(await client.snapshot(),target)) return false;
  const bindings = (await client.roster()).filter(t=>t.address===target);
  check(bindings.length<=1);
  // A verified restart can move Pi without replacing the original shell.
  const originalShell = restore && target===prior.address && prior.pid!==prior.ownerPid;
  const bound = bindings[0] ?? (originalShell ? prior : null);
  const pane = lookup(await client.snapshot(),target);
  if (!pane) { check(restore); return false; }
  check(bound && bound.session===prior.session && bound.createdAt===pane.createdAt && bound.pid===pane.pid);
  if (target===prior.address) check(prior.createdAt===pane.createdAt && prior.birth===bound.birth && prior.pid===pane.pid);
  if (!restore) check(equal({...bound,keep:pane.keep},prior));
  if (pane.keep!==restore) {
    await fence();
    await client.setKeep(target,restore,bound);
  }
  const confirm = async () => check(equal(lookup(await client.snapshot(),target),{...pane,keep:restore}));
  await confirm(); await client.sync(target,pane.createdAt,restore); await confirm();
  return true;
}
type CompatibleControl = {
  restarters(at:Location):Promise<Artifact>;
  inhibit(ref:Artifact,from:Location,at:Location):Promise<{check:Check;journal:Artifact|null}>;
  inhibited(ref:Artifact,from:Location,journal:InhibitionJournal|null,at:Location):Promise<Check>;
  restoreExternal(ref:Artifact,from:Location,journal:InhibitionJournal|null,verified:boolean,at:Location,map:Record<string,string>,replacements?:ReplacementsRef|null):Promise<Check & {warnings:readonly string[]}>;
};
export function compatibleControl(site:Site,route:PinnedCoreRoute,ports:Ports):CompatibleControl {
  const client = ports.terminals;
  async function scope(run:string) {
    check(maintenanceEnrolled(site.root) && (site.role === "hub") === (ports.manager.platform === "darwin"));
    const boot = await ports.boot(), owner = site.role === "hub" ? await ports.owner(run) : null;
    check(boot && (!owner || owner.label===`com.spider.deploy.${run}` && positive(owner.pid) && owner.birth));
    const config = ports.config(), backend = managers(ports.manager,config,site.root);
    const identity = {machine:site.machine,boot,route,owner,config:config && createHash("sha256").update(config).digest("hex")};
    const other = await backend.inventory(owner?.label ?? null);
    return {identity,other,backend};
  }
  async function capture({identity,other,backend}:Awaited<ReturnType<typeof scope>>) {
    const entries:Managed[]=[];
    for (const spec of backend.targets) entries.push(await backend.read(spec));
    return {identity,other,entries,panes:await capturePanes(client)};
  }
  type Snapshot = Awaited<ReturnType<typeof capture>>;
  async function load(ref:Artifact,from:Location,at:Location) {
    check(ref.name==="external.json" && at.run===from.run);
    const bytes = ports.bytes(site,from,ref), saved = strictFleetJson(bytes) as {inventory:Snapshot & {identity:{tolerate:unknown}}};
    check(equal(saved,{version:1,source:from,strictness:"compatible",inventory:saved.inventory}) && canonicalJson(saved)===bytes.toString("utf8"));
    const {backend,identity} = await scope(from.run);
    // Tolerated jobs are evidence only. The config hash still binds the list of IDs.
    const {tolerate,...pinned} = saved.inventory.identity;
    const prior = {...saved.inventory,identity:pinned};
    check(Array.isArray(tolerate) && equal(prior.identity,identity) && prior.entries.length===backend.targets.length && Array.isArray(prior.panes));
    backend.targets.forEach((spec,i)=>check(spec.id===prior.entries[i].id && spec.kind===prior.entries[i].kind));
    return {backend,prior};
  }
  async function apply(ref:Artifact,from:Location,at:Location,action:"inhibit"|"observe"|"restore",journal:InhibitionJournal|null,verified:boolean,map:Record<string,string>,publish?:(a:Artifact)=>void,replacements?:ReplacementsRef|null) {
    const {backend,prior} = await load(ref,from,at), restore = action === "restore";
    const state = await readAdmission(site.root);
    check(state.state==="valid");
    if (restore && state.mode==="normal") check(verified===true && state.run===from.run);
    else check(state.run===from.run && (restore ? state.mode==="services" || state.mode==="roster" : state.mode==="closed"));
    const {generation,mode} = state, warnings:string[]=[];
    const fence = async () => check(maintenanceEnrolled(site.root) && equal(await readAdmission(site.root),state));
    if (action==="inhibit") {
      const current = await capture(await scope(from.run));
      check(equal({...current,other:prior.other},prior));
      await fence();
      publish!(ports.write(site,at,"journal.json",{version:1,source:at,prior:{artifact:ref,from},generation}));
      for (const pane of prior.panes) if (pane.keep) await setPane(client,pane,pane.address,false,fence);
    } else check(ports.generation(site,ref,from,journal)===generation);
    if (!restore || mode!=="normal") {
      const rows = await client.snapshot();
      for (const pane of prior.panes) {
        const now = lookup(rows,pane.address);
        check(now ? now.pid===pane.pid && now.createdAt===pane.createdAt && !now.keep : action!=="inhibit");
      }
    }
    let terminalTargets:string[] = [];
    if (restore && mode==="normal") {
      check(map && typeof map==="object" && !Array.isArray(map) && Object.keys(map).every(key=>prior.panes.some(t=>t.address===key) && registryId(map[key])));
      terminalTargets = prior.panes.map(p=>Object.hasOwn(map,p.address)?map[p.address]:p.address);
      check(new Set(terminalTargets).size===terminalTargets.length);
    }
    const authorized = replacements != null && restore ? (() => {
      check(exact(replacements,"artifact,from") && exact(replacements.artifact,"bytes,name,sha256") && exact(replacements.from,"action,run,slot"));
      check(replacements.from.run===from.run);
      const document = parseReplacements(ports.bytes(site,replacements.from,replacements.artifact),from.run,replacements.from.action);
      for (const change of document.replacements) {
        const row = prior.entries.find(entry=>entry.kind===change.kind && entry.id===change.id);
        check(row && row.sha===change.priorSha256);
      }
      return document.replacements;
    })() : [];
    const effective:Managed[] = [];
    for (const [i,spec] of backend.targets.entries()) {
      const row = prior.entries[i];
      if (!restore) { effective.push(row); continue; }
      const current = await backend.read(spec,undefined,true);
      const replacement = authorized.find(entry=>entry.kind===row.kind && entry.id===row.id);
      check(current.sha===row.sha || replacement && current.sha===replacement.newSha256);
      effective.push({...row,sha:current.sha});
    }
    for (const [i,spec] of backend.targets.entries()) {
      const row = effective[i], required = serviceMode(spec.id);
      if (action==="observe" || restore && mode!=="normal" && (!required || !row.active)) {
        await backend.off(spec,row); continue;
      }
      const authorize = async () => {
        await fence();
        if (restore) check((await backend.read(spec,undefined,true)).sha===row.sha);
        if (restore && mode!=="normal") {
          const permit = readServicePermit(site.root,row.id);
          check(permit && permit.run===from.run && permit.generation===generation && permit.mode===required && permit.definitionSha256===row.sha);
        }
      };
      await authorize();
      await backend.change(spec,row,restore,authorize);
      await authorize();
    }
    if (restore && mode==="normal") {
      for (const [i,pane] of prior.panes.entries()) {
        if (!pane.keep) {
          check(!lookup(await client.snapshot(),terminalTargets[i])?.keep);
          continue;
        }
        if (!await setPane(client,pane,terminalTargets[i],true,fence)) warnings.push("keep not restored: terminal replaced");
      }
    }
    check(equal((await scope(from.run)).identity,prior.identity));
    await fence();
    ports.write(site,at,action==="observe"?"inhibited.json":`${action}.json`,{version:1,strictness:"compatible",run:from.run,generation,prior:ref.sha256,warnings});
    return {ok:true as const,warnings};
  }
  return {
    async restarters(at:Location) {
      const first = await scope(at.run), snapshot = await capture(first);
      const tolerate = await first.backend.tolerated();
      const next = await capture(await scope(at.run));
      check(equal(snapshot,{...next,other:snapshot.other}));
      const inventory = {...snapshot,identity:{...snapshot.identity,tolerate}};
      return ports.write(site,at,"external.json",{version:1,strictness:"compatible",source:at,inventory});
    },
    async inhibit(ref:Artifact,from:Location,at:Location) {
      let journal:Artifact|null=null;
      try {
        await withDeployAdmission(site.root,()=>apply(ref,from,at,"inhibit",null,false,{},a=>{journal=a;}));
        return {check:{ok:true as const},journal};
      } catch { return {check:{ok:false as const,reason:"observe"},journal}; }
    },
    inhibited:(ref:Artifact,from:Location,journal:InhibitionJournal|null,at:Location)=>apply(ref,from,at,"observe",journal,false,{}),
    restoreExternal:(ref:Artifact,from:Location,journal:InhibitionJournal|null,verified:boolean,at:Location,map:Record<string,string>,replacements?:ReplacementsRef|null)=>
      withDeployAdmission(site.root,()=>apply(ref,from,at,"restore",journal,verified,map,undefined,replacements)),
  };
}
