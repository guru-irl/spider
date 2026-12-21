import { isSessionId } from "./session-id";
import { userDataDirectory, userDataFile } from "./user-data-integrity";
import { isThinkingLevel } from "@spider/db-core/thinking";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readSessionHeader } from "@spider/herdr/sessions/launcher";
import { DEFAULT_LIMITS } from "./contracts";
import { inspectSessionSync } from "./session-file";
import { artifactPath, canonicalJson, parseSession, strictFleetJson, type Artifact, type Roster, type Session, type Site } from "./deploy-wire";
import { validJob } from "./fleet-observe";
import { observeProcesses, type ActivityDetail, type ProcessSnapshot } from "./deploy-processes";
import type {VerifiedLegacyTree} from './deploy-site-physical';
import type { Digest, Home } from "./fleet-record";

type Selection = Pick<Session,"provider"|"model"|"thinking">;
type Entry = { id:string; parent:string|null; type:string; provider?:unknown; modelId?:unknown; thinkingLevel?:unknown };
type Transcript = { selection:Partial<Selection>; leaf:string; bytes:number; sha256:string; parents:ReadonlyMap<string,string|null> };
const wanted = new Set(["id","parentId","type","provider","modelId","thinkingLevel"]);
function invalid():never { throw Error("invalid-session"); }

/** Retain only top-level branch and selection metadata, even for large message records. */
class MetadataLine {
  private depth = 0;
  private state:"start"|"key"|"colon"|"value"|"scalar"|"after"|"done" = "start";
  private inString = false;
  private escaped = false;
  private stringKind:"key"|"value"|"nested" = "nested";
  private token:number[]|null = null;
  private key = "";
  private fields:Record<string,unknown> = Object.create(null) as Record<string,unknown>;

  private push(byte:number):void {
    if (!this.token) return;
    if (this.token.length >= 4096) {
      if (this.stringKind === "key") { this.token = null; return; }
      invalid();
    }
    this.token.push(byte);
  }
  private decoded():unknown {
    if (!this.token) return undefined;
    try { return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.from(this.token))); }
    catch { return invalid(); }
  }
  private save(value:unknown):void {
    if (!wanted.has(this.key)) return;
    if (Object.hasOwn(this.fields,this.key)) invalid();
    this.fields[this.key] = value;
  }
  private finishScalar():void { this.save(this.decoded()); this.token = null; this.state = "after"; }
  write(byte:number):void {
    if (this.inString) {
      this.push(byte);
      if (this.escaped) { this.escaped = false; return; }
      if (byte === 92) { this.escaped = true; return; }
      if (byte !== 34) return;
      this.inString = false;
      if (this.stringKind === "key") { const key = this.decoded(); this.key = typeof key === "string" ? key : ""; this.state = "colon"; }
      else if (this.stringKind === "value") { this.save(this.decoded()); this.state = "after"; }
      this.token = null;
      return;
    }
    if (this.depth > 1) {
      if (byte === 34) { this.inString = true; this.stringKind = "nested"; this.token = null; }
      else if (byte === 123 || byte === 91) this.depth++;
      else if (byte === 125 || byte === 93) this.depth--;
      return;
    }
    if (this.state === "scalar") {
      if (byte !== 44 && byte !== 125 && byte !== 32 && byte !== 9 && byte !== 13) { this.push(byte); return; }
      this.finishScalar();
    }
    if (byte === 32 || byte === 9 || byte === 13) return;
    if (this.state === "start" && byte === 123) { this.depth = 1; this.state = "key"; return; }
    if (this.state === "key" && byte === 125) { this.depth = 0; this.state = "done"; return; }
    if (this.state === "key" && byte === 34) {
      this.inString = true; this.stringKind = "key"; this.token = [34]; return;
    }
    if (this.state === "colon" && byte === 58) { this.state = "value"; return; }
    if (this.state === "value") {
      if (byte === 34) { this.inString = true; this.stringKind = "value"; this.token = wanted.has(this.key) ? [34] : null; return; }
      if (byte === 123 || byte === 91) { this.save(undefined); this.depth++; this.state = "after"; return; }
      this.stringKind = "value"; this.token = wanted.has(this.key) ? [byte] : null; this.state = "scalar"; return;
    }
    if (this.state === "after" && byte === 44) { this.state = "key"; return; }
    if (this.state === "after" && byte === 125) { this.depth = 0; this.state = "done"; return; }
    invalid();
  }
  finish():Record<string,unknown> {
    if (this.inString || this.depth !== 0 || this.state !== "done") invalid();
    return this.fields;
  }
}

