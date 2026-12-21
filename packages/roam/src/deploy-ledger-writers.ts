import type { StrictSnapshot } from "./deploy-snapshot-types";
export type { StrictSnapshot } from "./deploy-snapshot-types";
import type { FormerWriters } from "./deploy-writer-types";
export type { FormerWriters } from "./deploy-writer-types";
import { userDataDirectory, userDataFile } from "./user-data-integrity";
import {startedWorker} from './deploy-started-worker';
import {identifyDescendants,processArguments} from './deploy-trial-children';
import type {KnownPiChild,ObservedPiChild} from './deploy-ledger-pause';
import type {PreStopScope} from './deploy-stop-types';
type Basis=Inventory|PreStopScope;
import type { Inventory } from './deploy-ledger-sources';
import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectIdLock, listIdLockOwners } from '@spider/herdr/sessions/id-lock';
import { createSessionLeases } from '@spider/herdr/sessions/lease';
import { parseJournalJson } from '@spider/db-core/roam/codec';
import { createProcessPresence } from '@spider/herdr/sessions/presence';
import { createTerminalRegistry, readRecordedLaunch, hash as registryHash, readPrivateJson, terminalIdentityKey } from '@spider/herdr/sessions/registry';
import { jobJournalRoot, parseJobJournal } from '@spider/herdr/jobs/store';
import type { SessionId as JournalSessionId } from '@spider/herdr/contracts';
import { inspectIntentViews } from './intent';
import { validJob } from './fleet-observe';
import type { Digest } from './fleet-record';
import { artifactPath, brokerHold, canonicalJson, encodeRequest, strictFleetJson, type Request, type Session, type Site } from './deploy-wire';
import { processStartIdentity } from '@spider/herdr/jobs/handoff';
import { privateBytes } from './fleet-observe';
import { requireChildIntent } from './deploy-ledger-grant';
import { requireMigrationRestarters, type RestarterCheck } from './deploy-inhibit';
import { productionAllHolders, type HolderScan } from './store-holders';

import { observeTrialProcesses, observeProcesses, parseProcessCandidates, readFeedWriterRecords, readScratchRoots, type ProcessSnapshot, type UnknownWriter } from './deploy-processes';
import { ledgerPlatform, type Descriptor, type Listener } from './deploy-ledger-descriptors';
import { parseSourceList } from './ledger-upgrade-inventory';
import { openDiagnosticSnapshot } from './diagnostic-snapshot';
import { scanBackgroundScratch, runWriterFields } from './relocate/local-writers';
import type { SessionId } from './relocate/types';

type Identity = { uid: number; boot: string; birth: string; executable: Digest; path?: string };
type Pin = Identity & { pid: number; role: 'owner' | 'broker' | 'excluded' | 'service' | 'child'; child?:KnownPiChild };
type Resident = { session: string; machine: string; root: string; file: string };
type Run = { session: string; status: string; pid: number | null; birth: string | null; host: number | null };
export type LedgerEvidence = {
  openSessions: string[]; groups: number[];
  claims: { session: string; pid: number; birth: string; boot?: string }[];
  panes: { session: string; core: string; terminal: string; file: string | null; cwd: string }[];
  files: Omit<Descriptor, 'deleted'>[]; runs: Run[]; feeds: { session: string; pid: number; birth: string; generation: string }[];
  homes: { session: string; machine: string; epoch: number }[]; bindings: { session: string; root: string }[];
  pins: Pin[]; residents: Resident[]; sockets: Listener[];
};
export type WriterIO = {
  holders?(scope:PreStopScope):Promise<HolderScan>;
  argv?(pid:number):Promise<readonly string[]>;
  table(): Promise<string>;
  descriptors(pid: number): Promise<readonly Descriptor[]>;
  probe(pid: number): Promise<Identity | null>;
  snapshot(site: Site, saved: readonly Session[]): Promise<ProcessSnapshot>;
  former?(): Promise<FormerWriters>;
  evidence?(inventory: Basis): Promise<LedgerEvidence>;
};
export type WriterAuthority = (inventory: Basis) => Promise<Pick<LedgerEvidence, 'pins' | 'residents'>>;

function check(condition: unknown): asserts condition {
  if (!condition) throw Error('ledger-writer-incomplete');
}
function positive(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }
function canonical(path: string) { return isAbsolute(path) && resolve(path) === path && !path.includes('\0') && path !== '/'; }
function sha(value: string) { return /^[a-f0-9]{64}$/.test(value); }
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_, v) => typeof v === 'bigint' ? `${v}n` : v)).digest('hex');
}
function endpoint(site: Site) { return join(site.agentDir, 'intercom', 'broker.sock'); }
function journal(site: Site) { return join(site.root, 'roam', 'journal.db'); }
function databases(site: Site, input: Basis) { return new Set([...('authority' in input?input.former.stores:input.stores), journal(site)]); }
function watchedPaths(site:Site,input:Basis) {
  if(!('authority' in input)) return inventoryPaths(site,input);
  const {stores,state,transcripts,machine}=input.former;
  const paths=[...new Set([...stores,...state,...transcripts])];
  check(machine===site.machine && stores.includes(join(site.root,'spider.db')) && state.includes(journal(site)) && paths.every(canonical));
  return paths;
}
function inventoryPaths(site: Site, input: Inventory) {
  const sources = parseSourceList(input.sources);
  check(sources.machine === site.machine && sources.globalRoot === site.root && sha(input.digest) && positive(input.replyBytes));
  const paths = [...input.stores, ...input.state];
  check(input.state.length && sources.transcriptRoots.length && paths.every(canonical) && new Set(paths).size === paths.length);
  check(input.stores.includes(join(site.root, 'spider.db')) && paths.includes(journal(site)));
  check(!paths.some(path => path.startsWith(join(site.root, 'herdr', 'handoffs') + '/')));
  for (const source of [...sources.projects, ...sources.repos, ...sources.additional]) check(input.stores.includes(source.path));
  return paths;
}

