import { isSessionId } from "./session-id";
import { userDataDirectory, userDataFile } from "./user-data-integrity";
import {loadTerminalLaunch,terminalReplay,spentReceipt,verifySpentReceipt,validReplay,type ReplayRequest,type SpentReceipt} from './deploy-terminal-record';
import {terminalSource} from './deploy-terminal-source';
import { trustedDirectory } from "./trusted-directory";
import { isThinkingLevel } from "@spider/db-core/thinking";
import {parseActionSpec} from "./deploy-ledger-grant";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { PiSpawnRequest } from '@spider/herdr/sessions/launcher';
import type { HcClient, TerminalAddress } from '@spider/herdr';
import { createHcClient } from '@spider/herdr/client/hc';
import { localHerdrConnection } from './relocate/local';
import { exactLaunchArgv } from '@spider/herdr/sessions/launch-limits';
import { launchHandoffPath } from '@spider/herdr/sessions/launch-handoff';
import { artifactPath, canonicalJson, encodeRequest, parseRequest, parseSession, strictFleetJson, type Artifact, type Check, type Roster, type Request, type Session, type Site } from './deploy-wire';
import { restartScope, type AbortAuthorizer } from './deploy-continue';
import { requireRecoveryCensus } from './deploy-recovery-roster';
import { privateBytes, publishEvidence } from './fleet-observe';
import { findBoundLaunch, grantLaunch, publishLaunchFile, publishDeployHandoff, readAdmission, withDeploySpawn } from './deploy-admission';
import { createExactLaunchAdapter } from './launcher';
import { requireMigrationQuiet, type CensusResult } from './deploy-roster';
import { requireMigrationRestarters, type RestarterCheck } from './deploy-inhibit';
import type { ProcessSnapshot } from './deploy-processes';
import { presenceBuild, type Home } from './fleet-record';
import { processStartTime } from '../../subagents/src/process-identity';
import { readSelection } from './deploy-roster';
import { inspectSessionSync } from './session-file';

/** A lost reply is ambiguous; this function never retries a terminal start. */
export async function deployCoreRun(pin: { socket:string; coreId:string }, request:ReplayRequest): Promise<{terminal:string}> {
  const {socket,coreId} = pin, terminal = request.terminal, file = request.env.SPIDER_DEPLOY_LAUNCH_FILE;
  if (!isAbsolute(socket) || resolve(socket) !== socket || realpathSync(socket) !== socket || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(coreId) ||
      request.replay && (typeof request.keep!=='boolean' || !request.epoch) || !terminal || !terminal.background || !terminal.noNotify || !terminal.outliveParent || terminal.parent !== null ||
      !file || !isAbsolute(file) || resolve(file) !== file || !isAbsolute(request.cwd) || resolve(request.cwd) !== request.cwd ||
      !request.argv.length || request.argv.some(arg => typeof arg !== 'string' || /[\u0000-\u001f\u007f]/.test(arg))) throw Error('launch-unverified');
  const parent = lstatSync(dirname(socket)), before = lstatSync(socket);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o7777) !== 0o700 ||
      !before.isSocket() || before.uid !== process.getuid?.()) throw Error('launch-unverified');
  const sameSocket = () => {
    const dir = lstatSync(dirname(socket)), current = lstatSync(socket);
    return dir.isDirectory() && dir.uid === parent.uid && dir.dev === parent.dev && dir.ino === parent.ino && (dir.mode & 0o7777) === 0o700 &&
      current.isSocket() && current.uid === before.uid && current.dev === before.dev && current.ino === before.ino && realpathSync(socket) === socket;
  };
  const checkFile = () => {
    const info = lstatSync(file);
    return info.isFile() && !info.isSymbolicLink() && info.uid === process.getuid?.() && info.nlink === 1 && (info.mode & 0o7777) === 0o600 && realpathSync(file) === file;
  };
  if (!checkFile()) throw Error('launch-unverified');
  return new Promise((done, reject) => {
    const connection = createConnection({path:socket});
    let completed = false, stage = 0, pending:Buffer = Buffer.alloc(0);
    const finish = (error?:Error, address?:string) => {
      if (completed) return;
      completed = true; clearTimeout(deadline); connection.destroy();
      if (error || !address) reject(error ?? Error('launch-pending')); else done({terminal:address});
    };
    const deadline = setTimeout(() => finish(Error('launch-pending')), 15000);
    connection.on('error', () => finish(Error('launch-pending')));
    connection.on('end', () => finish(Error('launch-pending')));
    connection.on('connect', () => {
      try {
        if (!sameSocket()) return finish(Error('launch-pending'));
        connection.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'hello',params:{generation:1,framed:false,features:[]}}) + '\n');
      } catch { finish(Error('launch-pending')); }
    });
    connection.on('data', (chunk:Buffer) => {
      try {
        pending = Buffer.concat([pending,chunk]);
        if (pending.length > 1024*1024) return finish(Error('launch-pending'));
        while (!completed) {
          const end = pending.indexOf(10); if (end < 0) return;
          const bytes = pending.subarray(0,end); pending = pending.subarray(end+1);
          const reply = strictFleetJson(bytes) as {jsonrpc?:unknown;id?:unknown;result?:unknown;error?:unknown};
          if (!reply || reply.jsonrpc !== '2.0' || reply.id !== stage+1 || Object.hasOwn(reply,'error') || !Object.hasOwn(reply,'result')) return finish(Error('launch-pending'));
          if (stage === 0) {
            const hello = reply.result as {generation?:unknown;framed?:unknown;core?:{id?:unknown};methods?:unknown};
            if (request.replay && hello?.core?.id!==coreId) return finish(Error('herdr-core-restarted'));
            if (!hello || hello.generation !== 1 || hello.framed !== false || hello.core?.id !== coreId || !Array.isArray(hello.methods) ||
                !hello.methods.includes('terminal.run') || !sameSocket() || !checkFile()) return finish(Error('launch-pending'));
            if(request.replay){
              if(!hello.methods.includes('server.status'))return finish(Error('core-epoch-unavailable'));
              stage=1;
              connection.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'server.status',params:{}})+'\n');
              continue;
            }
          }
          if(stage===(request.replay?1:0)){
            // Check the process serving this very connection, after hello and
            // immediately before dispatch. A socket path or core ID can survive a restart.
            if(request.replay){
              const status=reply.result as {core?:{id?:unknown};pid?:number},epoch=request.epoch;
              if(!epoch || status?.core?.id!==coreId || status.pid!==epoch.pid || processStartTime(epoch.pid)!==epoch.birth ||
                  !sameSocket() || !checkFile())return finish(Error('herdr-core-restarted'));
            }
            stage++;
            connection.write(JSON.stringify({jsonrpc:'2.0',id:stage+1,method:'terminal.run',params:{argv:request.argv,cwd:request.cwd,
              env:request.replay?request.env:{SPIDER_DEPLOY_LAUNCH_FILE:file},labels:terminal.labels,no_parent:true,no_notify:true,outlive_parent:true,keep:request.replay?request.keep:false}}) + '\n');
          } else {
            const address = (reply.result as {address?:unknown})?.address;
            if (!sameSocket() || typeof address !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(address)) return finish(Error('launch-pending'));
            return finish(undefined,address);
          }
        }
      } catch { finish(Error('launch-pending')); }
    });
  });
}

