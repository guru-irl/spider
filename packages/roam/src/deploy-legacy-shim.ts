import type { FleetSpec, TargetState } from "./fleet-record";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site, type Stage } from "./deploy-wire";
import { privateBytes } from "./fleet-observe";

type At = Stage["manifest"]["from"];
export type ShimSnapshot = { path:string; dev:string; ino:string; mode:number; sha256:string; bytes:Buffer };
type Journal = { version:1; run:string; action:string; slot:string; original:{path:string;dev:string;ino:string;mode:number;sha256:string;content:string}; noticeSha256:string };
const limit = 256 * 1024;
const hash = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
function check(value:unknown):asserts value { if (!value) throw Error("legacy-shim-unverified"); }
function keys(value:unknown, expected:string):value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === expected;
}
function directory(path:string):void {
  check(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path && process.getuid !== undefined);
  const st = lstatSync(path);
  check(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o022));
}
function syncDirectory(path:string):void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function inertNotice(run:string):Buffer {
  check(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(run));
  const bytes = Buffer.from(`export default function(pi) {\n  pi.on("session_start", (_event, ctx) => {\n    const message = "Spider is paused for deployment ${run}.";\n    if (ctx.hasUI) ctx.ui.notify(message, "warning");\n    else process.stderr.write(message + "\\n");\n  });\n}\n`);
  // Pin the notice exercised by the fresh-load and reload tests, apart from its validated run ID.
  check(hash(Buffer.from(bytes.toString().replace(run, ""))) === "741467c7566d843321a8dde3f6a249c6bb11e80e0c21c7cc112c127d5c6633c8");
  return bytes;
}
export const inertTemplatePath = "scripts/release/legacy-inert.mjs";