type Pin = {session:string;leaf:string;bytes:number;sha256:string;terminalPid:number;terminalBirth:string;executable:string};
type BrokerOwner = {session:string;pid:number;birth:string};
type PinnedRoster = {boot:string;bySession:Map<string,Pin>;brokers:BrokerOwner[]};
function transcript(file:string, prior?:Pick<Pin,'leaf'|'bytes'|'sha256'>):Transcript {
  if (!isAbsolute(file) || resolve(file) !== file || realpathSync(file) !== file || !userDataDirectory(lstatSync(dirname(file)))) invalid();
  const fd = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const entries = new Map<string,Entry>();
  const hash = createHash("sha256"), prefix = createHash("sha256"), buffer = Buffer.allocUnsafe(64*1024);
  let header:string|undefined, leaf:string|undefined, size = 0, line = new MetadataLine(), lineStart = 0;
  try {
    const before = fstatSync(fd);
    if (!userDataFile(before) || before.size <= 0 || before.size > DEFAULT_LIMITS.sessionBytes) invalid();
    while (size < before.size) {
      const count = readSync(fd,buffer,0,Math.min(buffer.length,before.size-size),size);
      if (!count) invalid();
      hash.update(buffer.subarray(0,count));
      if (prior && size < prior.bytes) prefix.update(buffer.subarray(0,Math.min(count,prior.bytes-size)));
      for (let i=0;i<count;i++) {
        if (buffer[i] !== 10) { line.write(buffer[i]); continue; }
        const row = line.finish();
        if (header === undefined) {
          if (row.type !== "session" || typeof row.id !== "string") invalid();
          header = row.id;
        } else {
          if (typeof row.type !== "string" || typeof row.id !== "string" || !row.id || entries.has(row.id) ||
            !(row.parentId === null || typeof row.parentId === "string" && entries.has(row.parentId))) invalid();
          entries.set(row.id,{id:row.id,parent:row.parentId,type:row.type,provider:row.provider,modelId:row.modelId,thinkingLevel:row.thinkingLevel});
          leaf = row.id;
        }
        line = new MetadataLine(); lineStart = size+i+1;
      }
      size += count;
    }
    const after = fstatSync(fd), named = lstatSync(file);
    if (!named.isFile() || named.dev !== before.dev || named.ino !== before.ino || after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || lineStart !== size || !header || !leaf) invalid();
    const digest = hash.digest("hex"), verified = inspectSessionSync(file,header);
    if (verified.size !== size || verified.sha256 !== digest || verified.leaf !== leaf) invalid();
    if (prior) {
      if (size < prior.bytes || prefix.digest("hex") !== prior.sha256) invalid();
      let id:string|null = leaf;
      while (id && id !== prior.leaf) id = entries.get(id)?.parent ?? null;
      if (id !== prior.leaf) invalid();
    }
    let provider:string|undefined, model:string|undefined, thinking:Selection["thinking"]|undefined;
    // Pi resumes the final persisted leaf; navigation not followed by a write is not persisted across restart.
    for (let id:string|null = leaf; id; ) {
      const entry = entries.get(id);
      if (!entry) invalid();
      if (entry.type === "model_change" && provider === undefined) {
        if (typeof entry.provider !== "string" || typeof entry.modelId !== "string") invalid();
        provider = entry.provider; model = entry.modelId;
      }
      if (entry.type === "thinking_level_change" && thinking === undefined) {
        if (!isThinkingLevel(entry.thinkingLevel)) invalid();
        thinking = entry.thinkingLevel as Selection["thinking"];
      }
      id = entry.parent;
    }
    if (provider !== undefined && (!/^[A-Za-z0-9._/:-]{1,128}$/.test(provider) || !model || !/^[A-Za-z0-9._/:-]{1,128}$/.test(model))) invalid();
    const selection:Partial<Selection> = {...(provider === undefined ? {} : {provider,model}),...(thinking === undefined ? {} : {thinking})};
    return {selection,leaf,bytes:size,sha256:digest,parents:new Map([...entries].map(([id,e]) => [id,e.parent]))};
  } finally { closeSync(fd); }
}