export type RestartSelection = Pick<Session, 'provider' | 'model' | 'thinking'>;
export type RestartReference = { artifact:Artifact; from:{run:string;action:string;slot:string} };
export type RestartInputs = {
  version:1; generation:number; sessions:Session[]; selection:RestartSelection; census:RestartReference;
  pi:{path:string;sha256:string}; core:{socket:string;coreId:string}; expectedBuild:string;
  settingsSha256:string; selectionSha256:string; strict:'compatible'|'migration';
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const label = /^[A-Za-z0-9._/:-]{1,128}$/;
const absolute = (value:unknown):value is string => typeof value === 'string' && isAbsolute(value) && resolve(value) === value && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
function shape(value:unknown,keys:readonly string[]):value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
}
function validSelection(value:unknown):value is RestartSelection {
  return shape(value,['provider','model','thinking']) && typeof value.provider === 'string' && label.test(value.provider) &&
    typeof value.model === 'string' && label.test(value.model) && typeof value.thinking === 'string' &&
    isThinkingLevel(value.thinking);
}
function validReference(value:unknown):value is RestartReference {
  if (!shape(value,['artifact','from']) || !shape(value.artifact,['name','sha256','bytes']) || !shape(value.from,['run','action','slot'])) return false;
  const a = value.artifact, f = value.from;
  return typeof a.name === 'string' && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(a.name) && typeof a.sha256 === 'string' && digest.test(a.sha256) &&
    Number.isSafeInteger(a.bytes) && (a.bytes as number) >= 0 && (a.bytes as number) <= 1048576 &&
    typeof f.run === 'string' && uuid.test(f.run) && typeof f.action === 'string' && digest.test(f.action) &&
    typeof f.slot === 'string' && (f.slot === 'act' || /^observe-[a-f0-9]{32}$/.test(f.slot));
}
export function parseRestartInputs(value:unknown):RestartInputs {
  if (!shape(value,['version','generation','sessions','selection','census','pi','core','expectedBuild','settingsSha256','selectionSha256','strict']) ||
      value.version !== 1 || !Number.isSafeInteger(value.generation) || (value.generation as number) < 0 || !Array.isArray(value.sessions) ||
      value.sessions.length < 1 || value.sessions.length > 4096 || !validSelection(value.selection) || !validReference(value.census) ||
      !shape(value.pi,['path','sha256']) || !absolute(value.pi.path) || typeof value.pi.sha256 !== 'string' || !digest.test(value.pi.sha256) ||
      !shape(value.core,['socket','coreId']) || !absolute(value.core.socket) || typeof value.core.coreId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value.core.coreId) ||
      typeof value.expectedBuild !== 'string' || !value.expectedBuild || value.expectedBuild.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(value.expectedBuild) ||
      typeof value.settingsSha256 !== 'string' || !digest.test(value.settingsSha256) || typeof value.selectionSha256 !== 'string' || !digest.test(value.selectionSha256) ||
      (value.strict !== 'compatible' && value.strict !== 'migration')) throw Error('restart-input-invalid');
  const sessions = value.sessions.map(parseSession), ids = new Set(sessions.map(session => session.home.sessionId));
  if (ids.size !== sessions.length || !sessions.some(session => session.provider === (value.selection as RestartSelection).provider && session.model === (value.selection as RestartSelection).model && session.thinking === (value.selection as RestartSelection).thinking)) throw Error('restart-input-invalid');
  return structuredClone({...value,sessions}) as RestartInputs;
}

export type RestartPin = {session:string;leaf:string;bytes:number;sha256:string;launchSha256?:string};
export function verifyRestartPin(input:Session, pin:RestartPin, selection:RestartSelection):void {
  const session = parseSession(input);
  if (!validSelection(selection) || pin.session !== session.home.sessionId || typeof pin.leaf !== 'string' || !pin.leaf ||
      !Number.isSafeInteger(pin.bytes) || pin.bytes <= 0 || !digest.test(pin.sha256) ||
      session.provider !== selection.provider || session.model !== selection.model || session.thinking !== selection.thinking ||
      realpathSync(session.cwd) !== session.cwd || realpathSync(session.file) !== session.file) throw Error('restart-drift');
  const st = lstatSync(session.file);
  if (!userDataFile(st) || st.uid !== session.uid || !userDataDirectory(lstatSync(dirname(session.file)))) throw Error('restart-drift');
  const first = inspectSessionSync(session.file, session.home.sessionId), actual = readSelection(session.file,selection);
  const last = inspectSessionSync(session.file, session.home.sessionId);
  if (first.leaf !== pin.leaf || first.size !== pin.bytes || first.sha256 !== pin.sha256 || first.cwd !== session.cwd ||
      last.leaf !== first.leaf || last.size !== first.size || last.sha256 !== first.sha256 || last.cwd !== first.cwd ||
      actual.provider !== selection.provider || actual.model !== selection.model || actual.thinking !== selection.thinking) throw Error('restart-drift');
}