/** The approval signs the template before the per-attempt run ID is assigned. */
export function verifyInertTemplate(run:string,manifest:Buffer,manifestSha256:string,bytes:Buffer|undefined):string {
  if (!bytes) throw Error("trial-inert-shim-missing");
  if (hash(manifest)!==manifestSha256) throw Error("trial-inert-shim-invalid");
  const entries=(strictFleetJson(manifest) as {entries:{path:string;sha256:string;size:number}[]}).entries;
  const rows=entries.filter(e=>e.path===inertTemplatePath);
  const notice=inertNotice(run);
  if (rows.length!==1 || rows[0].sha256!==hash(bytes) || rows[0].size!==bytes.length ||
      !bytes.equals(Buffer.from(notice.toString().replace(run,"__SPIDER_DEPLOY_RUN__")))) throw Error("trial-inert-shim-invalid");
  return hash(notice);
}
/** A capability authorizes only a fresh preflight, stage or pause, never a stop. */
export function beforeLoaderFence(spec:FleetSpec,target:TargetState,digest:string):boolean {
  return spec.version===3 && spec.cut.attempt===spec.run && digest===hash(inertNotice(spec.run)) &&
    target.history.every(e=>e.intent.step==="preflight" || e.intent.step==="stage" || e.intent.step==="pause" && !e.result);
}
export function captureLegacyShim(path:string):ShimSnapshot {
  check(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path);
  directory(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    check(before.isFile() && before.nlink === 1n && before.uid === BigInt(process.getuid!()) && before.size > 0n &&
      before.size <= BigInt(limit) && !(before.mode & 0o7022n));
    const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(path,{bigint:true});
    check(BigInt(bytes.length) === before.size && before.dev === after.dev && before.ino === after.ino &&
      before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs &&
      named.isFile() && named.dev === before.dev && named.ino === before.ino && named.ctimeNs === before.ctimeNs && realpathSync(path) === path);
    return {path,dev:before.dev.toString(),ino:before.ino.toString(),mode:Number(before.mode & 0o7777n),sha256:hash(bytes),bytes};
  } finally { closeSync(fd); }
}
function same(a:ShimSnapshot,b:ShimSnapshot,identity:boolean):boolean {
  return a.path === b.path && a.mode === b.mode && a.sha256 === b.sha256 && a.bytes.equals(b.bytes) &&
    (!identity || a.dev === b.dev && a.ino === b.ino);
}
function save(path:string,bytes:Buffer,mode:number):void {
  const parent = dirname(path); directory(parent);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,mode);
  let complete=false;
  try { fchmodSync(fd,mode); writeFileSync(fd,bytes); fsyncSync(fd); complete=true; }
  finally { closeSync(fd); if(!complete){unlinkSync(path);syncDirectory(parent);} }
  syncDirectory(parent);
}
export function saveLegacyFence(site:Site,at:At,snapshot:ShimSnapshot):Artifact {
  check(at.slot === "act" && same(snapshot,captureLegacyShim(snapshot.path),true));
  const original = {path:snapshot.path,dev:snapshot.dev,ino:snapshot.ino,mode:snapshot.mode,sha256:snapshot.sha256,content:snapshot.bytes.toString("base64")};
  const journal:Journal = {version:1,run:at.run,action:at.action,slot:at.slot,original,noticeSha256:hash(inertNotice(at.run))};
  const bytes = Buffer.from(canonicalJson(journal)), name = "legacy-shim.json";
  check(bytes.length <= limit * 2);
  const path = artifactPath(site,at.run,at.action,at.slot,name), ref={name,sha256:hash(bytes),bytes:bytes.length};
  try { save(path,bytes,0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    check(same(load(site,at,ref).original,snapshot,true));
  }
  return ref;
}
function load(site:Site,from:At,ref:Artifact):{journal:Journal;original:ShimSnapshot} {
  check(from.slot === "act" && ref.name === "legacy-shim.json" && /^[a-f0-9]{64}$/.test(ref.sha256) &&
    Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= limit * 2);
  const path = artifactPath(site,from.run,from.action,from.slot,ref.name), fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes:Buffer;
  try {
    const before = fstatSync(fd,{bigint:true});
    check(before.isFile() && before.nlink === 1n && before.uid === BigInt(process.getuid!()) && (before.mode & 0o7777n) === 0o600n && before.size === BigInt(ref.bytes));
    bytes = readFileSync(fd);
    const after = fstatSync(fd,{bigint:true}), named = lstatSync(path,{bigint:true});
    check(before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.ctimeNs === after.ctimeNs &&
      named.dev === before.dev && named.ino === before.ino && named.ctimeNs === before.ctimeNs && hash(bytes) === ref.sha256);
  } finally { closeSync(fd); }
  const value = strictFleetJson(bytes);
  check(keys(value,"action,noticeSha256,original,run,slot,version") && value.version === 1 && value.run === from.run && value.action === from.action && value.slot === from.slot &&
    value.noticeSha256 === hash(inertNotice(from.run)) && keys(value.original,"content,dev,ino,mode,path,sha256"));
  const row = value.original;
  check(typeof row.path === "string" && typeof row.dev === "string" && /^\d+$/.test(row.dev) && typeof row.ino === "string" && /^\d+$/.test(row.ino) &&
    Number.isInteger(row.mode) && (row.mode as number) >= 0 && (row.mode as number) <= 0o777 && !((row.mode as number) & 0o022) &&
    typeof row.sha256 === "string" && /^[a-f0-9]{64}$/.test(row.sha256) && typeof row.content === "string");
  const content = Buffer.from(row.content,"base64");
  check(content.length > 0 && content.length <= limit && content.toString("base64") === row.content && hash(content) === row.sha256 &&
    Buffer.from(canonicalJson(value)).equals(bytes));
  const original:ShimSnapshot = {path:row.path,dev:row.dev,ino:row.ino,mode:row.mode as number,sha256:row.sha256,bytes:content};
  return {journal:value as Journal,original};
}
export function legacyFenceOriginal(site:Site,from:At,ref:Artifact):ShimSnapshot {
  return load(site,from,ref).original;
}
export function existingLegacyFence(site:Site,from:At,expected:Omit<ShimSnapshot,'bytes'>):Artifact|null {
  const name='legacy-shim.json',path=artifactPath(site,from.run,from.action,from.slot,name);
  let bytes:Buffer;
  try { bytes=privateBytes(path,limit*2); }
  catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return null; throw error; }
  const ref={name,sha256:hash(bytes),bytes:bytes.length},original=legacyFenceOriginal(site,from,ref);
  check(original.path===expected.path && original.dev===expected.dev && original.ino===expected.ino &&
    original.mode===expected.mode && original.sha256===expected.sha256);
  return ref;
}
export function observeLegacyFence(site:Site,from:At,ref:Artifact):"before"|"after"|"unknown" {
  try {
    const {original,journal} = load(site,from,ref), current = captureLegacyShim(original.path);
    if (same(current,original,true)) return "before";
    if (current.mode === original.mode && current.sha256 === journal.noticeSha256 && current.bytes.equals(inertNotice(from.run))) return "after";
    return "unknown";
  } catch { return "unknown"; }
}
async function replace(site:Site,from:At,ref:Artifact,guard:()=>Promise<void>,direction:"fence"|"restore"):Promise<void> {
  const {original,journal} = load(site,from,ref);
  const expected = direction === "fence" ? "before" : "after";
  await guard();
  const observed=observeLegacyFence(site,from,ref);
  if (direction==='fence' && observed==='after') return;
  check(observed === expected);
  const parent = dirname(original.path), bytes = direction === "fence" ? inertNotice(from.run) : original.bytes;
  const temp = join(parent,`.spider-fence-${randomBytes(16).toString("hex")}.tmp`);
  let created=false;
  try {
    save(temp,bytes,original.mode);created=true;
    await guard();
    check(observeLegacyFence(site,from,ref) === expected);
    directory(parent);
    renameSync(temp,original.path);created=false;
    syncDirectory(parent);
    const current = captureLegacyShim(original.path);
    check(current.mode === original.mode && current.sha256 === (direction === "fence" ? journal.noticeSha256 : original.sha256) && current.bytes.equals(bytes));
  } finally { if(created){unlinkSync(temp);syncDirectory(parent);} }
}
export async function installLegacyFence(site:Site,from:At,ref:Artifact,guard:()=>Promise<void>):Promise<void> {
  return replace(site,from,ref,guard,"fence");
}
export async function recoverLegacyShim(site:Site,from:At,ref:Artifact,guard:()=>Promise<void>):Promise<void> {
  return replace(site,from,ref,guard,"restore");
}