function selectedSelection(recorded:Partial<Selection>, live?:Readonly<{provider:string;model:string;thinking:string}>):Selection {
  const chosen = live ?? recorded;
  if (typeof chosen.provider !== 'string' || !/^[A-Za-z0-9._/:-]{1,128}$/.test(chosen.provider) ||
      typeof chosen.model !== 'string' || !/^[A-Za-z0-9._/:-]{1,128}$/.test(chosen.model) ||
      !isThinkingLevel(chosen.thinking) ||
      recorded.provider !== undefined && recorded.provider !== chosen.provider || recorded.model !== undefined && recorded.model !== chosen.model ||
      recorded.thinking !== undefined && recorded.thinking !== chosen.thinking) invalid();
  return {provider:chosen.provider,model:chosen.model,thinking:chosen.thinking as Selection['thinking']};
}
export function readSelection(file:string, live?:Selection):Selection { return selectedSelection(transcript(file).selection,live); }

export function stoppedTranscript(row:Session,prior:Pick<Pin,'leaf'|'bytes'|'sha256'>):{session:string;leaf:string;bytes:number;sha256:string} {
  const value=transcript(row.file,prior),inspected=inspectSessionSync(row.file,row.home.sessionId);
  selectedSelection(value.selection,row);
  if(inspected.cwd!==row.cwd || inspected.leaf!==value.leaf || inspected.size!==value.bytes || inspected.sha256!==value.sha256)invalid();
  return {session:row.home.sessionId,leaf:value.leaf,bytes:value.bytes,sha256:value.sha256};
}