export function readRestartCensus(site:Site, ref:RestartReference, saved:readonly Session[], strict:'compatible'|'migration',target?:string):RestartPin[] {
  if (!validReference(ref) || !/^census-[0-9a-f]{16}\.json$/.test(ref.artifact.name)) throw Error('restart-census-invalid');
  const bytes = privateBytes(artifactPath(site,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name),1048576);
  if (bytes.length !== ref.artifact.bytes || createHash('sha256').update(bytes).digest('hex') !== ref.artifact.sha256) throw Error('restart-census-invalid');
  const census = strictFleetJson(bytes);
  if (!shape(census,['version','strictness','unknown','unknownSessions','unknownWriters','homes','turns','busy','details','auxiliaries','holders','tiedBrokers','final','writers']) ||
      census.version !== 1 || census.strictness !== strict || !Number.isSafeInteger(census.unknown) || (census.unknown as number) < 0 ||
      !Array.isArray(census.homes) || !Array.isArray(census.turns) || !Array.isArray(census.busy) || !Array.isArray(census.tiedBrokers) || census.tiedBrokers.length ||
      !Array.isArray(census.final) || strict === 'migration' && (census.unknown !== 0 || census.busy.length !== 0)) throw Error('restart-census-invalid');
  const all=saved.map(parseSession), scoped=target && census.homes.length===1 ? all.filter(s=>s.home.sessionId===target) : all;
  if ((target && !all.some(s=>s.home.sessionId===target)) || census.homes.length!==scoped.length ||
      census.final.length!==scoped.length || census.turns.length!==scoped.length) throw Error('restart-census-invalid');
  const sessions = scoped, pins:RestartPin[] = [];
  if (new Set(sessions.map(s => s.home.sessionId)).size !== sessions.length) throw Error('restart-census-invalid');
  for (const session of sessions) {
    if (session.home.machine !== site.machine) throw Error('restart-census-invalid');
    const homes = census.homes.filter((item:unknown) => !!item && typeof item === 'object' && (item as {sessionId?:unknown}).sessionId === session.home.sessionId);
    const turns = census.turns.filter((item:unknown) => !!item && typeof item === 'object' && (item as {session?:unknown}).session === session.home.sessionId);
    const matches = census.final.filter((item:unknown) => !!item && typeof item === 'object' && (item as {session?:unknown}).session === session.home.sessionId);
    if (homes.length !== 1 || !isDeepStrictEqual(homes[0],{...session.home,owner:null}) || turns.length !== 1 || matches.length !== 1) throw Error('restart-census-invalid');
    const turn = turns[0] as Record<string,unknown>, pin = matches[0];
    if (turn.state !== 'stopped' || turn.boot !== session.boot || !isDeepStrictEqual(turn.owner,session.home.owner) ||
        !shape(pin,strict==='migration'?['session','leaf','bytes','sha256','launchSha256']:['session','leaf','bytes','sha256']) ||
        strict==='migration' && (typeof pin.launchSha256!=='string' || !digest.test(pin.launchSha256)) || pin.session !== session.home.sessionId || typeof pin.leaf !== 'string' || !pin.leaf ||
        !Number.isSafeInteger(pin.bytes) || (pin.bytes as number) <= 0 || typeof pin.sha256 !== 'string' || !digest.test(pin.sha256)) throw Error('restart-census-invalid');
    pins.push(pin as RestartPin);
  }
  return pins;
}

export type RestartedOwner = {pid:number;birth:string;boot:string;terminal:string};
export function verifyRestartedOwner(input:Session, raw:unknown, grant:unknown, expectedBuild:string, run:string, action:string, generation:number):RestartedOwner {
  const session = parseSession(input), snapshot = raw as import('./deploy-processes').ProcessSnapshot;
  const bound = grant as import('./deploy-admission').BoundLaunch | null;
  if (!snapshot || snapshot.boot !== session.boot || snapshot.uid !== session.uid || !Array.isArray(snapshot.rows) ||
      snapshot.rosterProblems?.some(problem => problem.session === session.home.sessionId) || !bound ||
      bound.permit?.run !== run || bound.permit.action !== action || bound.permit.generation !== generation ||
      bound.permit.session !== session.home.sessionId || bound.session !== session.home.sessionId ||
      !Number.isSafeInteger(bound.pid) || bound.pid <= 0 || !bound.birth || bound.birth === session.home.owner?.birth) throw Error('restart-unverified');
  const rows = snapshot.rows.filter(row => row.presence?.sessionId === session.home.sessionId);
  if (rows.length !== 1) throw Error('restart-unverified');
  const {presence, lock, process, terminal, home} = rows[0], selection = {provider:session.provider,model:session.model,thinking:session.thinking};
  const build = presence.build;
  if (!build || build.dirty || !/^[a-f0-9]{7,40}$/.test(build.sha) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(build.builtAt) ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(build.version) || `${build.sha}@${build.builtAt} v${build.version}` !== expectedBuild ||
      presence.kind !== 'top-level' || presence.mode !== 'tui' || presence.extensionArguments.length !== 0 || presence.sessionFile !== session.file ||
      presence.pid !== bound.pid || presence.startIdentity !== bound.birth || !isDeepStrictEqual(presence.selection,selection) ||
      !lock || lock.bootId !== session.boot || lock.pendingOperationId !== null || lock.identity.pid !== bound.pid || lock.identity.startIdentity !== bound.birth ||
      process.kind !== 'live' || !process.pi || process.uid !== session.uid || process.pid !== bound.pid || process.birth !== bound.birth ||
      !terminal || terminal.core !== session.core || terminal.address !== presence.hcAddress || terminal.cwd !== session.cwd ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(terminal.id) ||
      !(terminal.pid === bound.pid && terminal.birth === bound.birth || terminal.members.some((member:{pid:number;birth:string}) => member.pid === bound.pid && member.birth === bound.birth)) ||
      !home || home.sessionId !== session.home.sessionId || home.machine !== session.home.machine || home.epoch !== session.home.epoch ||
      home.owner?.pid !== bound.pid || home.owner.birth !== bound.birth || home.build !== expectedBuild) throw Error('restart-unverified');
  return {pid:bound.pid,birth:bound.birth,boot:session.boot,terminal:terminal.id};
}