/** Recovery can find the original shim, its saved journal or the exact inert notice.
 * Never overwrite an unrecognized loader. Re-establish exclusion at the rename. */
export async function reconcileHeldShim(site:Site,from:At,pin:Omit<ShimSnapshot,'bytes'>,recheck:()=>Promise<void>):Promise<Artifact> {
  await recheck();
  const name='legacy-shim.json',file=artifactPath(site,from.run,from.action,from.slot,name);
  const matches=(s:ShimSnapshot)=>s.path===pin.path && s.dev===pin.dev && s.ino===pin.ino && s.mode===pin.mode && s.sha256===pin.sha256;
  let ref:Artifact;
  if (lstatSync(file,{throwIfNoEntry:false})) {
    const bytes=privateBytes(file,limit*2);
    ref={name,bytes:bytes.length,sha256:hash(bytes)};
    check(matches(load(site,from,ref).original));
  } else {
    const original=captureLegacyShim(pin.path);
    check(matches(original));
    ref=saveLegacyFence(site,from,original);
  }
  if (observeLegacyFence(site,from,ref)==='before') await installLegacyFence(site,from,ref,recheck);
  check(observeLegacyFence(site,from,ref)==='after');
  return ref;
}


type HeldRef={from:At;artifact:Artifact};
function recoveryRows(site:Site,from:At,ref:Artifact,pin:Omit<ShimSnapshot,'bytes'>,hold:HeldRef){
  check(hold.from.run===from.run && hold.from.slot==='act' && hold.artifact.name==='pause-hold.json');
  const held=privateBytes(artifactPath(site,hold.from.run,hold.from.action,hold.from.slot,hold.artifact.name),1048576);
  check(held.length===hold.artifact.bytes && hash(held)===hold.artifact.sha256);
  const original=legacyFenceOriginal(site,from,ref);
  check(original.path===pin.path && original.dev===pin.dev && original.ino===pin.ino && original.mode===pin.mode && original.sha256===pin.sha256);
  const intent={version:1,kind:'shim-recovery-intent',run:from.run,machine:site.machine,previous:ref.sha256,hold:hold.artifact.sha256,original:pin.sha256};
  const intentBytes=Buffer.from(canonicalJson(intent));
  const receipt={version:1,kind:'shim-recovery',run:from.run,machine:site.machine,previous:hash(intentBytes),journal:ref.sha256,
    hold:hold.artifact.sha256,sha256:pin.sha256,mode:pin.mode};
  const receiptBytes=Buffer.from(canonicalJson(receipt));
  return {original,intentBytes,receiptBytes};
}
function recoveryFile(site:Site,from:At,name:string,bytes:Buffer):Artifact {
  const file=artifactPath(site,from.run,from.action,from.slot,name);
  try {save(file,bytes,0o600);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  check(privateBytes(file,limit*2).equals(bytes));
  return {name,bytes:bytes.length,sha256:hash(bytes)};
}
/** Restore the exact original loader, adopting a prior rename only after the durable intent. */
export async function restoreHeldLegacy(site:Site,from:At,ref:Artifact,pin:Omit<ShimSnapshot,'bytes'>,hold:HeldRef,guard:()=>Promise<void>):Promise<Artifact>{
  const {original,intentBytes,receiptBytes}=recoveryRows(site,from,ref,pin,hold);
  const intentFile=artifactPath(site,from.run,from.action,from.slot,'shim-recovery-intent.json');
  const hadIntent=!!lstatSync(intentFile,{throwIfNoEntry:false});
  await guard();
  recoveryFile(site,from,'shim-recovery-intent.json',intentBytes);
  const current=captureLegacyShim(original.path);
  if(current.sha256===original.sha256 && current.mode===original.mode && current.bytes.equals(original.bytes)){
    check(hadIntent || current.dev===original.dev && current.ino===original.ino);
  } else {
    check(observeLegacyFence(site,from,ref)==='after');
    await recoverLegacyShim(site,from,ref,guard);
  }
  await guard();
  const after=captureLegacyShim(original.path);
  check(after.sha256===original.sha256 && after.mode===original.mode && after.bytes.equals(original.bytes));
  return recoveryFile(site,from,'shim-recovered.json',receiptBytes);
}
/** Readback for a later site observation; the receipt never authorizes a write. */
export function verifyHeldLegacyRecovery(site:Site,from:At,ref:Artifact,pin:Omit<ShimSnapshot,'bytes'>,hold:HeldRef):Artifact {
  const {original,intentBytes,receiptBytes}=recoveryRows(site,from,ref,pin,hold);
  check(privateBytes(artifactPath(site,from.run,from.action,from.slot,'shim-recovery-intent.json'),limit*2).equals(intentBytes));
  const name='shim-recovered.json',bytes=privateBytes(artifactPath(site,from.run,from.action,from.slot,name),limit*2);
  const current=captureLegacyShim(original.path);
  check(bytes.equals(receiptBytes) && current.sha256===original.sha256 && current.mode===original.mode && current.bytes.equals(original.bytes));
  return {name,bytes:bytes.length,sha256:hash(bytes)};
}