export const unprovenTurn = {state:'unproven',reason:'v14-no-turn-renewal'} as const;
export type TurnObservation = ({state:"idle"|"busy"|"unknown"|"stopped"}|typeof unprovenTurn) & {session:string;ageMs:number|null;seq:number|null;since:number|null;renewedAt:number|null;observedAt:number;boot:string;owner:{pid:number;birth:string}};
export type CensusStrictness = 'compatible'|'migration';
export type CapturedRoster = Roster & {turns:readonly TurnObservation[];strictness:CensusStrictness};
export type QuietResult = {strictness:CensusStrictness;writers:Artifact};
export type CensusResult = {homes:Home[];writers:Artifact;unknown:number;turns:readonly TurnObservation[];busy:Roster['busy'];strictness:CensusStrictness;valid:boolean};
function checkStrictness(strict:CensusStrictness):void {
  if (strict !== 'compatible' && strict !== 'migration') invalid();
}
// A compatible deploy drains the owners, not child or write activity.
// Both stay in the census evidence. Migration also requires neither to be present.
function ownersStopped(current:CensusResult):boolean {
  return current.valid && current.homes.every(home => home.owner === null) && current.turns.every(turn => turn.state === 'stopped');
}
export function requireMigrationQuiet(result:CensusResult):void {
  if (result.strictness !== 'migration' || !ownersStopped(result) || result.unknown !== 0 || result.busy.length) throw Error('migration-quiet-required');
}
type ActionLocation = {run:string;action:Digest;slot:string};
type RosterSources = {external:ActionLocation;writers:ActionLocation};
function turnReading(session:Session, turn:import("@spider/herdr/sessions/presence").PresenceMetadata["turn"], now:number):TurnObservation {
  const owner = session.home.owner;
  if (!owner) invalid();
  const valid = turn && typeof turn.active === "boolean" && Number.isSafeInteger(turn.since) && turn.since >= 0 && turn.since <= now && Number.isSafeInteger(turn.seq) && turn.seq >= 0 && Number.isSafeInteger(turn.renewedAt) && turn.renewedAt >= 0 && turn.renewedAt <= now;
  return {session:session.home.sessionId,state:valid ? turn.active ? "busy" : "idle" : "unknown",ageMs:valid ? now-turn.since : null,
    seq:valid ? turn.seq : null,since:valid ? turn.since : null,renewedAt:valid ? turn.renewedAt : null,observedAt:now,boot:session.boot,owner};
}
/** The presence label can contradict the tree, but cannot establish it. */
export function missingLegacyTurn(tree:VerifiedLegacyTree|undefined,session:Session,row:ProcessSnapshot['rows'][number]):boolean {
  if (!tree || row.presence.turn!==undefined) return false;
  const {lock,presence}=row,owner=session.home.owner;
  if (!owner || !presence.build || buildLabel(presence.build)!==tree.build || session.home.build!==tree.build ||
      !lock || lock.identity.pid!==owner.pid || lock.identity.startIdentity!==owner.birth || lock.bootId!==session.boot ||
      lock.pendingOperationId!==null || lock.pendingFile!==null || lock.pendingCoreId!==null) invalid();
  return true;
}
function liveTurn(session:Session,row:ProcessSnapshot['rows'][number],now:number,tree?:VerifiedLegacyTree):TurnObservation {
  const reading=turnReading(session,row.presence.turn,now);
  return missingLegacyTurn(tree,session,row)?{...reading,...unprovenTurn}:reading;
}
function readArtifact(site:Site, from:ActionLocation, ref:Artifact):Buffer {
  const file = artifactPath(site,from.run,from.action,from.slot,ref.name);
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > 1024*1024 ||
      process.getuid && before.uid !== process.getuid() || (before.mode & 0o7777) !== 0o600) invalid();
    const bytes = readFileSync(fd), after = fstatSync(fd), named = lstatSync(file);
    if (before.dev !== named.dev || before.ino !== named.ino || after.size !== before.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== ref.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== ref.sha256) invalid();
    return bytes;
  } finally { closeSync(fd); }
}
function writeArtifact(site:Site, at:ActionLocation, prefix:string, value:unknown):Artifact {
  const bytes = Buffer.from(canonicalJson(value));
  if (bytes.length > 1024*1024) invalid();
  const name = `${prefix}-${randomBytes(8).toString("hex")}.json`, file = artifactPath(site,at.run,at.action,at.slot,name);
  const fd = openSync(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { writeFileSync(fd,bytes); fsyncSync(fd); } finally { closeSync(fd); }
  const dir = openSync(dirname(file),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(dir); } finally { closeSync(dir); }
  const ref = {name,sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length};
  readArtifact(site,at,ref);
  return ref;
}
function buildLabel(build:NonNullable<import("@spider/herdr/sessions/presence").PresenceBuild>):string {
  if (!/^[a-f0-9]{7,40}$/.test(build.sha) || build.dirty || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(build.builtAt) ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(build.version)) invalid();
  return `${build.sha}@${build.builtAt} v${build.version}`;
}

function pins(site:Site, saved:Roster, at:ActionLocation, strict:CensusStrictness):PinnedRoster {
  const value = strictFleetJson(readArtifact(site,at,saved.writers)) as {version?:unknown;strictness?:unknown;boot?:unknown;sessions?:unknown;brokers?:unknown};
  if (!value || value.version !== 1 || value.strictness !== 'compatible' && value.strictness !== 'migration' || strict === 'migration' && value.strictness !== 'migration' || typeof value.boot !== "string" || !value.boot || !Array.isArray(value.sessions) || saved.sessions.some(session => session.boot !== value.boot)) invalid();
  const result = new Map<string,Pin>();
  for (const raw of value.sessions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
    const pin = raw as Pin;
    if (Object.keys(raw).sort().join(",") !== "bytes,executable,leaf,session,sha256,terminalBirth,terminalPid" || !isSessionId(pin.session) ||
      typeof pin.leaf !== "string" || !pin.leaf || !Number.isSafeInteger(pin.bytes) || pin.bytes <= 0 || !/^[a-f0-9]{64}$/.test(pin.sha256) ||
      !Number.isSafeInteger(pin.terminalPid) || pin.terminalPid <= 0 || typeof pin.terminalBirth !== "string" || !pin.terminalBirth || typeof pin.executable !== "string" || !isAbsolute(pin.executable) || resolve(pin.executable) !== pin.executable || result.has(pin.session)) invalid();
    result.set(pin.session,pin);
  }
  if (result.size !== saved.sessions.length) invalid();
  const brokers:BrokerOwner[] = [];
  if (value.brokers !== undefined) {
    if (!Array.isArray(value.brokers)) invalid();
    for (const raw of value.brokers) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
      const broker = raw as BrokerOwner;
      if (Object.keys(raw).sort().join(',') !== 'birth,pid,session' || !result.has(broker.session) || !Number.isSafeInteger(broker.pid) || broker.pid <= 0 || typeof broker.birth !== 'string' || !broker.birth || brokers.some(item => item.pid === broker.pid && item.birth === broker.birth)) invalid();
      brokers.push(broker);
    }
  }
  return {boot:value.boot,bySession:result,brokers};
}
function validDetail(detail:ActivityDetail,snapshot:ProcessSnapshot,known:(session:string)=>boolean):boolean {
  return known(detail.session) && Number.isSafeInteger(detail.ageMs) && detail.ageMs >= 0 &&
    (detail.kind === "child" ? Number.isSafeInteger(detail.pid) && detail.pid > 0 && !!detail.birth : detail.kind === "write" && /^[A-Za-z0-9_-]{1,128}$/.test(detail.id)) &&
    snapshot.busy.some(activity => activity.session === detail.session && activity.kind === detail.kind && activity.ageMs === detail.ageMs);
}
async function collect(site:Site, external:Artifact, from:ActionLocation, at:ActionLocation, strict:CensusStrictness, previous?:{roster:Roster;pins:PinnedRoster}, observed?:ProcessSnapshot, controller?:string|null,legacyTree?:VerifiedLegacyTree):Promise<CapturedRoster> {
  readArtifact(site,from,external);
  const snapshot = observed ?? await observeProcesses(site);
  if (!snapshot.boot || previous && snapshot.boot !== previous.pins.boot || !Number.isSafeInteger(snapshot.uid) || snapshot.uid < 0 || !Number.isSafeInteger(snapshot.unknown) || snapshot.unknown < 0 || strict === 'migration' && snapshot.unknown !== 0 || !snapshot.jobs.every(validJob) || snapshot.rosterProblems?.some(problem => !previous || previous.roster.sessions.some(session => session.home.sessionId === problem.session))) invalid();
  const sessions:Session[] = [], busy:Roster["busy"][number][] = [], turns:TurnObservation[] = [], evidence:Record<string,unknown>[] = [], seen = new Set<string>();
  for (const row of snapshot.rows) {
    const {presence,lock,process:owner,terminal,home} = row;
    if (presence.kind !== "top-level" || presence.mode !== "tui" || presence.extensionArguments.length !== 0) invalid();
    if (!isSessionId(presence.sessionId) || seen.has(presence.sessionId) || !presence.sessionFile || !lock || !terminal || !home ||
      lock.bootId !== snapshot.boot || lock.pendingOperationId !== null || lock.identity.pid !== presence.pid || lock.identity.startIdentity !== presence.startIdentity ||
      owner.kind !== "live" || !owner.pi || owner.uid !== snapshot.uid || owner.pid !== presence.pid || owner.birth !== presence.startIdentity || !isAbsolute(owner.executable) || resolve(owner.executable) !== owner.executable ||
      home.sessionId !== presence.sessionId || home.machine !== site.machine || home.owner?.pid !== presence.pid || home.owner.birth !== presence.startIdentity ||
      terminal.address !== presence.hcAddress || !presence.build || home.build !== buildLabel(presence.build)) invalid();
    seen.add(presence.sessionId);
    const old = previous?.roster.sessions.find(session => session.home.sessionId === presence.sessionId);
    const pin = previous?.pins.bySession.get(presence.sessionId);
    if (previous && (!old || !pin || pin.executable !== owner.executable)) invalid();
    if (terminal.pid !== owner.pid && !terminal.members.some(member => member.pid === owner.pid && member.birth === owner.birth) &&
      !(old?.launcher === "herdr-shell-child" && pin?.terminalPid === terminal.pid && pin.terminalBirth === terminal.birth &&
        old.home.owner?.pid === owner.pid && old.home.owner.birth === owner.birth)) invalid();
    const cwd = realpathSync(terminal.cwd), file = realpathSync(presence.sessionFile);
    if (cwd !== terminal.cwd || file !== presence.sessionFile) invalid();
    const header = await readSessionHeader(file);
    if (header.id !== presence.sessionId || header.cwd !== cwd) invalid();
    const saved = transcript(file,pin);
    const selection = selectedSelection(saved.selection,presence.selection);
    const role = old?.home.role ?? (presence.sessionId === controller ? "controller" : home.role === "router" ? "router" : "ordinary");
    const session = parseSession({home:{...home,role},kind:home.epoch === null ? "resident" : "managed",launcher:terminal.pid === owner.pid ? "herdr-pane" : "herdr-shell-child",
      uid:snapshot.uid,createdAt:terminal.createdAt,boot:snapshot.boot,core:terminal.core,terminal:terminal.id,cwd,file,...selection,
      ...(terminal.placement ? {placement:terminal.placement} : {})});
    if (old && !isDeepStrictEqual(old,session)) invalid();
    sessions.push(session);
    const turn = liveTurn(session,row,Date.now(),legacyTree);
    turns.push(turn);
    if (turn.state === "busy") busy.push({session:presence.sessionId,kind:"turn",ageMs:turn.ageMs!});
    evidence.push({session:presence.sessionId,leaf:saved.leaf,bytes:saved.bytes,sha256:saved.sha256,terminalPid:terminal.pid,terminalBirth:terminal.birth,executable:owner.executable});
  }
  if (previous && sessions.length !== previous.roster.sessions.length || !previous && site.role === "hub" && !sessions.some(session => session.home.role === "controller")) invalid();
  if (!Array.isArray(snapshot.busy) || !Array.isArray(snapshot.details) || !Array.isArray(snapshot.auxiliaries) || !Array.isArray(snapshot.holders)) invalid();
  for (const activity of snapshot.busy) {
    if (!seen.has(activity.session) || !["child","write"].includes(activity.kind) || !Number.isSafeInteger(activity.ageMs) || activity.ageMs < 0) invalid();
    busy.push(activity);
  }
  for (const detail of snapshot.details) if (!validDetail(detail,snapshot,session => seen.has(session))) invalid();
  for (const auxiliary of snapshot.auxiliaries) if (!Number.isSafeInteger(auxiliary.pid) || auxiliary.pid <= 0 || !auxiliary.birth || auxiliary.uid !== snapshot.uid || !["broker","supervisor"].includes(auxiliary.kind)) invalid();
  for (const holder of snapshot.holders) if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0 || !holder.birth || !isAbsolute(holder.path) || resolve(holder.path) !== holder.path) invalid();
  const brokers = snapshot.details.flatMap(detail => detail.kind === 'child' && snapshot.auxiliaries.some(item => item.kind === 'broker' && item.pid === detail.pid && item.birth === detail.birth) ? [{session:detail.session,pid:detail.pid,birth:detail.birth}] : []);
  const {childPins:children,brokers:connected}=snapshot as import('./deploy-ledger-writers').StrictSnapshot;
  if(strict==='migration')for(const {pid,birth,clients} of connected??[]){
    if(!clients.length || clients.some(id=>!seen.has(id)) || !snapshot.auxiliaries.some(a=>a.kind==='broker' && a.pid===pid && a.birth===birth))invalid();
    if(!brokers.some(item=>item.pid===pid && item.birth===birth))brokers.push({pid,birth,session:clients[0]});
  }
  const writers = writeArtifact(site,at,"writers",{version:1,...(children?{children}:{}),strictness:strict,unknown:snapshot.unknown,unknownWriters:snapshot.unknownWriters ?? [],boot:snapshot.boot,sessions:evidence,busy,turns,details:snapshot.details,auxiliaries:snapshot.auxiliaries,holders:snapshot.holders,brokers});
  return {sessions,jobs:snapshot.jobs,external,writers,busy,turns,strictness:strict};
}