export type RestartTerminal = {core:string;terminal:string;live:boolean;cwd:string;session:string;operation:string;pid:number;argv:readonly string[]};
export type RestartPorts = {
  authorizeAbort?:AbortAuthorizer;
  readInputs<T>(site:Site,q:Request,parse:(value:unknown)=>T):T;
  expectedWorker(site:Site,q:Request):string;
  verifyCore(site:Site,q:Request,core:RestartInputs['core']):Promise<boolean>;
  verifyHome(site:Site,session:Session):Promise<boolean>;
  modelAvailable(site:Site,selection:RestartSelection,pi:RestartInputs['pi']):Promise<boolean>;
  snapshot(site:Site,sessions:readonly Session[]):Promise<ProcessSnapshot>;
  exact(site:Site,inputs:RestartInputs,q:Request):Promise<Parameters<typeof createExactLaunchAdapter>[0] & {dispose?():Promise<void>}>;
  replayInfo?(site:Site,core:RestartInputs['core'],terminal:string):Promise<unknown>;
  terminalInfo(site:Site,core:RestartInputs['core'],terminal:string):Promise<RestartTerminal>;
  setLabels?(site:Site,core:RestartInputs['core'],terminal:string,labels:Readonly<Record<string,string|null>>,session:string,action:string):Promise<void>;
  /** Return absent only after independently proving no labelled terminal or successor process. */
  observeUnbound(site:Site,q:Request,session:Session,core:RestartInputs['core']):Promise<'absent'|'present'|'unknown'>;
  terminalRun?(core:RestartInputs['core'],request:PiSpawnRequest):Promise<{terminal:string}>;
  migration?(site:Site,q:Request,preparing?:boolean):Promise<{census:CensusResult;legacyTree?:import('./deploy-site-physical').VerifiedLegacyTree;restarters:RestarterCheck}>;
  clock:{now():number;wait(ms:number):Promise<void>};
};
export type AbortAuthorizationPorts = {
  authorizeAbort(site:Site,q:Request,session:Session,inputs:RestartInputs):Promise<Check>;
};
export type RestartResult = {owner:RestartedOwner;homes:Home[];terminalMap:Record<string,string>;artifacts:Artifact[]};
export function restartSelectionSha256(session:string,selection:RestartSelection):string {
  if (!isSessionId(session) || !validSelection(selection)) throw Error('restart-input-invalid');
  return createHash('sha256').update(canonicalJson({session,...selection})).digest('hex');
}
function verifyPi(input:RestartInputs['pi']):void {
  if (!trustedDirectory(dirname(input.path)) || realpathSync(input.path) !== input.path) throw Error('restart-pi-invalid');
  const fd = openSync(input.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o111n) === 0n || (before.mode & 0o022n) !== 0n ||
        before.uid !== 0n && before.uid !== BigInt(process.getuid?.() ?? -1) || before.size <= 0n || before.size > 268435456n) throw Error('restart-pi-invalid');
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(65536); let used = 0;
    for (;;) { const n = readSync(fd,buffer,0,buffer.length,used); if (!n) break; used += n; if (used > 268435456) throw Error('restart-pi-invalid'); hash.update(buffer.subarray(0,n)); }
    const after = fstatSync(fd,{bigint:true}), named = lstatSync(input.path,{bigint:true});
    if (BigInt(used) !== before.size || hash.digest('hex') !== input.sha256 || after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || named.dev !== before.dev || named.ino !== before.ino ||
        named.mode !== before.mode || named.uid !== before.uid || named.nlink !== 1n) throw Error('restart-pi-invalid');
  } finally { closeSync(fd); }
}
function verifySpec(site:Site,q:Request,inputs:RestartInputs,ports:RestartPorts) {
  if (q.target !== site.machine || q.parent !== q.run || site.runDir !== join(site.root,'roam','deploy','runs') || q.step !== 'restart' || q.verb !== 'restart' || !q.session ||
      inputs.census.from.run !== q.run || q.input.name !== 'spec.json' || q.input.sha256 !== q.specSha256) throw Error('restart-input-invalid');
  const bytes = privateBytes(artifactPath(site,q.run,q.action,'in','spec.json'),1048576);
  if (bytes.length !== q.input.bytes || createHash('sha256').update(bytes).digest('hex') !== q.specSha256) throw Error('restart-input-invalid');
  const spec = parseActionSpec(bytes,q);
  if (spec.run !== q.run || !Array.isArray(spec.machines) || !spec.machines.includes(site.machine) ||
      (spec.hub === site.machine) !== (site.role === 'hub') || !Array.isArray(spec.homes) || !spec.settings ||
      spec.settings[site.machine] !== inputs.settingsSha256 || !Array.isArray(spec.build) || spec.build.length !== 2 ||
      typeof spec.build[0] !== 'string' || typeof spec.build[1] !== 'string') throw Error('restart-input-invalid');
  const homes = spec.homes.filter((home:unknown) => !!home && typeof home === 'object' && (home as {machine?:unknown}).machine === site.machine);
  if (inputs.sessions.some(session => !homes.some(home => isDeepStrictEqual(home,session.home)))) throw Error('restart-input-invalid');
  const target = inputs.sessions.find(session => session.home.sessionId === q.session);
  if (!target || target.core !== inputs.core.coreId || target.provider !== inputs.selection.provider || target.model !== inputs.selection.model || target.thinking !== inputs.selection.thinking ||
      restartSelectionSha256(q.session,inputs.selection) !== inputs.selectionSha256) throw Error('restart-input-invalid');
  return restartScope(site,q,inputs,target,homes,presenceBuild([spec.build[0],spec.build[1]]),ports.authorizeAbort);
}
async function rosterView(site:Site,q:Request,inputs:RestartInputs,ports:RestartPorts, phase:'initial'|'prepared'|'starting' = 'initial'):Promise<{homes:Home[];owner:RestartedOwner|null}> {
  const snapshot = await ports.snapshot(site,inputs.sessions);
  const homes:Home[] = []; let owner:RestartedOwner|null = null;
  if (!snapshot || snapshot.boot !== inputs.sessions[0].boot || snapshot.uid !== inputs.sessions[0].uid || !Array.isArray(snapshot.rows) || !Array.isArray(snapshot.absent)) throw Error('restart-unverified');
  for (const session of inputs.sessions) {
    if (session.boot !== snapshot.boot || session.uid !== snapshot.uid) throw Error('restart-unverified');
    const rows = snapshot.rows.filter(row => row.presence?.sessionId === session.home.sessionId);
    if (rows.length > 1) throw Error('restart-unverified');
    const bound = findBoundLaunch(site.root,q.run,inputs.generation,session.home.sessionId);
    const target = session.home.sessionId === q.session;
    const ownStartingPresence = (item:{kind:string;pid?:number;birth?:string}) => !rows.length && target && phase === 'starting' && bound?.permit.action === q.action &&
      item.kind === 'presence' && item.pid === bound.pid && item.birth === bound.birth;
    if (snapshot.rosterProblems?.some(problem => problem.session === session.home.sessionId && !ownStartingPresence(problem))) throw Error('restart-unverified');
    if (!rows.length) {
      const pending = target && phase !== 'initial' && snapshot.unknownWriters?.some(item => item.kind === 'pending' && item.session === q.session && item.id === q.action);
      if (snapshot.unknownWriters?.some(item => item.session === session.home.sessionId && !ownStartingPresence(item) && !(target && phase !== 'initial' &&
          (item.kind === 'pending' && item.id === q.action || item.kind === 'lock' &&
           (pending && item.pid === process.pid && item.birth === processStartTime(process.pid) || phase === 'starting' && bound && item.pid === bound.pid && item.birth === bound.birth))))) throw Error('restart-unverified');
      const oldOwner = session.home.owner;
      if (snapshot.busy?.some(item => item.session === session.home.sessionId) ||
          bound && !(target && phase === 'starting' && bound.permit.action === q.action) ||
          !oldOwner || !snapshot.absent.some(absent => absent.pid === oldOwner.pid && absent.birth === oldOwner.birth)) throw Error('restart-unverified');
      homes.push({...session.home,owner:null}); continue;
    }
    if (!bound || session.home.sessionId === q.session && bound.permit.action !== q.action) throw Error('restart-unverified');
    const current = verifyRestartedOwner(session,snapshot,bound,inputs.expectedBuild,q.run,bound.permit.action,inputs.generation);
    homes.push({...session.home,owner:{pid:current.pid,birth:current.birth},build:inputs.expectedBuild});
    if (session.home.sessionId === q.session) owner = current;
  }
  return {homes,owner};
}
export function verifyRestartArgv(site:Site,session:Session,q:Pick<Request,'action'>,argv:readonly string[],pi:string):void {
  if (!Array.isArray(argv) || argv.length !== 17 || argv.some(arg => typeof arg !== 'string' || arg.length > 8192 || /[\u0000-\u001f\u007f]/.test(arg) || arg.includes('SPIDER_DEPLOY_LAUNCH')) ||
      !absolute(argv[0]) || !absolute(pi)) throw Error('restart-unverified');
  const raw = argv[4], limit = raw === 'unlimited' ? Infinity : Number(raw);
  if (!(limit === Infinity || Number.isSafeInteger(limit) && limit >= 0 && String(limit) === raw)) throw Error('restart-unverified');
  const expected = exactLaunchArgv(argv[0],pi,session.file,{soft:limit,hard:limit},
    {globalRoot:site.root,agentDirectory:site.agentDir,handoffFile:launchHandoffPath(join(site.root,'herdr'),q.action)},
    {provider:session.provider,model:session.model,thinking:session.thinking});
  if (!isDeepStrictEqual(argv,expected)) throw Error('restart-unverified');
}
function verifyTerminal(info:RestartTerminal,site:Site,session:Session,owner:RestartedOwner,q:Request,pi:string):void {
  if (!info || info.core !== session.core || info.terminal !== owner.terminal || !info.live || info.pid !== owner.pid || info.cwd !== session.cwd ||
      info.session !== session.home.sessionId || info.operation !== q.action) throw Error('restart-unverified');
  verifyRestartArgv(site,session,q,info.argv,pi);
}
async function launchReadback(ports:RestartPorts,site:Site,q:Request,inputs:RestartInputs,session:Session,owner:RestartedOwner,pin:RestartPin):
    Promise<{argv:readonly string[];evidence:{argv:readonly string[]}|{replay:SpentReceipt}}> {
  if(pin.launchSha256){
    const launch=loadTerminalLaunch(site,q.run,pin.launchSha256,session.home.sessionId,inputs.pi.path);
    const raw=await (ports.replayInfo?ports.replayInfo(site,inputs.core,owner.terminal):terminalSource(site,inputs.core).get(owner.terminal));
    const replay=spentReceipt(site,q.run,q.action,launch,raw);
    const intent=privateBytes(artifactPath(site,q.run,q.action,'act','replay-intent.json'),16384);
    if(replay.address!==owner.terminal || (raw as {pid:number}).pid!==owner.pid ||
      !intent.equals(Buffer.from(canonicalJson({launchSha256:pin.launchSha256,added:replay.added}))))throw Error('restart-unverified');
    return {argv:launch.record.argv,evidence:{replay}};
  }
  const terminal=await ports.terminalInfo(site,inputs.core,owner.terminal);
  verifyTerminal(terminal,site,session,owner,q,inputs.pi.path);
  return {argv:terminal.argv,evidence:{argv:terminal.argv}};
}
export async function setVerifiedPlacementLabels(client:Pick<HcClient,'identity'|'get'|'setLabels'>,core:RestartInputs['core'],terminal:string,session:string,action:string,labels:Readonly<Record<string,string|null>>):Promise<void> {
  const verifyCore = async () => {
    const identity = await client.identity();
    if (identity.coreId !== core.coreId || identity.socket !== core.socket) throw Error('restart-unverified');
  };
  const address = terminal as TerminalAddress;
  const verifyTerminal = async () => {
    const current = await client.get(address);
    if (current.address !== address || current.state !== 'live' || current.labels['spider.session'] !== session || current.labels['spider.roam.operation'] !== action) throw Error('restart-unverified');
    return current;
  };
  await verifyCore();
  const before = await verifyTerminal();
  if (Object.entries(labels).some(([key,value]) => before.labels[key] !== undefined && before.labels[key] !== value)) throw Error('placement-mismatch');
  await client.setLabels(address,labels);
  await verifyCore();
  const after = await verifyTerminal();
  if (Object.entries(labels).some(([key,value]) => (after.labels[key] ?? null) !== value)) throw Error('placement-mismatch');
}
async function setPlacementLabels(site:Site,core:RestartInputs['core'],terminal:string,labels:Readonly<Record<string,string|null>>,session:string,action:string):Promise<void> {
  const {binary,env} = localHerdrConnection(site.root);
  const client = createHcClient({binary,env:{...env,HC_SOCKET:core.socket,PI_CODING_AGENT_DIR:site.agentDir}});
  try { await setVerifiedPlacementLabels(client,core,terminal,session,action,labels); }
  finally { await client.dispose(); }
}
function publishRestartArtifact(site:Site,q:Request,name:string,value:unknown):Artifact {
  const bytes = Buffer.from(canonicalJson(value)), path = artifactPath(site,q.run,q.action,'act',name);
  if (lstatSync(path,{throwIfNoEntry:false})) {
    if (!privateBytes(path,1048576).equals(bytes)) throw Error('restart-evidence-conflict');
  } else publishEvidence(path,bytes);
  if (!privateBytes(path,1048576).equals(bytes)) throw Error('restart-evidence-conflict');
  return {name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
}
/** Restore exactly one saved session for the authenticated restart action. */
export async function restoreRoster(site:Site, roster:Pick<Roster,'sessions'>, context:{q:Request;ports:RestartPorts}):Promise<RestartResult> {
  const {ports} = context, q = parseRequest(encodeRequest(context.q)), inputs = ports.readInputs(site,q,parseRestartInputs);
  if (q.role !== 'act' || !isDeepStrictEqual(roster.sessions,inputs.sessions) || ports.expectedWorker(site,q) !== q.workerSha256) throw Error('restart-input-invalid');
  const scope = verifySpec(site,q,inputs,ports);
  const session = inputs.sessions.find(item => item.home.sessionId === q.session)!;
  if (!session.placement) throw Error('placement-unverified');
  const pins = readRestartCensus(site,inputs.census,inputs.sessions,inputs.strict,scope.recovery?q.session:undefined), pin = pins.find(item => item.session === q.session);
  if (!pin) throw Error('restart-census-invalid');
  const admission = await readAdmission(site.root);
  if (admission.state !== 'valid' || admission.mode !== 'roster' || admission.run !== q.run || admission.generation !== inputs.generation) throw Error('admission-refused');
  const checkEnvironment = async () => {
    const agent = lstatSync(site.agentDir), cwd = lstatSync(session.cwd);
    if (session.uid !== process.getuid?.() || !agent.isDirectory() || agent.isSymbolicLink() || agent.uid !== session.uid || (agent.mode & 0o022) !== 0 || realpathSync(site.agentDir) !== site.agentDir ||
        !cwd.isDirectory() || cwd.isSymbolicLink() || cwd.uid !== session.uid || realpathSync(session.cwd) !== session.cwd ||
        !await ports.verifyCore(site,q,inputs.core) || !await ports.verifyHome(site,session) || !await ports.modelAvailable(site,inputs.selection,inputs.pi)) throw Error('restart-unverified');
    verifyPi(inputs.pi);
  };
  let view = await rosterView(site,q,inputs,ports), captured:readonly string[]|undefined, replyTerminal:string|undefined;
  const migration=async(current:typeof view,preparing=false)=>{
    if(inputs.strict!=='migration')return;
    if(!ports.migration)throw Error('migration-quiet-required');
    const proof=await ports.migration(site,q,preparing);
    // Each earlier published owner is already bound to this run. The
    // target must still be stopped unless this is a readback of its launch.
    if(scope.recovery || current.homes.some(home=>home.owner))requireRecoveryCensus(proof.census,[...current.homes,...scope.unchanged],q.session!,scope.unchanged.map(home=>home.sessionId),!!current.owner,scope.recovery?proof.legacyTree:undefined);
    else requireMigrationQuiet(proof.census);
    requireMigrationRestarters(proof.restarters);
  };
  if(scope.recovery)await scope.check();
  await migration(view);
  if (!view.owner) {
    await checkEnvironment(); verifyRestartPin(session,pin,inputs.selection);
    const exact = await ports.exact(site,inputs,q), base = exact.base;
    const secret = randomBytes(32);
    try {
      if (base.env.SPIDER_GLOBAL_ROOT !== site.root || base.env.PI_CODING_AGENT_DIR !== site.agentDir || base.machineId !== site.machine ||
          base.core.coreId !== inputs.core.coreId || base.core.socket !== inputs.core.socket || base.processIdentity.pid !== process.pid ||
          base.processIdentity.startIdentity !== processStartTime(process.pid)) throw Error('restart-unverified');
      let invokedAt:number|undefined, invocationSettled = false;
      await scope.check();
      await grantLaunch(site.root,{run:q.run,generation:inputs.generation,session:session.home.sessionId,action:q.action},createHash('sha256').update(secret).digest('hex'));
      const hc = {...exact.hc,run:async (request:PiSpawnRequest) => withDeploySpawn(site.root,session.home.sessionId,inputs.generation,async claim => {
        if (!claim || claim.permit.action !== q.action) throw Error('admission-refused');
        await checkEnvironment(); verifyRestartPin(session,pin,inputs.selection);
        const last = await rosterView(site,q,inputs,ports,'prepared');
        if (last.owner) throw Error('restart-unverified');
        await scope.check();await migration(last,true);
        verifyPi(inputs.pi);
        const original=pin.launchSha256?loadTerminalLaunch(site,q.run,pin.launchSha256,session.home.sessionId,inputs.pi.path):null;
        const path = publishLaunchFile(site.root,claim);
        let outgoing:ReplayRequest;
        if(original){
          const added={SPIDER_DEPLOY_LAUNCH_FILE:path,SPIDER_HERDR_HANDOFF_FILE:publishDeployHandoff(site.root,claim.permit)};
          outgoing=terminalReplay(request,original,added);
          publishEvidence(artifactPath(site,q.run,q.action,'act','replay-intent.json'),Buffer.from(canonicalJson({launchSha256:original.sha256,added})));
        }else outgoing={...request,env:{...request.env,SPIDER_DEPLOY_LAUNCH_FILE:path}};
        captured = [...outgoing.argv];
        invokedAt = (base.now ?? Date.now)();
        try {
          const result = await (ports.terminalRun ?? deployCoreRun)(inputs.core,outgoing);
          replyTerminal = result.terminal;
          return result;
        } finally { invocationSettled = true; }
      },secret)};
      // Never rediscover labels from an unrelated or later terminal during a deploy.
      const placement = session.placement;
      const labels:Record<string,string> = {};
      if (placement?.space !== null && placement?.space !== undefined) labels['herdr.space'] = placement.space;
      if (placement?.tab !== null && placement?.tab !== undefined) labels['herdr.tab'] = placement.tab;
      const adapter = createExactLaunchAdapter({...exact,hc,base:{...base,placementLabels:async()=>labels,placementFallback:()=>labels}});
      let launched:Awaited<ReturnType<typeof adapter.launch>>;
      try {
        launched = await adapter.launch({sessionId:session.home.sessionId,file:session.file,cwd:session.cwd,sha256:pin.sha256,
          epoch:session.home.epoch,moveId:null,pi:inputs.pi.path,selection:inputs.selection,operationId:q.action});
      } catch (error) {
        if (invokedAt !== undefined && !findBoundLaunch(site.root,q.run,inputs.generation,session.home.sessionId)) {
          const now = base.now ?? Date.now, remaining = Math.max(0,invokedAt + (base.launchMs ?? 60000) - now());
          if (remaining) await (base.wait ?? delay)(remaining);
          let observed:'absent'|'present'|'unknown' = 'unknown';
          try { observed = await ports.observeUnbound(site,q,session,inputs.core); } catch { /* An incomplete observation stays unknown. */ }
          const state = await readAdmission(site.root);
          const unchanged = state.state === 'valid' && state.mode === 'roster' && state.run === q.run && state.generation === inputs.generation;
          throw Error(observed === 'absent' && invocationSettled && unchanged && !findBoundLaunch(site.root,q.run,inputs.generation,session.home.sessionId) ? 'restart-unbound-absent' : 'restart-unbound-unknown');
        }
        throw error;
      }
      if ('kind' in launched) throw Error('restart-unverified');
      const deadline = ports.clock.now()+60000;
      for (let attempt=0;attempt<240;attempt++) {
        view = await rosterView(site,q,inputs,ports,'starting');
        if (view.owner) break;
        if (ports.clock.now() >= deadline) break;
        await ports.clock.wait(250);
      }
      if (!view.owner || view.owner.pid !== launched.pid || view.owner.birth !== launched.startIdentity) throw Error('restart-unverified');
    } finally { secret.fill(0); await exact.dispose?.(); }
  }
  if (!view.owner) throw Error('restart-unverified');
  const current = await readAdmission(site.root);
  if (current.state !== 'valid' || current.mode !== 'roster' || current.run !== q.run || current.generation !== inputs.generation) throw Error('admission-refused');
  await scope.check();
  const terminal=await launchReadback(ports,site,q,inputs,session,view.owner,pin);
  if (captured && !isDeepStrictEqual(captured,terminal.argv) || replyTerminal && replyTerminal !== view.owner.terminal) throw Error('restart-unverified');
  // A newly launched final successor has no later sibling's preflight.
  if (scope.recovery && captured) await migration(view);
  const index = inputs.sessions.findIndex(item => item.home.sessionId === q.session), terminalMap = {[session.terminal]:view.owner.terminal};
  if (session.placement) {
    const readPlacement = async () => {
      const fresh = await ports.snapshot(site,inputs.sessions);
      const owner = verifyRestartedOwner(session,fresh,findBoundLaunch(site.root,q.run,inputs.generation,session.home.sessionId),inputs.expectedBuild,q.run,q.action,inputs.generation);
      if (owner.terminal !== view.owner!.terminal) throw Error('restart-unverified');
      return fresh.rows.find(row => row.presence.sessionId === session.home.sessionId)?.terminal?.placement;
    };
    const before = await readPlacement();
    const artifact = artifactPath(site,q.run,q.action,'act',`launch-${index}.json`);
    if (!pin.launchSha256 && !lstatSync(artifact,{throwIfNoEntry:false}) && (session.placement.space !== null || session.placement.tab !== null)) {
      if (!before || (before.space !== null && before.space !== session.placement.space) || (before.tab !== null && before.tab !== session.placement.tab)) throw Error('placement-mismatch');
      await (ports.setLabels ?? setPlacementLabels)(site,inputs.core,view.owner.terminal,{'herdr.space':session.placement.space,'herdr.tab':session.placement.tab},session.home.sessionId,q.action);
    }
    if (!isDeepStrictEqual(await readPlacement(),session.placement)) throw Error('placement-mismatch');
  }
  const bound = {pid:view.owner.pid,birth:view.owner.birth,boot:view.owner.boot};
  const launch = publishRestartArtifact(site,q,`launch-${index}.json`,{run:q.run,action:q.action,session:q.session,...terminal.evidence,cwd:session.cwd,
    selection:inputs.selection,terminal:{prior:session.terminal,new:view.owner.terminal},bound});
  const mapping = publishRestartArtifact(site,q,'terminals.json',{version:1,run:q.run,action:q.action,terminals:terminalMap});
  return {owner:view.owner,homes:[...view.homes,...scope.unchanged],terminalMap,artifacts:[launch,mapping]};
}

function restartFacts(q:Request,inputs:RestartInputs,homes:readonly Home[]) {
  return {run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256,settingsSha256:inputs.settingsSha256,
    generation:inputs.generation,homes,selectionSha256:inputs.selectionSha256};
}
function publishClaim(site:Site,q:Request,facts:ReturnType<typeof restartFacts>):Artifact {
  const bytes = Buffer.from(canonicalJson(facts)+'\n'), path = artifactPath(site,q.run,q.action,'act','claim.json');
  if (lstatSync(path,{throwIfNoEntry:false})) {
    if (!privateBytes(path,1048576).equals(bytes)) throw Error('restart-evidence-conflict');
  } else publishEvidence(path,bytes);
  if (!privateBytes(path,1048576).equals(bytes)) throw Error('restart-evidence-conflict');
  return {name:'claim.json',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
}
/** Create a provider with authenticated inputs and site-specific adapters. */
export function restartProvider(ports:RestartPorts):import('./deploy-wire').Provider {
  return {
    async act(site,request) {
      const q = parseRequest(encodeRequest(request));
      if (q.role !== 'act') throw Error('restart-input-invalid');
      const inputs = ports.readInputs(site,q,parseRestartInputs);
      const result = await restoreRoster(site,{sessions:inputs.sessions},{q,ports});
      return {...publishClaim(site,q,restartFacts(q,inputs,result.homes)),artifacts:result.artifacts};
    },
    async observe(site,request,nonce) {
      const q = parseRequest(encodeRequest(request));
      if (q.role !== 'observe' || nonce !== q.nonce || ports.expectedWorker(site,q) !== q.workerSha256) throw Error('restart-input-invalid');
      const inputs = ports.readInputs(site,q,parseRestartInputs);
      const scope = verifySpec(site,q,inputs,ports);
      if (!inputs.sessions.find(item => item.home.sessionId === q.session)?.placement) throw Error('placement-unverified');
      const pin=readRestartCensus(site,inputs.census,inputs.sessions,inputs.strict,scope.recovery?q.session:undefined).find(item=>item.session===q.session);
      if(!pin)throw Error('restart-census-invalid');
      const admission = await readAdmission(site.root);
      if (admission.state !== 'valid' || admission.mode !== 'roster' || admission.run !== q.run || admission.generation !== inputs.generation ||
          !await ports.verifyCore(site,q,inputs.core)) throw Error('admission-refused');
      const view = await rosterView(site,q,inputs,ports), session = inputs.sessions.find(item => item.home.sessionId === q.session)!;
      if (!view.owner || !await ports.verifyHome(site,session) || !await ports.modelAvailable(site,inputs.selection,inputs.pi)) throw Error('restart-unverified');
      const terminal=await launchReadback(ports,site,q,inputs,session,view.owner,pin);
      if (session.placement) {
        const snapshot = await ports.snapshot(site,inputs.sessions);
        const owner = verifyRestartedOwner(session,snapshot,findBoundLaunch(site.root,q.run,inputs.generation,session.home.sessionId),inputs.expectedBuild,q.run,q.action,inputs.generation);
        if (owner.terminal !== view.owner.terminal || !isDeepStrictEqual(snapshot.rows.find(row => row.presence.sessionId === session.home.sessionId)?.terminal?.placement,session.placement)) throw Error('placement-mismatch');
      }
      const index = inputs.sessions.findIndex(item => item.home.sessionId === q.session), terminals = {[session.terminal]:view.owner.terminal};
      const bound = {pid:view.owner.pid,birth:view.owner.birth,boot:view.owner.boot};
      const expected = {run:q.run,action:q.action,session:q.session,...terminal.evidence,cwd:session.cwd,
        selection:inputs.selection,terminal:{prior:session.terminal,new:view.owner.terminal},bound};
      const launch = privateBytes(artifactPath(site,q.run,q.action,'act',`launch-${index}.json`),1048576);
      const map = privateBytes(artifactPath(site,q.run,q.action,'act','terminals.json'),1048576);
      if (!launch.equals(Buffer.from(canonicalJson(expected))) || !map.equals(Buffer.from(canonicalJson({version:1,run:q.run,action:q.action,terminals})))) throw Error('restart-evidence-conflict');
      await scope.check();
      if(inputs.strict==='migration'){
        if(!ports.migration)throw Error('migration-quiet-required');
        const proof=await ports.migration(site,q);
        requireRecoveryCensus(proof.census,[...view.homes,...scope.unchanged],q.session!,scope.unchanged.map(home=>home.sessionId),true,scope.recovery?proof.legacyTree:undefined);
        requireMigrationRestarters(proof.restarters);
      }
      const stable = restartFacts(q,inputs,[...view.homes,...scope.unchanged]);
      if (!privateBytes(artifactPath(site,q.run,q.action,'act','claim.json'),1048576).equals(Buffer.from(canonicalJson(stable)+'\n'))) throw Error('restart-evidence-conflict');
      const facts = {...stable,censusAt:Date.now()}, at = Date.now();
      return {action:q.action,target:q.target,at,job:nonce,digest:createHash('sha256').update(canonicalJson(facts)+'\n').digest('hex'),facts};
    },
  };
}

/** Re-read the immutable act artifacts for inclusion in the worker receipt. */
export function restartArtifacts(site:Site,request:Request,saved:readonly Session[]):Artifact[] {
  const q = parseRequest(encodeRequest(request)), sessions = saved.map(parseSession);
  if (q.role !== 'act' || q.step !== 'restart' || q.target !== site.machine || q.parent !== q.run || site.runDir !== join(site.root,'roam','deploy','runs') || !q.session ||
      new Set(sessions.map(session => session.home.sessionId)).size !== sessions.length) throw Error('restart-input-invalid');
  const index = sessions.findIndex(session => session.home.sessionId === q.session), session = sessions[index];
  if (!session) throw Error('restart-input-invalid');
  const read = (name:string) => privateBytes(artifactPath(site,q.run,q.action,'act',name),1048576);
  const name = `launch-${index}.json`, bytes = read(name), raw = strictFleetJson(bytes);
  if (!(shape(raw,['run','action','session','argv','cwd','selection','terminal','bound']) || shape(raw,['run','action','session','replay','cwd','selection','terminal','bound'])) || raw.run !== q.run || raw.action !== q.action || raw.session !== q.session ||
      raw.cwd !== session.cwd || !isDeepStrictEqual(raw.selection,{provider:session.provider,model:session.model,thinking:session.thinking}) ||
      !shape(raw.terminal,['prior','new']) || raw.terminal.prior !== session.terminal || typeof raw.terminal.new !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.terminal.new) ||
      !shape(raw.bound,['pid','birth','boot']) || !Number.isSafeInteger(raw.bound.pid) || (raw.bound.pid as number) <= 0 || typeof raw.bound.birth !== 'string' || !raw.bound.birth ||
      raw.bound.birth.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(raw.bound.birth) || raw.bound.birth === session.home.owner?.birth || raw.bound.boot !== session.boot ||
      !bytes.equals(Buffer.from(canonicalJson(raw)))) throw Error('restart-evidence-conflict');
  if(validReplay(raw.replay))verifySpentReceipt(site,q.run,q.action,q.session,session.terminal,raw.terminal.new,raw.replay);
  else {
    if(!Array.isArray(raw.argv))throw Error('restart-evidence-conflict');
    const pi = raw.argv.at(-9);
    if (!absolute(pi)) throw Error('restart-evidence-conflict');
    verifyRestartArgv(site,session,q,raw.argv as string[],pi);
  }
  const mappingName = 'terminals.json', mapping = read(mappingName);
  if (!mapping.equals(Buffer.from(canonicalJson({version:1,run:q.run,action:q.action,terminals:{[session.terminal]:raw.terminal.new}})))) throw Error('restart-evidence-conflict');
  return [{name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')},
    {name:mappingName,bytes:mapping.length,sha256:createHash('sha256').update(mapping).digest('hex')}];
}