// First pass: follow writer records, not a roster or the output of source
// discovery. A registration can outlive both its checkout and its owner.
export async function formerWriters(site: Site, roots: readonly string[],retired:readonly string[]=[],options:{independent?:boolean}={}): Promise<FormerWriters> {
  try {
    check(roots.length && roots.every(canonical) && retired.every(path=>canonical(path) && roots.some(root=>path===root || path.startsWith(root+'/'))));
    const retiredPaths=new Set(retired);
    const stores = new Set<string>(), state = new Set<string>(), transcripts = new Set<string>();
    for (const root of roots) check(userDataDirectory(await lstat(root)) && await realpath(root) === root);
    const enrolled = (path: string) => roots.some(root => path === root || path.startsWith(root + '/'));
    const add = (paths: Set<string>, value: unknown) => {
      check(typeof value === 'string' && canonical(value) && enrolled(value));
      paths.add(value);
    };
    const global = join(site.root, 'spider.db'), history = journal(site), herdr = join(site.root, 'herdr');
    add(stores, global); add(state, history);
    check(enrolled(site.agentDir));
    const dataInfo = async (path: string) => {
      const info = await lstat(path);
      check((userDataDirectory(info) || userDataFile(info)) && await realpath(path) === path);
      return info;
    };
    const walk = async (directory: string, depth: number) => {
      check(depth >= 0 && enrolled(directory));
      const info = await dataInfo(directory);
      if (!info.isDirectory()) {
        if (options.independent && /\.db-(?:wal|shm|journal|mj[^/]*)$/.test(directory)) return;
        if (directory.endsWith('.jsonl')) add(transcripts, directory);
        else if (directory.endsWith('.db')) add(stores, directory);
        else add(state, directory);
        return;
      }
      const names = (await readdir(directory)).sort();
      for (const name of names) await walk(join(directory, name), depth - 1);
      check(isDeepStrictEqual(names, (await readdir(directory)).sort()));
    };
    const ifPresent = async (path: string) => {
      check(enrolled(path));
      try { await lstat(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      check(userDataDirectory(await lstat(dirname(path))));
      await walk(path, 12);
    };
    for (const name of ['processes', 'terminals', 'leases', 'resume-starts', 'id-locks', 'handoffs', 'feed-writers', 'jobs', 'launch-environments']) await ifPresent(join(herdr, name));
    for (const name of ['intents', 'stores']) await ifPresent(join(site.root, 'roam', name));
    for (const name of ['sessions', 'subagent-sessions']) await ifPresent(join(site.agentDir, name));
    for (const root of roots) {
      await ifPresent(join(root, '.spider', 'project.db'));
      await ifPresent(join(root, '.spider', 'subagent-sessions'));
      const git = await lstat(join(root, '.git')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (git?.isDirectory()) await ifPresent(join(root, '.git', 'spider', 'repo.db'));
      else check(!git || git.isFile());
    }
    for (const record of await createProcessPresence(herdr).list()) {add(transcripts, record.sessionFile);visit(record);}
    for (const mapping of await createTerminalRegistry(herdr).list()) {
      check(mapping.environment.agentDirectory === site.agentDir);
      if (mapping.launchRecorded) check(await readRecordedLaunch(mapping));
      add(transcripts, mapping.owner.sessionFile);visit(mapping);
    }
    for (const { intent } of await inspectIntentViews(site.root, "discovery")) {add(transcripts, intent.file);visit(intent);}
    const jobPrefix = join(jobJournalRoot(site.root), 'sessions') + '/';
    for (const path of state) {
      if (dirname(path) === join(herdr, 'leases')) {
        const lease = await readPrivateJson(path) as { file?: unknown } | null;
        add(transcripts, lease?.file);
      }
      if (path.startsWith(jobPrefix) && basename(path) === 'jobs.json') {
        const id = path.slice(jobPrefix.length).split('/')[0] as JournalSessionId;
        const jobs = parseJobJournal(await readPrivateJson(path), id);
        for (const job of jobs.jobs) add(transcripts, job.owner.sessionFile);
      }
    }
    function visit(value: unknown): void {
      if (!value || typeof value !== 'object') return;
      for (const [key, item] of Object.entries(value)) {
        if (typeof item === 'string' && isAbsolute(item)) {
          if (/^(db_path|dbPath|storePath|database)$/.test(key) || item.endsWith('.db')) add(stores, item);
          else if (/^(sessionFile|session_file|transcript|transcriptPath)$/.test(key) || item.endsWith('.jsonl')) add(transcripts, item);
          else if (/^(file|statePath|journalPath)$/.test(key)) add(state, item);
        } else visit(item);
      }
    }
    // Check unsettled database inputs without opening SQLite or adding transient
    // sidecars to the set of paths that must remain identical after a stop.
    for (const file of [history, ...stores]) {
      for (const path of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
        const info = await lstat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (info) check(userDataFile(info) && await realpath(path) === path && userDataDirectory(await lstat(dirname(path))));
      }
    }
    if (options.independent) return {machine:site.machine,stores:[...stores].sort(),state:[...state].sort(),transcripts:[...transcripts].sort()};
    // The later inventory coverage pass follows routes in the settled copies.
    const queue = new Set([history, ...stores]);
    for (const file of queue) {
      if (retiredPaths.has(file)) continue;
      check((await dataInfo(file)).isFile());
      const db = openDiagnosticSnapshot(file); check(db);
      try {
        const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
        if (file === history) check(has('roam_operations') && has('roam_operation_actions'));
        if (file === global) check(['projects','run_routes','roam_store_links'].some(has));
        if (has('session_bindings')) {
          for (const row of db.prepare('SELECT DISTINCT worktree_root root FROM session_bindings').iterate() as Iterable<{ root: string }>) {
            check(canonical(row.root) && enrolled(row.root));
            await ifPresent(join(row.root, '.spider', 'project.db'));
            await ifPresent(join(row.root, '.spider', 'subagent-sessions'));
          }
        }
        for (const [table, column] of [['projects', 'db_path'], ['run_routes', 'db_path'], ['roam_store_links', 'file']]) {
          if (has(table)) for (const row of db.prepare(`SELECT ${column} file FROM ${table}`).iterate() as Iterable<{ file: unknown }>) add(stores, row.file);
        }
        if (has('roam_locations')) for (const row of db.prepare('SELECT file FROM roam_locations WHERE file IS NOT NULL').iterate() as Iterable<{ file: unknown }>) add(transcripts, row.file);
        for (const table of ['runs', 'sessions']) if (has(table)) {
          const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
          const fields = ['id', 'session_id', 'imported_from', 'session_file', 'db_path', 'transcript'].filter(name => columns.includes(name));
          check(fields.includes('id'));
          for (const row of db.prepare(`SELECT ${fields.join(',')} FROM ${table}`).iterate() as Iterable<{ id: string }>) {
            check(row.id); visit(row);
          }
        }
        for (const table of ['roam_operations', 'roam_operation_actions']) if (has(table)) {
          for (const row of db.prepare(`SELECT result_json FROM ${table} WHERE result_json IS NOT NULL`).iterate() as Iterable<{ result_json: string }>) visit(parseJournalJson(row.result_json));
        }
      } finally { db.close(); }
      for (const path of stores) queue.add(path);
    }
    return { machine: site.machine, stores: [...stores].sort(), state: [...state].sort(), transcripts: [...transcripts].sort() };
  } catch { throw Error('ledger-former-writers-incomplete'); }
}

export type PreSettlementWriterIO = {
  /** Independent physical and writer evidence only: never open the catalog. */
  former(site:Site,roots:readonly string[]):Promise<FormerWriters>;
  /** Derived from the authenticated stopped roster and successful stop actions. */
  roster(site:Site,q:Request):Promise<{owners:readonly {session:string;pid:number;birth:string}[];stopped:readonly string[]}>;
  /** Null means absent; errors or unknown identities hold. */
  probe(pid:number):Promise<{birth:string}|null>;
  /** Authenticated action and started record, including this process's birth. */
  step(site:Site,q:Request):Promise<{pid:number;birth:string}>;
  restarters(site:Site,q:Request):Promise<RestarterCheck>;
  /** A shared holder scan with complete same-user coverage and UID trust evidence. */
  holders(paths:readonly string[]):HolderScan;
};

/** Physical/writer census which does not open a database or read catalog contents. */
export function formerWritersIndependent(site:Site,roots:readonly string[]):Promise<FormerWriters> {
  return formerWriters(site,roots,[],{independent:true});
}

/** Validate the current action and its started record before allowing its own descriptor. */
export function authenticatedPreparationStep(site:Site,q:Request):{pid:number;birth:string} {
  requireChildIntent(q);
  check((q.role==='act' || q.role==='observe') && q.step==='prepare' && q.target===site.machine);
  const slot=q.role==='act'?'act':`observe-${q.nonce.replaceAll('-','')}`;
  const request=privateBytes(artifactPath(site,q.run,q.action,slot,'request.json'),65536);
  check(request.equals(encodeRequest(q)));
  const raw=privateBytes(artifactPath(site,q.run,q.action,slot,'started.json'),4096), value:unknown=strictFleetJson(raw);
  check(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).sort().join(',')==='birth,pid' && raw.equals(Buffer.from(canonicalJson(value))));
  const owner=value as {pid:unknown;birth:unknown},birth=processStartIdentity(process.pid);
  check(owner.pid===process.pid && typeof owner.birth==='string' && birth && owner.birth===birth);
  return {pid:process.pid,birth};
}

async function preSettlementDatabasePaths(roots:readonly string[],known:readonly string[]):Promise<string[]> {
  const order=(a:string,b:string)=>a<b?-1:a>b?1:0, seen=new Set<string>(),files=new Set<string>(), stack=[...roots].sort(order).reverse();
  let entries=0;
  while (stack.length) {
    const path=stack.pop()!;
    if (seen.has(path)) continue;seen.add(path);
    check(canonical(path) && roots.some(root=>path===root || path.startsWith(root+'/')));
    const before=await lstat(path,{bigint:true});
    check(!before.isSymbolicLink() && await realpath(path)===path && before.uid===BigInt(process.getuid!()));
    if (before.isDirectory()) {
      check(userDataDirectory(before));
      const names=(await readdir(path)).sort(order);entries+=names.length;check(entries<=100000);
      for (const name of names) {check(!/[\x00-\x1f\x7f]/.test(name));stack.push(join(path,name));}
      const after=await lstat(path,{bigint:true});
      check(before.dev===after.dev && before.ino===after.ino && before.mtimeNs===after.mtimeNs && before.ctimeNs===after.ctimeNs);
    } else {
      check(before.isFile());
      if (/\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(path) || /-journal$/.test(path) || /\.db-mj[^/]*$/.test(path)) {check(userDataFile(before));files.add(path);}
    }
  }
  for (const file of known) {
    check(canonical(file) && roots.some(root=>file===root || file.startsWith(root+'/')));
    for (const name of [file,`${file}-wal`,`${file}-shm`,`${file}-journal`]) {
      const info=await lstat(name,{bigint:true}).catch(error=>{if (error.code==='ENOENT') return null;throw error;});
      if (info) {check(userDataFile(info) && await realpath(name)===name);files.add(name);}
    }
  }
  return [...files].sort(order);
}

/** The returned census is retained with the settle action and checked against B02 before backup A. */
export async function excludePreSettlementWriters(site:Site,q:Request,roots:readonly string[],known:readonly string[],io:PreSettlementWriterIO):Promise<FormerWriters> {
  check(roots.length>0 && roots.every(canonical) && roots.some(root=>site.root===root || site.root.startsWith(root+'/')) &&
    roots.some(root=>site.agentDir===root || site.agentDir.startsWith(root+'/')));
  const seal=canonicalJson({site,q,roots,known}), own=await io.step(site,q);
  check(positive(own.pid) && !!own.birth && (await io.probe(own.pid))?.birth===own.birth);
  const pass=async()=>{
    const roster=await io.roster(site,q), ids=roster.owners.map(owner=>owner.session);
    check(new Set(ids).size===ids.length && new Set(roster.stopped).size===roster.stopped.length &&
      ids.length===roster.stopped.length && ids.every(id=>roster.stopped.includes(id)));
    for (const owner of roster.owners) {
      check(owner.session && positive(owner.pid) && owner.birth);
      const live=await io.probe(owner.pid);
      check(!live || live.birth!==owner.birth);
    }
    requireMigrationRestarters(await io.restarters(site,q));
    const former=await io.former(site,roots);
    check(former.machine===site.machine && former.stores.includes(join(site.root,'spider.db')) && former.state.includes(journal(site)));
    const paths=await preSettlementDatabasePaths(roots,[...known,...former.stores]);
    const holders=io.holders(paths);
    check(holders instanceof Map && !(holders.fallbackProcesses ?? 0));
    for (const [file,pids] of holders) {
      check(paths.includes(file) && Array.isArray(pids));
      for (const pid of pids) {
        check(positive(pid) && pid===own.pid);
        if (q.verb==='catalog:retire') {
          const catalog=join(site.root,'spider.db');
          check(file===catalog || file===`${catalog}-journal` || file===`${catalog}-wal` || file===`${catalog}-shm` || file.startsWith(`${catalog}-mj`));
        }
      }
    }
    if (holders.requiresPrivate || holders.otherHuman) for (const file of paths) {
      const info=await lstat(file), directory=dirname(file), parent=await lstat(directory);
      check(userDataFile(info) && userDataDirectory(parent) &&
        await realpath(file)===file && await realpath(directory)===directory);
    }
    check((await io.probe(own.pid))?.birth===own.birth && canonicalJson({site,q,roots,known})===seal);
    return {former,roster,paths};
  };
  const first=await pass(),second=await pass(), current=await io.step(site,q);
  check(canonicalJson(first)===canonicalJson(second) && canonicalJson(current)===canonicalJson(own));
  return first.former;
}

export function bindPreSettlementWriterExclusion(ports:{
  /** Approved enrollment roots, not paths inferred from the catalog. */
  roots(site:Site,q:Request):Promise<readonly string[]>;
  roster:PreSettlementWriterIO['roster'];
  restarters:PreSettlementWriterIO['restarters'];
}):(site:Site,q:Request,known:readonly string[])=>Promise<FormerWriters> {
  return async (site,q,known)=>{
    const roots=await ports.roots(site,q), io:PreSettlementWriterIO={
      former:formerWritersIndependent,roster:ports.roster,restarters:ports.restarters,
      async probe(pid) {const birth=processStartIdentity(pid);return birth ? {birth} : null;},
      async step(target,request) {return authenticatedPreparationStep(target,request);},
      holders:paths=>productionAllHolders(paths),
    };
    return excludePreSettlementWriters(site,q,roots,known,io);
  };
}

export function requireWriterCoverage(site: Site, input: Inventory, former: FormerWriters): void {
  const paths = new Set(inventoryPaths(site, input)), stores = new Set([...input.stores,...(input.retired?.entries.map(entry=>entry.path) ?? [])]);
  check(former.machine === site.machine && former.stores.includes(join(site.root, 'spider.db')) && former.state.includes(journal(site)));
  check(former.stores.every(path => stores.has(path)) && former.state.every(path => paths.has(path)));
  check(former.transcripts.every(path => paths.has(path) && input.sources.transcriptRoots.some(root => path.startsWith(root + '/'))));
}

// Read every store, not only those selected by a live presence. A route
// must point at a run that actually exists in that store.
function records(site: Site, input: Inventory, data: LedgerEvidence) {
  const routes: string[] = [], runs = new Set<string>(), sessions = new Set<string>();
  for (const file of databases(site, input)) {
    const db = openDiagnosticSnapshot(file);
    check(db);
    try {
      const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      const read = <T>(sql: string): T[] => {
        const rows = db.prepare(`${sql} LIMIT 100001`).all();
        check(rows.length <= 100000); return rows as T[];
      };
      if (file === join(site.root, 'spider.db')) check(has('session_homes') && has('session_bindings'));
      if (file === journal(site)) {
        // An unresolved participant needs cohort evidence. Local history
        // alone cannot distinguish it from a pending move.
        check(!db.prepare(`SELECT 1 FROM roam_operations WHERE result_json IS NULL OR
          NOT json_valid(result_json) OR json_type(result_json)!='object'`).get());
        check(!db.prepare(`SELECT 1 FROM roam_operation_actions a LEFT JOIN roam_operations o
          ON o.operation_id=a.operation_id WHERE o.operation_id IS NULL OR a.result_json IS NULL OR
          NOT json_valid(a.result_json) OR json_type(a.result_json)!='object'`).get());
        check(!db.prepare("SELECT 1 FROM freeze_journal WHERE state IS NULL OR state NOT IN ('complete','aborted')").get());
      }
      if (has('session_homes')) {
        for (const row of read<LedgerEvidence['homes'][number] & { state: string; destination: string | null }>('SELECT session_id session,machine_id machine,epoch,state,destination FROM session_homes')) {
          check(row.session && row.machine && row.state === 'running' && row.destination === null && positive(row.epoch));
          data.homes.push(row);
        }
      }
      if (has('session_bindings')) data.bindings.push(...read<LedgerEvidence['bindings'][number]>('SELECT session_id session,worktree_root root FROM session_bindings'));
      if (has('roam_home_actions')) check(!db.prepare('SELECT 1 FROM roam_home_actions WHERE cancelled=0 AND committed_home_json IS NULL').get());
      if (has('roam_sessions')) check(!db.prepare("SELECT 1 FROM roam_sessions WHERE state NOT IN ('active','retired') OR state IS NULL").get());
      if (has('sessions')) for (const row of read<{ id: string; ended: number | null }>('SELECT id,ended_at ended FROM sessions')) {
        check(typeof row.id === 'string' && row.id);
        if (row.ended === null) sessions.add(row.id); else check(positive(row.ended));
      }
      if (has('runs')) {
        const host = db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='host_pid'").get() ? 'r.host_pid' : 'NULL';
        for (const row of read<Run & { id: string }>(`SELECT r.id,r.session_id session,${host} host,${runWriterFields(db)} FROM runs r`)) {
          check(typeof row.id === 'string' && row.id);
          data.runs.push(row); runs.add(JSON.stringify([file, row.session, row.id]));
        }
      }
      if (has('run_routes')) for (const row of read<{ file: string; session: string; id: string }>('SELECT db_path file,session_id session,run_id id FROM run_routes')) {
        routes.push(JSON.stringify([row.file, row.session, row.id]));
      }
      // An unrecognised launch journal is not evidence of an empty one.
      check(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND lower(name) LIKE '%launch%'").get());
    } finally { db.close(); }
  }
  check(routes.every(route => runs.has(route)));
  return sessions;
}
async function claims(site: Site, input: Pick<Inventory,'state'>, data: LedgerEvidence, scope?: PreStopScope) {
  const root = join(site.root, 'herdr');
  const locks = await listIdLockOwners(root);
  for (const lock of locks) {
    data.claims.push({ session: lock.sessionId, pid: lock.identity.pid, birth: lock.identity.startIdentity, boot: lock.bootId });
  }
  const mappings = await createTerminalRegistry(root).list(), leases = createSessionLeases(root);
  // A new terminal can leave its predecessor registered. Its files and
  // process claims stay in the scan, but it cannot own the current lease.
  const prior = scope?.priorTerminals && new Set(mappings.map(m => m.owner.sessionId)).size !== mappings.length
    ? await scope.priorTerminals(scope.former, mappings) : new Set<string>();
  const active = mappings.filter(m => !prior.has(terminalIdentityKey(m.owner.terminal)));
  for (const { owner } of active) {
    data.panes.push({ session: owner.sessionId, core: owner.terminal.coreId, terminal: owner.terminal.terminalId, file: owner.sessionFile, cwd: owner.cwd });
  }
  for (const { intent, supervision } of await inspectIntentViews(site.root, "discovery")) {
    check(supervision.kind !== 'launching');
    if (supervision.kind === 'live') {
      const { pid, startTime, bootId } = supervision.identity;
      data.claims.push({ session: intent.sessionId, pid, birth: startTime, boot: bootId });
    }
  }
  const prefix = join(jobJournalRoot(site.root), 'sessions') + '/';
  for (const path of input.state) {
    if (dirname(path) === join(root, 'leases')) {
      const match = active.filter(({ owner }) => owner.sessionFile && basename(path) === `${registryHash(owner.sessionFile)}.json`);
      check(match.length === 1 && match[0].owner.sessionFile);
      const session = match[0].owner.sessionId, lease = await leases.get(match[0].owner.sessionFile);
      check(lease);
      // Switch and bookkeeping leases omit the boot. Only the ID lock for
      // this exact session and process can independently establish it.
      const owners = locks.filter(lock => lock.sessionId === session), lock = owners[0];
      check(owners.length === 1 && lock.bootId && lock.identity.pid === lease.pid &&
        lock.identity.startIdentity === lease.startIdentity && (lease.bootId === undefined || lease.bootId === lock.bootId));
      check(!scope || scope.sessions.some(row => row.home.sessionId === session && row.boot === lock.bootId));
      data.claims.push({ session, pid: lease.pid, birth: lease.startIdentity, boot: lock.bootId });
    }
    if (path.startsWith(join(root, 'resume-starts') + '/')) {
      const match = mappings.filter(({ owner }) => dirname(path) === join(root, 'resume-starts', terminalIdentityKey(owner.terminal)));
      check(match.length === 1 && match[0].activityId);
      const marker = await readPrivateJson(path) as { version?: number; pid?: number; startIdentity?: string } | null;
      check(marker?.version === 1 && positive(marker.pid) && marker.startIdentity);
      if (basename(path) === `ended-${match[0].activityId}`) data.groups.push(marker.pid);
      else {
        check(basename(path) === `live-${match[0].activityId}-${marker.pid}`);
        data.claims.push({ session: match[0].owner.sessionId, pid: marker.pid, birth: marker.startIdentity });
      }
    }
    if (!path.startsWith(prefix) || basename(path) !== 'jobs.json') continue;
    const session = path.slice(prefix.length).split('/')[0] as JournalSessionId;
    const journal = parseJobJournal(await readPrivateJson(path), session);
    for (const job of journal.jobs) check(job.settledMarked && !job.uncertain && !job.evidenceConflict &&
      (job.phase.kind === 'finished' || job.phase.kind === 'launch-failed'));
    if (journal.child) {
      check(journal.child.ended && journal.child.settled);
      data.groups.push(journal.child.pid);
    }
    if (journal.writer) data.claims.push({ session, pid: journal.writer.pid, birth: journal.writer.startIdentity });
  }
}
export async function readLedgerEvidence(site: Site, input: Basis, authority: WriterAuthority, sockets: (path: string) => Promise<Listener[]>): Promise<LedgerEvidence> {
  const paths = watchedPaths(site, input), required = new Set(paths), uid = process.getuid!();
  const { pins, residents } = await authority(input);
  const data: LedgerEvidence = {
    pins, residents, files: [], runs: [], bindings: [], homes: [], openSessions: [], groups: [], claims: [], panes: [],
    feeds: [...await readFeedWriterRecords(join(site.root, 'herdr'), uid)], sockets: await sockets(endpoint(site))
  };
  const sidecars = [...databases(site, input)].flatMap(file => ['-shm', '-wal', '-journal'].map(suffix => file + suffix));
  const parents = new Set<string>();
  for (const path of new Set([...paths, ...sidecars])) {
    const info = await lstat(path, { bigint: true }).catch(error => {
      if (error.code === 'ENOENT' && !required.has(path)) return null;
      throw error;
    });
    if (!info) continue;
    const directory = !('authority' in input) && (input.sources.transcriptRoots.includes(path) ||
      ['locks','v0-locks','move-folder-locks'].some(name=>path===join(site.root,'roam',name)));
    check(await realpath(path) === path && (directory ? userDataDirectory(info, uid) : userDataFile(info, uid)));
    if (!directory) parents.add(dirname(path));
    data.files.push({ path, dev: info.dev, ino: info.ino });
  }
  for (const path of ('authority' in input ? input.transcriptRoots : input.sources.transcriptRoots)) parents.add(path);
  for (const path of parents) {
    const info = await lstat(path);
    check(userDataDirectory(info, uid) && await realpath(path) === path);
  }
  const early='authority' in input;
  await claims(site,early?input.former:input,data,early?input:undefined);
  if(early){
    for(const {home,cwd} of input.sessions){
      data.bindings.push({session:home.sessionId,root:cwd});
      if(home.epoch!==null)data.homes.push({session:home.sessionId,machine:home.machine,epoch:home.epoch});
    }
  } else data.openSessions = [...records(site, input, data)];
  const roots = early ? readScratchRoots(site,input.former.stores) : new Set([...readScratchRoots(site), ...input.stores.map(file => join(dirname(file), 'scratch'))]);
  for (const root of roots) {
    const scan = await scanBackgroundScratch('' as SessionId, root, { strict: true, inventoryOnly: true });
    check(scan.complete);
    for (const pid of scan.excludedRoots) data.groups.push(pid);
  }
  return data;
}

// Approval supplies process-specific exclusions and authoritative resident
// records. Never derive either list from the processes being classified.
export function writerIO(site: Site, authority?: WriterAuthority, roots: readonly string[] = [],basis?:PreStopScope): WriterIO {
  const platform = ledgerPlatform(process.platform);
  return {
    ...platform, argv:processArguments,
    async holders(scope){
      const paths=await preSettlementDatabasePaths(scope.roots,[...scope.former.stores,journal(site)]);
      return productionAllHolders(paths);
    }, former: () => basis?basis.reobserve():formerWriters(site, roots), async snapshot(target, saved) {
      check(isDeepStrictEqual(site, target));
      return basis?observeTrialProcesses(site,saved,basis):observeProcesses(site,saved);
    }, async evidence(input) {
      check(authority); return readLedgerEvidence(site, input, authority, platform.sockets);
    }
  };
}

type ProcessRow = { pid: number; parent: number; group: number; uid: number; command: string };
export function deployExecutable(value:string):boolean {
  return /(?:^|[\s/])(pi(?:-coding-agent)?|spider(?:[.-][\w.-]+)?|deploy-job)(?=\s|$)|\/(?:dist\/roam\/cli|intercom\/broker|subagent-supervisor)\.mjs(?=\s|$)/i.test(value);
}

async function freshExclusions(site:Site,input:PreStopScope,table:Map<number,ProcessRow>,pins:Map<number,Pin>,io:WriterIO){
  const enrolled=new Set(pins.keys());
  check(io.holders);
  const held=await io.holders(input);
  check(held instanceof Map && !held.fallbackProcesses && !held.otherHuman);
  for(const pids of held.values())for(const pid of pids)check(enrolled.has(pid) && pins.get(pid)?.child?.kind!=='herdr-events');
  for(const row of table.values()){
    if(enrolled.has(row.pid))continue;
    const seen=new Set([row.pid]);
    for(let p=row.parent;table.has(p);p=table.get(p)!.parent){
      check(!seen.has(p) && !enrolled.has(p));seen.add(p);
    }
    const live=await io.probe(row.pid);
    check(live?.path);
    if(row.pid===process.pid || deployExecutable(row.command) || deployExecutable(live.path))
      check(startedWorker(site,input.authority.snapshot.from.run,row.pid,live.birth));
    pins.set(row.pid,{pid:row.pid,role:'excluded',uid:live.uid,boot:live.boot,birth:live.birth,executable:live.executable,path:live.path});
  }
}

export function parseWriterTable(text: string):Map<number,ProcessRow> {
  const table = new Map<number, ProcessRow>();
  for (const line of text.split('\n').filter(line => line.trim())) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S.*)$/.exec(line);
    check(match);
    const [, p, pp, g, u, command] = match, pid = Number(p), parent = Number(pp), group = Number(g), uid = Number(u);
    check(positive(pid) && Number.isSafeInteger(parent) && parent !== pid && positive(group) && Number.isSafeInteger(uid) && !table.has(pid));
    table.set(pid, { pid, parent, group, uid, command });
  }
  check(table.size); return table;
}
function ownerMap(site: Site, saved: readonly Session[], snapshot: ProcessSnapshot, data: LedgerEvidence, busyOwners:ReadonlySet<string>) {
  const owners = new Map<number, string>();
  check(new Set(saved.map(s => s.home.sessionId)).size === saved.length);
  check(new Set(saved.map(s => s.home.owner?.pid)).size === saved.length);
  for (const row of snapshot.rows) {
    const { presence, process, home, lock, terminal } = row, session = presence.sessionId;
    const expected = saved.find(s => s.home.sessionId === session);
    check(session && expected && home && terminal && lock && process.kind === 'live' && process.pi);
    const { pid, birth } = process;
    check(!owners.has(pid) && ![...owners.values()].includes(session) && process.uid === snapshot.uid && canonical(process.executable));
    check(!!presence.hcAddress && presence.hcAddress === terminal.address && (!presence.turn?.active || busyOwners.has(session)) );
    check(presence.kind === 'top-level' && presence.pid === pid && presence.startIdentity === birth && presence.sessionFile === expected.file);
    check(lock.identity.pid === pid && lock.identity.startIdentity === birth && lock.bootId === snapshot.boot && lock.pendingOperationId === null && lock.pendingFile === null && lock.pendingCoreId === null);
    check(isDeepStrictEqual(expected.home, { ...home, role: expected.home.role }) && home.owner?.pid === pid && home.owner.birth === birth && home.machine === site.machine);
    check(terminal.core === expected.core && terminal.id === expected.terminal && terminal.createdAt === expected.createdAt && terminal.cwd === expected.cwd);
    check(terminal.pid === pid ? terminal.birth === birth : terminal.members.some(m => m.pid === pid && m.birth === birth));
    check(data.panes.filter(p => p.session === session).length === 1);
    check(data.claims.some(c => c.session === session && c.pid === pid && c.boot === snapshot.boot && c.birth === birth));
    owners.set(pid, session);
  }
  for (const expected of saved) {
    const home = expected.home, { owner, sessionId: session } = home;
    check(owner && positive(owner.pid) && owner.birth && expected.boot === snapshot.boot && expected.uid === snapshot.uid && home.machine === site.machine);
    if (owners.get(owner.pid) !== session) check(snapshot.absent.some(item => isDeepStrictEqual(item, owner)));
    const homes = data.homes.filter(h => h.session === session), bindings = data.bindings.filter(b => b.session === session);
    check(bindings.length === 1 && bindings[0].root === expected.cwd && canonical(expected.cwd) && canonical(expected.file));
    check(data.files.some(f => f.path === expected.file));
    const residents = data.residents.filter(r => r.session === session);
    check(expected.kind === 'managed' || expected.kind === 'resident');
    if (expected.kind === 'resident') {
      check(home.epoch === null && !homes.length && residents.length === 1 && residents[0].machine === site.machine && residents[0].root === expected.cwd && residents[0].file === expected.file);
    } else check(!residents.length && homes.length === 1 && homes[0].machine === site.machine && positive(home.epoch) && homes[0].epoch === home.epoch);

  }
  for (const pane of data.panes) {
    check(saved.some(s => s.home.sessionId === pane.session && s.core === pane.core && s.terminal === pane.terminal && s.file === pane.file && s.cwd === pane.cwd));
  }
  for (const session of data.openSessions) check([...owners.values()].includes(session));
  for (const feed of data.feeds) {
    check(feed.generation && owners.get(feed.pid) === feed.session && saved.some(s => s.home.sessionId === feed.session && s.home.owner?.birth === feed.birth));
    check(data.feeds.filter(other => other.session === feed.session).length === 1);
  }
  return owners;
}

function watch(site: Site, input: Basis, data: LedgerEvidence) {
  const paths = new Set(watchedPaths(site, input)), identities = new Map<string, string>();
  for (const store of databases(site, input)) for (const suffix of ['-shm', '-wal', '-journal']) paths.add(store + suffix);
  const seen = new Set<string>();
  for (const { path, dev, ino } of data.files) {
    const key = `${dev}:${ino}`;
    check(typeof dev === 'bigint' && typeof ino === 'bigint' && paths.has(path) && !seen.has(path) && dev >= 0n && ino > 0n && !identities.has(key));
    seen.add(path); identities.set(key, path);
  }
  check(watchedPaths(site,input).every(path=>seen.has(path)));
  const roots = [site.root, site.agentDir, ...('authority' in input?input.roots:input.sources.transcriptRoots)];
  return (fd: Descriptor, role: Pin['role']) => {
    check(typeof fd.dev === 'bigint' && typeof fd.ino === 'bigint' && (fd.path === '/' || canonical(fd.path)) && fd.dev >= 0n && fd.ino > 0n && typeof fd.deleted === 'boolean');
    const name = identities.get(`${fd.dev}:${fd.ino}`);
    check(!fd.deleted);
    // A writer holding another database or transcript disproves the scope,
    // even when neither the path nor its inode was known at discovery.
    const unexpected = role !== 'excluded' && /(?:\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$|\.jsonl$|\/\.spider\/)/i.test(fd.path);
    if (!unexpected && !name && !paths.has(fd.path) && !roots.some(root => fd.path === root || fd.path.startsWith(`${root}/`))) return false;
    check(name === fd.path);
    return true;
  };
}
function brokerProof(site: Site, snapshot: ProcessSnapshot, data: LedgerEvidence, owners: Map<number, string>) {
  check(data.sockets.length <= 1 && data.sockets.length === snapshot.auxiliaries.length);
  return data.sockets.map(socket => {
    const broker = snapshot.auxiliaries.find(item => item.kind === 'broker' && item.pid === socket.pid);
    check(broker && broker.birth && broker.uid === snapshot.uid && socket.path === endpoint(site) && socket.clients.length);
    const clients = socket.clients.map(pid => {
      const session = owners.get(pid); check(session); return session;
    }).sort();
    check(new Set(clients).size === clients.length);
    return { pid: socket.pid, birth: broker.birth, clients };
  });
}
type Preparing={session:string;action:string};
/** The launcher holds the target's ID lock for exactly one handoff while
 * checking the full roster a second time, immediately before terminal.run. */
async function preparedWorker(site:Site,input:Basis,saved:readonly Session[],snapshot:ProcessSnapshot,handoff?:Preparing){
  if(!handoff)return;
  const {session,action}=handoff,row=saved.find(s=>s.home.sessionId===session);
  check('authority' in input && row?.home.owner && snapshot.absent.some(item=>isDeepStrictEqual(item,row.home.owner)));
  const lock=await inspectIdLock(join(site.root,'herdr'),session),pid=process.pid;
  check(lock && lock.identity.pid===pid && lock.bootId===snapshot.boot && lock.pendingOperationId===action &&
    lock.pendingFile===row.file && lock.pendingCoreId===row.core && startedWorker(site,input.authority.snapshot.from.run,pid,lock.identity.startIdentity));
  return {session,action,pid,birth:lock.identity.startIdentity};
}
type Prepared=Awaited<ReturnType<typeof preparedWorker>>;
function checkLegacy(snapshot: ProcessSnapshot, data: LedgerEvidence, brokers: StrictSnapshot['brokers'], children:readonly KnownPiChild[],prepared:Prepared) {
  const issues = snapshot.unknownWriters ?? [];
  check(snapshot.jobs.every(validJob));
  check(snapshot.unknown === issues.length && !snapshot.rosterProblems?.length && snapshot.busy.length === snapshot.details.length);
  for (const [index, detail] of snapshot.details.entries()) {
    const activity = snapshot.busy[index];
    check(detail.kind === 'child' && activity.kind === 'child' && activity.session === detail.session && activity.ageMs === detail.ageMs);
    check(brokers.some(b => b.pid === detail.pid && b.birth === detail.birth && b.clients.includes(detail.session)) ||
      children.some(c=>c.pid===detail.pid && c.birth===detail.birth && c.session===detail.session));
  }
  // Accept only diagnostics independently resolved by this scan. An opaque
  // counter, an extra lock, or an unpaired broker remains a hold.
  const accounted: UnknownWriter[] = [{ kind: 'inventory-incomplete' },
  ...brokers.map(({ pid, birth }) => ({ kind: 'broker', pid, birth })),
  ...data.feeds.map(({ session, pid, birth }) => ({ kind: 'feed', session, pid, birth }))];
  if(prepared){
    const {session,action,pid,birth}=prepared;
    const expected=[{kind:'pending',session,id:action},{kind:'lock',session,pid,birth}];
    check(expected.every(item=>issues.some(issue=>isDeepStrictEqual(item,issue))));
    accounted.push(...expected);
  }
  for (const issue of issues) {
    const index = accounted.findIndex(expected => isDeepStrictEqual(expected, issue));
    check(index >= 0); accounted.splice(index, 1);
  }
}
function stableSnapshot(snapshot: ProcessSnapshot) {
  return {
    ...snapshot, busy: snapshot.busy.map(({ ageMs, ...rest }) => rest), details: snapshot.details.map(({ ageMs, ...rest }) => rest), rows: snapshot.rows.map(row => {
      const { turn, ...presence } = row.presence;
      return { ...row, presence, turn: turn && { active: turn.active, since: turn.since, seq: turn.seq } };
    })
  };
}
async function classify(site: Site, saved: readonly Session[], input: Basis, io: WriterIO, snapshot: ProcessSnapshot, busyOwners:ReadonlySet<string>,handoff?:Preparing): Promise<StrictSnapshot> {
  check(io.former && io.evidence && snapshot.boot && Number.isSafeInteger(snapshot.uid) && snapshot.uid >= 0);
  const former = structuredClone(await io.former());
  if('authority' in input) check(isDeepStrictEqual(input.former,former));
  else requireWriterCoverage(site, input, former);
  const table = parseWriterTable(await io.table()), data = structuredClone(await io.evidence(input));
  check(saved.every(s => ('authority' in input?input.transcriptRoots:input.sources.transcriptRoots).some(root => s.file.startsWith(`${root}/`))));
  check([...busyOwners].every(id=>saved.some(row=>row.home.sessionId===id)));
  const owners = ownerMap(site, saved, snapshot, data, busyOwners);
  const brokers = brokerProof(site, snapshot, data, owners);
  const watched = watch(site, input, data);
  async function descendants(){
    if(!('authority' in input))return {saved:[],observed:[]};
    const children=data.pins.flatMap(pin=>{
      if(!pin.child){check(pin.role!=='child');return [];}
      check(pin.child.pid===pin.pid && pin.child.birth===pin.birth && pin.role===(pin.child.kind==='broker'?'broker':'child'));
      return [pin.child];
    });
    check(io.argv);
    return identifyDescendants(site,owners,table,children,io.argv,io.probe);
  }
  const children=await descendants();
  const prepared=await preparedWorker(site,input,saved,snapshot,handoff);
  checkLegacy(snapshot, data, brokers, children.saved,prepared);
  const pins = new Map(data.pins.map(pin => [pin.pid, pin]));
  check(pins.size === data.pins.length);
  if('authority' in input){
    check(data.pins.every(pin=>pin.role!=='excluded'));
    await freshExclusions(site,input,table,pins,io);
  }
  check(pins.size === table.size);
  for (const row of snapshot.rows) {
    const owner = pins.get(row.presence.pid), terminal = row.terminal;
    check(owner?.role === 'owner' && owner.birth === row.presence.startIdentity && terminal && pins.get(terminal.pid)?.birth === terminal.birth);
    for (const member of terminal.members) check(pins.get(member.pid)?.birth === member.birth && (member.pid === owner.pid || member.pid === terminal.pid || children.saved.some(c=>c.pid===member.pid && c.birth===member.birth)));
  }
  for (const broker of brokers) check(pins.get(broker.pid)?.role === 'broker' && pins.get(broker.pid)?.birth === broker.birth);
  for (const job of snapshot.jobs) if (job.active) check(pins.get(job.pid)?.role === 'service' && pins.get(job.pid)?.birth === job.birth);
  const stopped = new Set<number>(data.groups);
  for (const claim of data.claims) {
    check(positive(claim.pid) && claim.birth && claim.session);
    if (!table.has(claim.pid)) stopped.add(claim.pid);
    else if(prepared && claim.session===prepared.session && claim.pid===prepared.pid)
      check(claim.birth===prepared.birth && claim.boot===snapshot.boot && pins.get(claim.pid)?.birth===claim.birth);
    else check(owners.get(claim.pid) === claim.session && pins.get(claim.pid)?.birth === claim.birth && (claim.boot === undefined || claim.boot === snapshot.boot));
  }
  for (const item of snapshot.absent) {
    check(saved.some(session => isDeepStrictEqual(session.home.owner, item)) && !owners.has(item.pid));
    stopped.add(item.pid);
  }
  for (const run of data.runs) {
    check(typeof run.session === 'string' && run.session && ['done', 'failed', 'cancelled'].includes(run.status));
    if (run.pid === null) check(run.birth === null);
    else { check(positive(run.pid)); stopped.add(run.pid); }
    if (run.host !== null && owners.get(run.host) !== run.session) { check(positive(run.host)); stopped.add(run.host); }
  }
  for (const pid of stopped) check(positive(pid) && !table.has(pid) && await io.probe(pid) === null);
  const related = new Set([...stopped, ...owners.keys(), ...brokers.map(b => b.pid),...children.saved.map(c=>c.pid)]);
  const groups = new Set([...related].map(pid => table.get(pid)?.group));
  const holders: ProcessSnapshot['holders'][number][] = [];
  const readings = [];
  for (const row of table.values()) {
    const { pid, uid, command } = row, pin=pins.get(pid);
    check(pin && uid === snapshot.uid && pin.uid === uid && pin.boot === snapshot.boot && pin.birth && sha(pin.executable));
    const childBroker = brokers.some(b => b.pid === pid && b.clients.includes(owners.get(row.parent) ?? ''));
    check(!stopped.has(row.group) && (!related.has(row.parent) || childBroker || children.saved.some(c=>c.pid===pid)));
    const kind = parseProcessCandidates(`${pid} ${command}`)[0]?.kind;
    if (pin.role === 'owner') check(kind === 'pi' && owners.has(pid));
    else if (pin.role==='child') check(children.saved.some(c=>c.pid===pid && c.birth===pin.birth));
    else if (pin.role === 'broker') check(kind === 'broker' && brokers.some(b => b.pid === pid));
    else {
      check(!kind && !related.has(row.group) && !groups.has(row.group));
      check(pin.role === 'excluded' || pin.role === 'service' && snapshot.jobs.some(job => job.active && job.pid === pid && job.birth === pin.birth));
    }
    const before = structuredClone(await io.probe(pid));
    check(before && before.uid === uid && before.boot === pin.boot && before.birth === pin.birth && before.executable === pin.executable);
    if (pin.path !== undefined) check(pin.path === before.path);
    if (pin.role === 'owner' && before.path) {
      const owner = snapshot.rows.find(r => r.presence.pid === pid)?.process;
      check(owner?.kind === 'live' && owner.executable === before.path);
    }
    const fds = structuredClone(await io.descriptors(pid));
    for (const fd of fds) if (watched(fd, pin.role)) {
      check(pin.role === 'owner' || pin.role === 'service' || pin.role === 'broker' || pin.role==='child' && pin.child?.kind!=='herdr-events');
      holders.push({ pid, birth: before.birth, path: fd.path });
    }
    check(isDeepStrictEqual(before, await io.probe(pid)));
    readings.push({ pid, before, fds });
  }
  for (const holder of snapshot.holders) check(holders.some(item => isDeepStrictEqual(item, holder)));
  for (const pid of stopped) check(await io.probe(pid) === null);
  check(isDeepStrictEqual(data, await io.evidence(input)));
  check(isDeepStrictEqual(former, await io.former()));
  const final = await io.snapshot(site, saved);
  check(isDeepStrictEqual(prepared,await preparedWorker(site,input,saved,final,handoff)));
  checkLegacy(final, data, brokers,children.saved,prepared);
  check(isDeepStrictEqual(children,await descendants()));
  check(isDeepStrictEqual(stableSnapshot(snapshot), stableSnapshot(final)));
  for (const { pid, before, fds } of readings) {
    check(isDeepStrictEqual(fds, await io.descriptors(pid)) && isDeepStrictEqual(before, await io.probe(pid)));
  }
  if('authority' in input){
    const checked=new Map(data.pins.map(pin=>[pin.pid,pin]));
    await freshExclusions(site,input,table,checked,io);
    check(isDeepStrictEqual(pins,checked));
  }
  check(isDeepStrictEqual(table, parseWriterTable(await io.table())));
  const coverage = hash({ machine: site.machine, digest: 'authority' in input?input.authority:input.digest, former, saved, table: [...table.values()], readings, children:children.saved, data, owners: [...owners], brokers, holders });
  return { ...final, ...('authority' in input?{childPins:children.saved,children:children.observed}:{}), unknown: 0, unknownWriters: [], holders, brokers, coverage };
}

export async function observeLedgerWriters(site: Site, saved: readonly Session[], inventory: Basis, io: WriterIO,
    options:{busyOwners?:ReadonlySet<string>;preparing?:Preparing}={}): Promise<StrictSnapshot> {
  let snapshot: ProcessSnapshot;
  try { snapshot = structuredClone(await io.snapshot(site, saved)); }
  catch { throw Error('ledger-snapshot-unavailable'); }
  try { return await classify(site, saved, inventory, io, snapshot, new Set(options.busyOwners??[]),options.preparing); }
  catch (error) {
    if(error instanceof Error && brokerHold(error.message))throw error;
    return {
      ...snapshot, unknown: positive(snapshot.unknown) ? snapshot.unknown : 1,
      unknownWriters: [...snapshot.unknownWriters ?? [], { kind: 'ledger-writer-incomplete' }], brokers: [],
      coverage: hash({ machine: site.machine, boot: snapshot.boot, digest: 'authority' in inventory?inventory.authority:inventory.digest, complete: false })
    };
  }
}