export async function captureRoster(site:Site, external:Artifact, from:ActionLocation, at:ActionLocation, controller:string|null, strict:CensusStrictness):Promise<CapturedRoster> {
  checkStrictness(strict);
  if (site.role === "hub" ? !isSessionId(controller) : controller !== null) invalid();
  return collect(site,external,from,at,strict,undefined,undefined,controller);
}

export async function assertQuiet(site:Site, saved:Roster, from:RosterSources, at:ActionLocation, strict:CensusStrictness):Promise<QuietResult> {
  checkStrictness(strict);
  try {
    let writers:Artifact;
    if (strict === 'compatible') {
      const current = await census(site,saved,from,at,strict);
      if (!ownersStopped(current)) throw Error('busy');
      writers = current.writers;
    } else {
      for (const session of saved.sessions) parseSession(session);
      const current = await collect(site,saved.external,from.external,at,strict,{roster:saved,pins:pins(site,saved,from.writers,strict)});
      if (current.busy.length || current.turns.some(turn => turn.state !== "idle" || !turn.renewedAt)) throw Error("busy");
      writers = current.writers;
    }
    writeArtifact(site,at,"quiet",{version:1,strictness:strict,quiet:true,writers:writers.sha256});
    return {strictness:strict,writers};
  } catch {
    writeArtifact(site,at,"quiet",{version:1,strictness:strict,quiet:false});
    throw Error("not-quiet");
  }
}

