import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { canonicalJson, strictFleetJson } from "./deploy-wire";
import { relevantManager } from './deploy-manager-relevance';
import type { ManagerCommandPorts } from "./maintenance-jobs";

import { hubServiceLabel } from "./launchd";

const supervisor = "spider-roam-supervisor-v0.service";
type Spec = {kind:"systemd-service"|"systemd-timer"|"launchd";id:string;drain?:string};
type State = {path:string;sha:string;loaded:boolean;active:boolean;enabled:string;masked:boolean;pid:number|null};
export type Managed = Spec & State;
const hash = (data:string|Buffer) => createHash("sha256").update(data).digest("hex");
function check(ok:unknown): asserts ok { if (!ok) throw Error("manager-unverified"); }
const valid = (s:unknown):s is string => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(s);
const service = (s:unknown) => valid(s) && s.endsWith(".service");
export function serviceMode(id:string):"hub-v0"|"supervisor-v0"|null { return /^com\.spider\.roam\.hub-v0(?:\.[0-9a-f]{16})?$/.test(id) ? "hub-v0" : id === supervisor ? "supervisor-v0" : null; }
function specs(mac:boolean, config:Buffer|null, root:string) {
  const targets:Spec[] = [mac ? {kind:"launchd",id:hubServiceLabel(root,"v0")} : {kind:"systemd-service",id:supervisor}];
  if (!config) return {targets,tolerate:[]};
  const value = strictFleetJson(config) as {version:number;extras:Spec[];tolerate?:Spec[]};
  check(value && ["extras,version","extras,tolerate,version"].includes(Object.keys(value).sort().join()) && value.version === 1);
  const {extras,tolerate=[]} = value, seen = new Set<string>();
  for (const [rows,observeOnly] of [[extras,false],[tolerate,true]] as const) {
    check(Array.isArray(rows) && rows.length<=64);
    for (const row of rows) {
      check(row && valid(row.id) && !serviceMode(row.id) && !seen.has(row.id));
      seen.add(row.id);
      check(mac ? row.kind === "launchd" && !row.id.startsWith("com.spider.deploy.") :
        row.kind === "systemd-timer" ? row.id.endsWith(".timer") : row.kind === "systemd-service" && service(row.id));
      if (observeOnly) {
        check(row.id!=="com.spider.roam.hub" && row.id!=="spider-roam-supervisor.service");
        check(Object.keys(row).sort().join()==="id,kind" && row.id.startsWith(mac ? "com.spider." : "spider-"));
      } else {
        check(Object.keys(row).every(k=>["kind","id","drain"].includes(k)) && (row.drain === undefined || !mac && service(row.drain)));
      }
    }
  }
  return {targets:[...targets,...extras],tolerate};
}
function definitionBytes(path:string, uid:number, label?:string, idle=false):Buffer {
  check(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path);
  const fd = openSync(path,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd,{bigint:true});
    check(st.isFile() && (st.uid === BigInt(uid) || st.uid === 0n) && !(st.mode & 0o022n) && st.nlink === 1n && st.size > 0n && st.size <= 131072n);
    const bytes = readFileSync(fd), after = lstatSync(path,{bigint:true});
    check(BigInt(bytes.length) === st.size && st.dev === after.dev && st.ino === after.ino && st.ctimeNs === after.ctimeNs && st.mtimeNs === after.mtimeNs);
    if (label) {
      const text = new TextDecoder("utf8",{fatal:true}).decode(bytes);
      const labels = [...text.matchAll(/<key>Label<\/key>\s*<string>([^<]*)<\/string>/g)];
      if (idle) check(!/<key>\s*(?:KeepAlive|RunAtLoad|StartInterval|StartCalendarInterval|WatchPaths|QueueDirectories|StartOnMount|Sockets|MachServices)\s*<\/key>/.test(text));
      check(labels.length === 1 && labels[0][1] === label && !text.includes("<!--"));
    }
    return bytes;
  } finally { closeSync(fd); }
}
function optionalDefinition(path:string,uid:number,id:string) {
  try { lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return ""; throw e; }
  return hash(definitionBytes(path,uid,id));
}
// Enable must recreate exactly the links that disable removes. Do not
// interpret expansions, continuations or extra install actions ourselves.
function installTargets(bytes:Buffer,timer:boolean):Set<string> {
  const text=new TextDecoder('utf8',{fatal:true}).decode(bytes),targets=new Set<string>();
  check(!text.includes('\0') && !/\r(?!\n)/.test(text));
  let install=false;
  for(const raw of text.split(/\r?\n/)){
    const line=raw.trim();
    if(!line || /^[#;]/.test(line))continue;
    if(line.startsWith('[')){
      check(/^\[[A-Za-z0-9-]+\]$/.test(line));
      install=line==='[Install]';
    }else if(install){
      check(!line.endsWith('\\') && !/^(Also|Alias)\s*=/.test(line));
      if(!timer)continue;
      const match=/^WantedBy\s*=\s*(.*)$/.exec(line);
      check(match);
      if(!match[1])targets.clear();
      else for(const target of match[1].split(/\s+/)){
        check(valid(target) && target.endsWith('.target'));
        targets.add(target);
      }
    }
  }
  return targets;
}
function timerLinks(directory:string,id:string,fragment:string,enabled:boolean,targets:Set<string>) {
  check(basename(fragment)===id && (!enabled || targets.size>0));
  const expected=new Set(enabled?[...targets].map(t=>join(directory,`${t}.wants`,id)):[]);
  let remaining=4096;
  function visit(dir:string,depth:number){
    const before=lstatSync(dir,{bigint:true});
    check(depth<=16 && before.isDirectory() && realpathSync(dir)===dir);
    const handle=opendirSync(dir);
    try {
      for(let entry; (entry=handle.readSync());){
        check(--remaining>=0 && !entry.name.includes('\ufffd'));
        const file=join(dir,entry.name);
        if(entry.isDirectory())visit(file,depth+1);
        else if(entry.isSymbolicLink()){
          // A linked dependency directory cannot be inventoried without following it.
          check(!/\.(?:wants|requires|upholds)$/.test(entry.name));
          const destination=readlinkSync(file);
          if(entry.name!==id && basename(destination)!==id)continue;
          check(expected.delete(file) && resolve(dir,destination)===fragment && realpathSync(file)===fragment);
        }
      }
    } finally {handle.closeSync();}
    const after=lstatSync(dir,{bigint:true});
    check(before.dev===after.dev && before.ino===after.ino && before.ctimeNs===after.ctimeNs);
  }
  visit(directory,0);
  check(!expected.size);
}
class UnsupportedTimerDefinition extends Error {}
type ManagerBackend = {
  targets:readonly Spec[];
  timer(id:string):Promise<{unit:Managed;target:Managed}>;
  setTimer(prior:Managed,target:Managed,enabled:boolean,active:boolean,authorize:()=>Promise<void>):Promise<void>;
  tolerated():Promise<(Spec & {path:string;sha:string})[]>;
  inventory(owner:string|null,policy?:ReadonlySet<string>):Promise<{jobs:string[];count:number;cron:string[];cronCount:number}>;
  read(spec:Spec,deadline?:number,afterStop?:boolean):Promise<Managed>;
  off(spec:Spec,prior:Managed):Promise<void>;
  change(spec:Spec,prior:Managed,restore:boolean,authorize:()=>Promise<void>):Promise<void>;
};
export function managers(manager:ManagerCommandPorts, config:Buffer|null, root:string):ManagerBackend {
  const mac = manager.platform === "darwin", domain = `gui/${manager.uid}`, {targets,tolerate} = specs(mac,config,root);
  const ctl = mac ? ["/bin/launchctl"] : ["/usr/bin/systemctl","--user"];
  async function command(argv:string[], absent?:"cron"|"job", deadline?:number) {
    const timeout = deadline === undefined ? undefined : Math.ceil(deadline-performance.now());
    check(timeout === undefined || timeout>0);
    const {code,stdout,stderr} = await manager.run(argv,undefined,timeout);
    check(stdout.length <= 512*1024 && stderr.length <= 4096);
    const decode = new TextDecoder("utf8",{fatal:true}), out = decode.decode(stdout), err = decode.decode(stderr).trim();
    if (!out && absent === "cron" && code === 1 && /^(?:crontab:\s*)?no crontab for [^\r\n]+$/i.test(err)) return "";
    if (!out && absent === "job" && code === 113 && /^(?:Bad request\.\s*)?Could not find service "[^"\n]+" in domain for user gui: \d+$/i.test(err) && err.includes(`"${argv[2].slice(domain.length+1)}"`) && err.endsWith(`: ${manager.uid}`)) return "";
    check(code === 0 && !stderr.length && !out.includes("\0") && (absent !== "job" || out.trim()));
    return out;
  }
  async function inventory(owner:string|null,policy?:ReadonlySet<string>) {
    const ids = new Set<string>(),platform=mac?'darwin':'linux';
    for (const verb of mac ? ["list"] : ["list-unit-files","list-units"]) {
      const out = await command(mac ? [...ctl,verb] : [...ctl,verb,"--all","--no-legend","--no-pager","--plain","--full"]);
      const lines = out.trim().split(/\r?\n/).filter(Boolean);
      if (mac) check(/^PID\s+Status\s+Label$/.test(lines.shift() ?? ""));
      for (const line of lines) {
        const fields = line.trim().split(/\s+/), id = fields[mac ? 2 : 0];
        if(policy && (!id || !relevantManager(platform,id,policy))) {
          check(!fields.some(field=>relevantManager(platform,field,policy)));
          continue;
        }
        check(fields.length >= 2 && (!mac || fields.length === 3) && id && id.length<=512 && !/[\x00-\x1f]/.test(id));
        if (id === owner || targets.some(row=>row.id===id) || tolerate.some(row=>row.id===id)) continue;
        if (policy ? !policy.has(id) : relevantManager(platform,id,new Set())) {
          check(valid(id));throw Error(`manager-unexpected:${id}`);
        }
        ids.add(id); check(ids.size <= 4096);
      }
    }
    const cron = (await command(["/usr/bin/crontab","-l"],"cron")).split(/\r?\n/).filter(line=>line.trim() && !line.trimStart().startsWith("#")).map(line=>hash(line));
    check(cron.length<=4096);
    return {jobs:[...ids].sort(),count:ids.size,cron,cronCount:cron.length};
  }
  async function show(id:string, keys:string, deadline?:number) {
    const output = await command([...ctl,"show",id,`--property=${keys}`,"--all","--no-pager"],undefined,deadline);
    const fields:Record<string,string> = Object.create(null);
    for (const line of output.split("\n").filter(Boolean)) {
      const at = line.indexOf("="), key = line.slice(0,at);
      check(at>0 && !(key in fields)); fields[key] = line.slice(at+1);
    }
    check(Object.keys(fields).sort().join() === keys.split(",").sort().join() && fields.Id === id);
    return fields;
  }
  async function tolerated() {
    const rows = [];
    for (const spec of tolerate) {
      // Record independent jobs without making their definitions a condition of restore.
      if (mac) {
        const {path,sha} = await read(spec);
        check(sha);
        rows.push({...spec,path,sha});
      } else {
        const f = await show(spec.id,"Id,FragmentPath,DropInPaths,NeedDaemonReload");
        check(!f.DropInPaths && f.NeedDaemonReload==="no");
        rows.push({...spec,path:f.FragmentPath,sha:hash(definitionBytes(f.FragmentPath,manager.uid))});
      }
    }
    return rows;
  }
  async function read(spec:Spec, deadline?:number, afterStop=false):Promise<Managed> {
    const {id} = spec;
    if (mac) {
      const path = join(manager.directory,`${id}.plist`), sha = optionalDefinition(path,manager.uid,id);
      const target = `${domain}/${id}`, out = await command([...ctl,"print",target],"job",deadline);
      let pid:number|null = null;
      if (out) {
        const fields = new Map<string,string>();
        for (const [,key,value] of out.matchAll(/^\t(path|state|pid) = (.+)$/gm)) {
          check(!fields.has(key)); fields.set(key,value.trim());
        }
        check(sha && out.startsWith(`${target} = {`) && fields.get("path")===path);
        if (fields.get("state")==="running") {
          pid = Number(fields.get("pid")); check(Number.isSafeInteger(pid) && pid>0);
        } else {
          check(!fields.has("pid") && ["waiting","not running"].includes(fields.get("state") ?? ""));
          if (!tolerate.some(job=>job.id===id)) check(hash(definitionBytes(path,manager.uid,id,true))===sha);
        }
      }
      return {...spec,path,sha,pid,loaded:!!out,active:pid!==null,enabled:"",masked:false};
    }
    return readSystemd(spec,{afterStop});
  }
  async function readSystemd(spec:Spec,{afterStop,timerLabel}:{afterStop?:boolean;timerLabel?:string}):Promise<Managed> {
    const {id}=spec;
    const timer = spec.kind === "systemd-timer";
    const f = await show(id,"Id,ActiveState,Job,UnitFileState,LoadState,FragmentPath,DropInPaths,NeedDaemonReload,"+(timer ? "Triggers" : "MainPID"));
    // A stopped service can report failed until the next start.
    check(!f.Job && (["inactive","active"].includes(f.ActiveState) || afterStop && f.ActiveState==="failed"));
    const active = f.ActiveState === "active", masked = f.LoadState === "masked", loaded = f.LoadState === "loaded";
    check(!f.DropInPaths && f.NeedDaemonReload === "no" && (loaded || !active && (masked || f.LoadState === "not-found")));
    check(masked ? ["masked-runtime","masked"].includes(f.UnitFileState) : loaded ? ["enabled","enabled-runtime","disabled","static","indirect"].includes(f.UnitFileState) : !f.UnitFileState && !f.FragmentPath);
    const path = f.FragmentPath;
    const bytes = loaded ? definitionBytes(path,manager.uid) : null;
    if(bytes && timerLabel){
      try {
        const targets=installTargets(bytes,timer);
        if(timer)timerLinks(manager.directory,id,path,f.UnitFileState==='enabled',targets);
      } catch {throw new UnsupportedTimerDefinition(`timer-definition-unsupported:${timerLabel}`);}
    }
    const sha = bytes ? hash(bytes) : "";
    check(timer || /^(0|[1-9][0-9]*)$/.test(f.MainPID));
    const pid = timer ? null : Number(f.MainPID);
    check(timer || Number.isSafeInteger(pid) && (active ? pid!>0 : pid===0));
    const drain = timer && loaded ? spec.drain ?? f.Triggers : spec.drain;
    if (timer && loaded) check(service(drain) && f.Triggers === drain);
    return {...spec,...(drain ? {drain}:{}),path,sha,pid:pid || null,active,masked,loaded,enabled:f.UnitFileState};
  }
  function same(a:Managed,b:Managed,includePid=false) {
    return canonicalJson({...a,pid:includePid?a.pid:null}) === canonicalJson({...b,pid:includePid?b.pid:null});
  }
  // Only observations are retried. A missing effect reply always returns to the journal owner.
  async function waitFor(ms:number, ready:(deadline:number)=>Promise<boolean>) {
    const deadline = performance.now()+ms;
    while (performance.now()<deadline) {
      if (await ready(deadline) && performance.now()<=deadline) return;
      const left = deadline-performance.now();
      if (left>0) await new Promise(resolve=>setTimeout(resolve,Math.min(250,Math.ceil(left))));
    }
    throw Error("manager-unverified");
  }
  async function off(spec:Spec,prior:Managed,deadline?:number) {
    const row = await read(spec,deadline,true);
    check(same({...prior,loaded:mac ? false : prior.loaded,active:false},row));
    if (mac && prior.pid) {
      const pids = (await command(["/bin/ps","-axo","pid="],undefined,deadline)).trim().split(/\s+/);
      check(pids.every(p=>/^\d+$/.test(p)) && !pids.includes(String(prior.pid)));
    }
    if (prior.drain) {
      const id = prior.drain;
      await waitFor(60_000,async end=>{
        const drain = await show(id,"Id,LoadState,ActiveState,Job",end);
        check(["loaded","masked"].includes(drain.LoadState));
        return !drain.Job && ["inactive","failed"].includes(drain.ActiveState);
      });
      // The timer or its definition may have changed while the dispatch drained.
      check(same({...prior,active:false},await read(spec,undefined,true)));
    }
  }
  async function change(spec:Spec,prior:Managed,restore:boolean, authorize:()=>Promise<void>) {
    const {id} = spec;
    const effect = async (...args:string[]) => { await authorize(); await command([...ctl,...args]); };
    const current = await read(spec,undefined,restore);
    if (restore) {
      // A lost reply can leave each control independently at either end of its transition.
      if (same(prior,current)) return;
      check(prior.loaded && (mac || prior.active));
      await off(spec,prior);
    } else check(same(prior,current,true));
    if (mac && prior.loaded) {
      if (restore) await effect("bootstrap",domain,prior.path);
      else await effect("bootout",`${domain}/${id}`);
      return waitFor(5_000,async end=>{
        try {
          if (restore) return same(prior,await read(spec,end));
          await off(spec,prior,end);
          return true;
        } catch { return false; } // launchd can still be scheduling or removing the job.
      });
    }
    if (prior.loaded && (prior.active || spec.kind==="systemd-service")) await effect(restore ? "start" : "stop",id);
    if (restore) check(same(prior,await read(spec))); else await off(spec,prior);
  }
  // A timer owns only its switch. Its one dispatch service must be idle and
  // cannot have an independent login grant. Never start the service ourselves.
  async function timer(id:string) {
    try {
      check(!mac && valid(id) && id.endsWith('.timer'));
      const unit=await readSystemd({kind:'systemd-timer',id},{timerLabel:id});
      check(unit.loaded && unit.drain && ['enabled','disabled'].includes(unit.enabled));
      const target=await readSystemd({kind:'systemd-service',id:unit.drain},{timerLabel:id});
      check(target.loaded && !target.active && ['disabled','static'].includes(target.enabled));
      return {unit,target};
    } catch (error) {
      if(error instanceof UnsupportedTimerDefinition)throw error;
      throw Error(`timer-drift:${id}`);
    }
  }
  async function setTimer(prior:Managed,target:Managed,enabled:boolean,active:boolean,authorize:()=>Promise<void>) {
    const {id}=prior;
    let expected=prior;
    async function verify(){
      const live=await timer(id);
      if(!same(live.unit,expected,true) || !same(live.target,target,true))throw Error(`timer-drift:${id}`);
    }
    async function effect(verb:'disable'|'enable'|'stop'|'start',next:Managed){
      await authorize();
      try {await command([...ctl,verb,id,'--quiet']);} catch {throw Error(`timer-drift:${id}`);}
      expected=next;
      await verify();
    }
    await verify();
    if((prior.enabled==='enabled')!==enabled)await effect(enabled?'enable':'disable',{...expected,enabled:enabled?'enabled':'disabled'});
    if(prior.active!==active)await effect(active?'start':'stop',{...expected,active});
  }
  return {targets,tolerated,inventory,read,off,change,timer,setTimer};
}