type WriterObservation=()=>Promise<import('./deploy-ledger-writers').StrictSnapshot>;
async function strictWriters(observe:WriterObservation) {
  const snapshot=await observe();
  if (!/^[0-9a-f]{64}$/.test(snapshot.coverage) || snapshot.unknownWriters?.length || snapshot.rosterProblems?.length) invalid();
  return snapshot;
}
export async function captureLedgerRoster(site:Site,external:Artifact,at:ActionLocation,id:string|null,observe:WriterObservation,legacyTree?:VerifiedLegacyTree):Promise<CapturedRoster> {
  if (site.role==='hub' ? !id : id!==null) invalid();
  return collect(site,external,at,at,'migration',undefined,await strictWriters(observe),id,legacyTree);
}
/** During recovery, the old stage census cannot represent adopted successors.
 * Record the fresh strict scan, including receipt-backed absences and live turns. */
export function recoveryCensus(site:Site,at:ActionLocation,rows:readonly Session[],pending:ReadonlySet<string>,
    snapshot:import('./deploy-ledger-writers').StrictSnapshot,legacyTree?:VerifiedLegacyTree):CensusResult {
  const observedAt=Date.now(),homes:Home[]=[],turns:TurnObservation[]=[];
  if(snapshot.unknown || snapshot.unknownWriters?.length || snapshot.rosterProblems?.length || !/^[a-f0-9]{64}$/.test(snapshot.coverage))invalid();
  for(const row of rows){
    const session=row.home.sessionId,owner=row.home.owner,live=snapshot.rows.filter(r=>r.presence.sessionId===session);
    if(!owner || row.boot!==snapshot.boot || row.uid!==snapshot.uid)invalid();
    if(pending.has(session)){
      if(live.length || !snapshot.absent.some(proof=>isDeepStrictEqual(proof,owner)))invalid();
      homes.push({...row.home,owner:null});turns.push({...turnReading(row,undefined,observedAt),state:'stopped'});
    }else{
      if(live.length!==1 || live[0].presence.pid!==owner.pid || live[0].presence.startIdentity!==owner.birth)invalid();
      const turn=liveTurn(row,live[0],observedAt,legacyTree);
      if(turn.state==='unknown')invalid();
      homes.push(row.home);turns.push(turn);
    }
  }
  const unknown=turns.filter(turn=>turn.state==='unproven').length;
  const result={strictness:'migration' as const,valid:unknown===0,unknown,homes,turns,busy:snapshot.busy};
  const writers=writeArtifact(site,at,'recovery-census',{version:1,...result,coverage:snapshot.coverage});
  return {...result,writers};
}
export async function ledgerCensus(site:Site,saved:Roster,from:RosterSources,at:ActionLocation,observe:WriterObservation):Promise<CensusResult> {
  return sampleCensus(site,saved,from,at,'migration',()=>strictWriters(observe));
}
export async function census(site:Site, saved:Roster, from:RosterSources, at:ActionLocation, strict:CensusStrictness):Promise<CensusResult> {
  return sampleCensus(site,saved,from,at,strict,observeProcesses);
}
async function sampleCensus(site:Site,saved:Roster,from:RosterSources,at:ActionLocation,strict:CensusStrictness,observe:typeof observeProcesses):Promise<CensusResult> {
  checkStrictness(strict);
  const sessions = saved.sessions.map(parseSession);
  try {
    const prior = pins(site,saved,from.writers,strict), snapshot = await observe(site,sessions);
    if (snapshot.boot !== prior.boot || !Number.isSafeInteger(snapshot.unknown) || snapshot.unknown < 0 || !Array.isArray(snapshot.absent) || !Array.isArray(snapshot.busy) || !Array.isArray(snapshot.details) || !Array.isArray(snapshot.auxiliaries) || !Array.isArray(snapshot.holders)) invalid();
    const wanted = new Map(sessions.map(session => [session.home.sessionId,session]));
    if (wanted.size !== sessions.length || snapshot.rosterProblems?.some(problem => problem.session && wanted.has(problem.session))) invalid();
    const found = new Map<string,typeof snapshot.rows[number]>();
    let unknown = snapshot.unknown;
    const unknownSessions:string[] = [], extraWriters:{kind:string;session?:string;pid:number;birth:string}[] = [];
    if (!unknown && !snapshot.rows.length && snapshot.auxiliaries.some(item => item.kind === "broker")) unknown++;
    for (const row of snapshot.rows) {
      const id = row.presence.sessionId;
      if (!id || !wanted.has(id) || found.has(id)) {
        if (strict === 'compatible' && id && wanted.has(id)) invalid();
        unknown++;
        if (id) unknownSessions.push(id);
        extraWriters.push({kind:'presence',...(id ? {session:id} : {}),pid:row.presence.pid,birth:row.presence.startIdentity});
        continue;
      }
      found.set(id,row);
    }
    const live = sessions.filter(session => found.has(session.home.sessionId));
    const homes:Home[] = [];
    const candidates:{session:string;leaf:string;bytes:number;sha256:string}[] = [];
    for (const session of sessions) {
      if (found.has(session.home.sessionId)) { homes.push(session.home); continue; }
      const owner = session.home.owner;
      const absent = owner && snapshot.absent.some(proof => proof.pid === owner.pid && proof.birth === owner.birth);
      if (!absent) { homes.push(session.home); unknown++; continue; }
      const pin = prior.bySession.get(session.home.sessionId);
      if (!pin) invalid();
      const drained = transcript(session.file,pin);
      selectedSelection(drained.selection,session);
      candidates.push({session:session.home.sessionId,leaf:drained.leaf,bytes:drained.bytes,sha256:drained.sha256});
      homes.push({...session.home,owner:null});
    }
    for (const activity of snapshot.busy) if (strict === 'migration' && !wanted.has(activity.session) || !["child","write"].includes(activity.kind) || !Number.isSafeInteger(activity.ageMs) || activity.ageMs < 0) invalid();
    for (const detail of snapshot.details) if (!validDetail(detail,snapshot,session => strict === 'compatible' || wanted.has(session))) invalid();
    const filtered = {...snapshot,rows:live.map(session => found.get(session.home.sessionId)!),busy:snapshot.busy.filter(activity => found.has(activity.session)),details:snapshot.details.filter(detail => found.has(detail.session)),unknown:0};
    const current = await collect(site,saved.external,from.external,at,strict,{roster:{...saved,sessions:live},pins:prior},filtered);
    const turns = sessions.map(session => {
      const currentTurn = current.turns.find(turn => turn.session === session.home.sessionId);
      if (currentTurn) return currentTurn;
      const reading = turnReading(session,undefined,Date.now());
      return homes.find(home => home.sessionId === session.home.sessionId)?.owner === null ? {...reading,state:"stopped" as const} : reading;
    });
    unknown += turns.filter(turn => turn.state === "unknown" && found.has(turn.session)).length;
    const busy = [...current.busy,...snapshot.busy.filter(activity => !found.has(activity.session) && wanted.has(activity.session))];
    const tiedBrokers = prior.brokers.filter(broker => homes.some(home => home.sessionId === broker.session && home.owner === null) && snapshot.auxiliaries.some(item => item.kind === 'broker' && item.pid === broker.pid && item.birth === broker.birth));
    const valid = tiedBrokers.length === 0;
    const final = (strict === 'migration' ? !!unknown || !!busy.length : !valid || homes.some(home => home.owner !== null)) ? [] : candidates;
    const writers = writeArtifact(site,at,"census",{version:1,strictness:strict,unknown,unknownSessions,unknownWriters:[...(snapshot.unknownWriters ?? []),...extraWriters],homes,turns,busy,details:snapshot.details,auxiliaries:snapshot.auxiliaries,holders:snapshot.holders,tiedBrokers,final,writers:current.writers});
    return {homes,writers,unknown,turns,busy,strictness:strict,valid};
  } catch {
    return {homes:sessions.map(session => session.home),writers:writeArtifact(site,at,"unknown",{version:1,strictness:strict,unknown:true}),unknown:1,strictness:strict,valid:false,
      turns:sessions.map(session => turnReading(session,undefined,Date.now())),busy:[]};
  }
}
