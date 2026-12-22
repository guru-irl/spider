import { checkedHubCut } from '@spider/db-core/roam/upgrade-evidence';
import type { At, Pin, Cut, PrepareVerb, WriteVerb, DbVerb, Driver, Hook, Migration } from './deploy-migration';
export type { At, Pin, Cut, PrepareVerb, WriteVerb, DbVerb, Driver, Hook, Migration } from './deploy-migration';
import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import { readAck, readBinding } from "@spider/db-core/roam/upgrade-state";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import type { Plan, Release as LedgerRelease, Sha, StoreAck, Cut as StoreCut, CheckedFile } from "@spider/db-core/roam/upgrade-contracts";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { requireMigrationRestarters, type RestarterCheck } from "./deploy-inhibit";
import { assertReleased, upgradePlan } from "./ledger-upgrade-sync";
import { verifyLocalUpgrade } from "./ledger-upgrade";
import type { Manifest } from "./ledger-upgrade-contracts";
import type { Digest, FleetRun, Home } from "./fleet-record";
import type { Provider, Session } from "./deploy-wire";
import type { Release } from "./deploy-release";
import type { Diagnostic } from "./contracts";
import { createLedgerPublication, type PublicationPorts } from "./deploy-ledger-publication";

/** Roots and results come from authenticated committed-unit evidence, not from receipts. */
export type ExpectedStore = {key:StoreKey;roots:readonly {root:string;result:Sha}[]};
/** File IDs bind the confirmed file identity without carrying remote paths. */
export type LedgerExpectations = {plan:Plan;generation:Sha;manifest:Sha;stores:readonly ExpectedStore[];sites:readonly {machine:MachineId;files:readonly Digest[]}[]};
export type LedgerReaders = {snapshot(read:()=>void):void;upgradePlan():Plan|undefined;generation():Sha|undefined;readAck(key:StoreKey,machine:MachineId):StoreAck|undefined;assertReleased(key:StoreKey,root:string):LedgerRelease};
export type SiteReadback = {machine:MachineId;generation:Sha;files:readonly {id:Digest;schema:number;generation:Sha}[];reader:{minSchema:number;maxSchema:number};localUpgradeHolds:number;doctor:readonly Pick<Diagnostic,"severity">[]};
export type ColdObservation = {census:CensusResult;restarters:RestarterCheck};
/** Each port must use fresh, authenticated run evidence. No live defaults are supplied. */
export type ReadyPorts = {
  confirmed(d:Driver):Promise<LedgerExpectations>;
  requireCommitted(d:Driver,expected:LedgerExpectations):Promise<void>;
  installed(d:Driver):Promise<readonly Pin[]>;
  verifyCohortInstall(d:Driver,installed:readonly Pin[]):Promise<void>;
  cold(d:Driver,machine:MachineId):Promise<ColdObservation>;
  activated?(d:Driver,installed:readonly Pin[]):Promise<boolean>;
  activateLoaders(d:Driver,installed:readonly Pin[]):Promise<void>;
  resumeServices(d:Driver):Promise<void>;
  verifyRestrictedServices(d:Driver):Promise<void>;
  health(d:Driver):Promise<void>;
  awaitSync(d:Driver):Promise<void>;
  readSite(d:Driver,machine:MachineId,expected:LedgerExpectations):Promise<SiteReadback>;
  withHub(d:Driver,expected:LedgerExpectations,verify:(readers:LedgerReaders)=>void):Promise<void>;
  verifyDelivery(d:Driver,store:ExpectedStore):Promise<void>;
};
export function bindReadyPublication(input:Omit<ReadyPorts,"verifyCohortInstall">,publication:PublicationPorts):ReadyPorts {
  return {...input,verifyCohortInstall:createLedgerPublication(publication).verifyCohortInstall};
}

export type VerifiedSuccessor = {session:string;owner:NonNullable<Home["owner"]>;boot:string};
export type RestartCheck = {run:FleetRun;machine:MachineId;target:string;sessions:readonly Session[];census:CensusResult;restarters:RestarterCheck;successors:readonly VerifiedSuccessor[];verifySuccessor(session:Session,successor:VerifiedSuccessor):Promise<void>;verifyControllerLast():Promise<void>};
export type FinalAdoptionCheck = Omit<RestartCheck,"target"|"verifyControllerLast"> & {verifyFinalSite():Promise<void>};
export type LedgerBindings = Pick<Migration,"preflight"|"fence"|"restoreShim"|"prepare"|"convert"> & {ready:ReadyPorts;preparation:ReadonlyMap<DbVerb,Provider>;repeat:ReadonlyMap<DbVerb,Provider>;apply:ReadonlyMap<DbVerb,Provider>};

function requireReady(value:unknown):asserts value {
  if (!value) throw Error("ledger-release-unproved");
}
const digest = (value:string):boolean => /^[a-f0-9]{64}$/.test(value);
const unique = <T>(values:readonly T[]):boolean => new Set(values).size === values.length;
const sameSet = <T>(left:readonly T[],right:readonly T[]):boolean => {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return set.size === left.length && unique(right) && right.every(value=>set.has(value));
};

function checkPlan(expected:LedgerExpectations):void {
  const sites = expected.sites.map(site=>site.machine);
  requireReady(sites.length > 0 && unique(sites) && sites.includes(expected.plan.hub));
  requireReady(digest(expected.plan.digest) && digest(expected.generation) && digest(expected.manifest));
  requireReady(expected.stores.length > 0 && unique(expected.stores.map(store=>store.key)));
  requireReady(sameSet(expected.stores.map(store=>store.key),[...new Set(expected.plan.holders.map(holder=>holder.key))]));
  requireReady(unique(expected.plan.holders.map(holder=>JSON.stringify([holder.key,holder.machine]))));
  for (const store of expected.stores) {
    const holders = expected.plan.holders.filter(holder=>holder.key === store.key);
    requireReady(holders.some(holder=>holder.machine === expected.plan.hub) && holders.every(holder=>sites.includes(holder.machine)));
    requireReady(unique(store.roots.map(root=>root.root)) && store.roots.every(root=>root.root.length > 0 && digest(root.result)));
  }
}

function checkExpectations(d:Driver, expected:LedgerExpectations):void {
  requireReady(d.cut.id === "ledger-v15" && d.cut.mode === "apply" && d.sites.length > 0);
  requireReady(sameSet(d.sites,d.run.spec.machines) && expected.plan.hub === d.run.spec.hub && d.sites.includes(expected.plan.hub));
  requireReady(unique(d.run.spec.homes.map(home=>home.sessionId)) &&
    d.run.spec.homes.every(home=>d.sites.includes(home.machine) && home.owner !== null));
  requireReady(sameSet(d.sites,expected.sites.map(site=>site.machine)));
  for (const site of expected.sites) requireReady(site.files.length > 0 && unique(site.files) && site.files.every(digest));
  checkPlan(expected);
}

/** The caller runs this at the hub against a single read-only SQLite snapshot. */
export function verifyLedgerReleases(expected:LedgerExpectations,readers:LedgerReaders):void {
  checkPlan(expected);
  let verified = false;
  readers.snapshot(()=>{
    requireReady(!verified && isDeepStrictEqual(readers.upgradePlan(),expected.plan) && readers.generation() === expected.generation);
    for (const store of expected.stores) {
      for (const holder of expected.plan.holders.filter(item=>item.key === store.key)) {
        const ack = readers.readAck(store.key,holder.machine);
        requireReady(ack && ack.manifest === expected.manifest && ack.generation === expected.generation &&
          isDeepStrictEqual(ack.receiver,{kind:"present",instance:holder.instance,store:{machineId:holder.machine,storeKey:holder.key,stream:holder.stream}}));
        requireReady(sameSet(ack.entries.map(entry=>entry.root),store.roots.map(root=>root.root)));
        const entries = new Map(ack.entries.map(entry=>[entry.root,entry]));
        for (const root of store.roots) {
          const entry = entries.get(root.root);
          requireReady(entry?.kind === "verified" && entry.result === root.result);
        }
      }
      for (const root of store.roots) {
        const release = readers.assertReleased(store.key,root.root);
        requireReady(release.root === root.root && release.result === root.result && release.generation === expected.generation);
      }
    }
    verified = true;
  });
  requireReady(verified);
}

type StorePrefixes = { hub: StoreCut; homes: readonly StoreCut[] };
export type HubCuts = ReadonlyMap<StoreKey, StorePrefixes>;
export function confirmedHomePrefixes(key: StoreKey, roots: CheckedFile['roots']): StoreCut[] {
  const homes = new Map<MachineId, StoreCut>();
  for (const root of roots) {
    requireReady(root.kind !== "native" && root.home.key === key);
    const prior = homes.get(root.home.machine);
    requireReady(!prior || isDeepStrictEqual(prior, root.home));
    homes.set(root.home.machine, root.home);
  }
  return [...homes.values()].sort((a, b) => a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0);
}

export function confirmedHubCuts(files: readonly CheckedFile[], hub: MachineId): HubCuts {
  const cuts = new Map<StoreKey, StorePrefixes>();
  for (const file of files) if (file.machine === hub) {
    const cut = checkedHubCut(file, hub);
    requireReady(!cuts.has(cut.key));
    cuts.set(cut.key, { hub: cut, homes: confirmedHomePrefixes(cut.key, file.roots) });
  }
  return cuts;
}

/** The hub receives each original home stream once. A box receives only
 * the hub stream, even for an empty store or its own original home. */
export function readLedgerAck(db: Db, key: StoreKey, machine: MachineId, cuts: HubCuts): StoreAck | undefined {
  const expected = cuts.get(key), ack = readAck(db, key, machine);
  if (!expected || expected.hub.key !== key || ack && !isDeepStrictEqual(ack.cuts,
      machine === expected.hub.machine ? expected.homes : [expected.hub])) throw Error("ledger-ack-cut");
  return ack;
}

/** Real readback; this adapter neither starts sync nor opens a remote path. */
export function ledgerReaders(db:Db,cuts:HubCuts):LedgerReaders {
  return {
    snapshot:read=>{db.raw.transaction(read).deferred();},
    upgradePlan:()=>upgradePlan(db),
    generation:()=>readBinding(db)?.generation,
    readAck:(key,machine)=>readLedgerAck(db,key,machine,cuts),
    assertReleased:(key,root)=>assertReleased(db,key,root),
  };
}

export function localLedgerHolds(db:Db,manifest:Manifest):number {
  return verifyLocalUpgrade(db,manifest).length;
}

function checkSite(expected:LedgerExpectations,site:SiteReadback,machine:MachineId):void {
  const wanted = expected.sites.find(row=>row.machine === machine);
  requireReady(wanted && site.machine === machine && site.generation === expected.generation);
  requireReady(sameSet(wanted.files,site.files.map(file=>file.id)) &&
    site.files.every(file=>file.schema === 15 && file.generation === expected.generation));
  requireReady(Number.isSafeInteger(site.reader.minSchema) && Number.isSafeInteger(site.reader.maxSchema) &&
    site.reader.minSchema <= 15 && site.reader.maxSchema >= 15 && site.reader.minSchema <= site.reader.maxSchema);
  requireReady(site.localUpgradeHolds === 0 && site.doctor.every(item=>item.severity !== "block"));
}

/** No port has a production default: the join must bind each authenticated action. */
export async function ledgerReady(d:Driver,p?:ReadyPorts):Promise<void> {
  requireReady(d.cut.id === "ledger-v15" && d.cut.mode === "apply" && p);
  const step = async <T>(fn:()=>Promise<T>):Promise<T> => {
    await d.check();
    const value = await fn();
    await d.check();
    return value;
  };
  const expected = await step(()=>p.confirmed(d));
  checkExpectations(d,expected);
  await step(()=>p.requireCommitted(d,expected));
  const installed = await step(()=>p.installed(d));
  requireReady(sameSet(d.sites,installed.map(pin=>pin.machine)));
  // A resumed ready boundary can already have restricted writers. Only the
  // durable all-site activation grant can replace the original cold barrier.
  if(!p.activated || !await step(()=>p.activated!(d,installed))){
    await step(()=>p.verifyCohortInstall(d,installed));
    for (const machine of d.sites) {
      const cold = await step(()=>p.cold(d,machine));
      requireMigrationQuiet(cold.census);
      requireMigrationRestarters(cold.restarters);
      const saved = d.run.spec.homes.filter(home=>home.machine === machine);
      requireReady(sameSet(saved.map(home=>home.sessionId),cold.census.homes.map(home=>home.sessionId)) &&
        sameSet(saved.map(home=>home.sessionId),cold.census.turns.map(turn=>turn.session)));
      for (const prior of saved) {
        const home = cold.census.homes.find(item=>item.sessionId === prior.sessionId)!;
        const turn = cold.census.turns.find(item=>item.session === prior.sessionId)!;
        requireReady(home.machine === machine && home.epoch === prior.epoch && home.role === prior.role &&
          turn.state === "stopped" && isDeepStrictEqual(turn.owner,prior.owner));
      }
    }
    await step(()=>p.activateLoaders(d,installed));
  }
  await step(()=>p.resumeServices(d));
  await step(()=>p.verifyRestrictedServices(d));
  await step(()=>p.health(d));
  await step(()=>p.awaitSync(d));
  for (const machine of d.sites) checkSite(expected,await step(()=>p.readSite(d,machine,expected)),machine);
  let verified = false;
  await step(()=>p.withHub(d,expected,readers=>{
    requireReady(!verified);
    verifyLedgerReleases(expected,readers);
    verified = true;
  }));
  requireReady(verified);
  for (const store of expected.stores) await step(()=>p.verifyDelivery(d,store));
  await d.check();
}

function requireApprovedRoster(run:FleetRun,machine:MachineId,sessions:readonly Session[]):void {
  requireReady(unique(run.spec.machines) && run.spec.machines.includes(machine) && unique(run.spec.homes.map(home=>home.sessionId)));
  const expected = run.spec.homes.filter(home=>home.machine === machine);
  requireReady(sameSet(expected.map(home=>home.sessionId),sessions.map(session=>session.home.sessionId)));
  for (const session of sessions) {
    const home = expected.find(item=>item.sessionId === session.home.sessionId);
    requireReady(isDeepStrictEqual(home,session.home));
  }
}

/** Check a fresh full census without hiding already verified successors. */
export async function requireRestartReadiness(input:RestartCheck):Promise<void> {
  const {sessions,census,restarters,successors,target} = input;
  requireApprovedRoster(input.run,input.machine,sessions);
  requireMigrationRestarters(restarters);
  requireReady(census.strictness === "migration" && census.valid && census.unknown === 0);
  requireReady(sessions.length > 0 && unique(sessions.map(s=>s.home.sessionId)) &&
    sameSet(sessions.map(s=>s.home.sessionId),census.homes.map(home=>home.sessionId)) &&
    sameSet(sessions.map(s=>s.home.sessionId),census.turns.map(turn=>turn.session)));
  requireReady(unique(successors.map(item=>item.session)) && sessions.some(s=>s.home.sessionId === target) &&
    !successors.some(item=>item.session === target) && census.busy.every(item=>successors.some(live=>live.session === item.session)));
  if (!successors.length) requireMigrationQuiet(census);
  for (const session of sessions) {
    const id = session.home.sessionId;
    const home = census.homes.find(item=>item.sessionId === id)!;
    const turn = census.turns.find(item=>item.session === id)!;
    const live = successors.find(item=>item.session === id);
    requireReady(home.machine === session.home.machine && home.epoch === session.home.epoch && home.role === session.home.role);
    if (!live) {
      requireReady(home.owner === null && turn.state === "stopped" && turn.boot === session.boot &&
        isDeepStrictEqual(turn.owner,session.home.owner) && !census.busy.some(item=>item.session === id));
    } else {
      requireReady(session.home.owner && live.owner.birth !== session.home.owner.birth && isDeepStrictEqual(home.owner,live.owner) &&
        isDeepStrictEqual(turn.owner,live.owner) && turn.boot === live.boot && (turn.state === "idle" || turn.state === "busy"));
      await input.verifySuccessor(session,live);
    }
  }
  requireReady(successors.every(item=>sessions.some(session=>session.home.sessionId === item.session)));
  if (sessions.find(session=>session.home.sessionId === target)?.home.role === "controller") {
    requireReady(sessions.every(session=>session.home.sessionId === target || successors.some(item=>item.session === session.home.sessionId)));
    await input.verifyControllerLast();
  }
}

export async function requireFinalAdoption(input:FinalAdoptionCheck):Promise<void> {
  const {sessions,census,restarters,successors} = input;
  requireApprovedRoster(input.run,input.machine,sessions);
  requireMigrationRestarters(restarters);
  requireReady(census.strictness === "migration" && census.valid && census.unknown === 0);
  const ids = sessions.map(session=>session.home.sessionId);
  requireReady(sameSet(ids,census.homes.map(home=>home.sessionId)) &&
    sameSet(ids,census.turns.map(turn=>turn.session)) && sameSet(ids,successors.map(item=>item.session)) &&
    census.busy.every(item=>successors.some(live=>live.session === item.session)));
  for (const session of sessions) {
    const id = session.home.sessionId;
    const home = census.homes.find(item=>item.sessionId === id)!;
    const turn = census.turns.find(item=>item.session === id)!;
    const live = successors.find(item=>item.session === id)!;
    requireReady(home.machine === session.home.machine && home.epoch === session.home.epoch && home.role === session.home.role &&
      session.home.owner && live.owner.birth !== session.home.owner.birth && isDeepStrictEqual(home.owner,live.owner) &&
      isDeepStrictEqual(turn.owner,live.owner) && turn.boot === live.boot &&
      (turn.state === "idle" || turn.state === "busy"));
    await input.verifySuccessor(session,live);
  }
  await input.verifyFinalSite();
}

const preparationVerbs:readonly DbVerb[] = ["db:settle","db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan"];
const repeatVerbs:readonly DbVerb[] = ["db:distribute","db:repeat","db:preflight"];
const applyVerbs:readonly DbVerb[] = ["db:apply","db:export","db:proof","db:committed"];
const allVerbs = [...preparationVerbs,...repeatVerbs,...applyVerbs];

function checkProviders(map:ReadonlyMap<DbVerb,Provider>,verbs:readonly DbVerb[]):void {
  requireReady(sameSet([...map.keys()],verbs));
  for (const provider of map.values()) requireReady(typeof provider.act === "function" && typeof provider.observe === "function");
}

export function createLedgerMigration(bindings:LedgerBindings):Migration {
  checkProviders(bindings.preparation,preparationVerbs);
  checkProviders(bindings.repeat,repeatVerbs);
  checkProviders(bindings.apply,applyVerbs);
  requireReady(typeof bindings.preflight === "function" && typeof bindings.fence === "function" &&
    typeof bindings.restoreShim === "function" && typeof bindings.prepare === "function" && typeof bindings.convert === "function");
  const p = bindings.ready;
  requireReady(p && typeof p.confirmed === "function" && typeof p.requireCommitted === "function" && typeof p.installed === "function" &&
    typeof p.verifyCohortInstall === "function" && typeof p.cold === "function" &&
    typeof p.activateLoaders === "function" && typeof p.resumeServices === "function" && typeof p.verifyRestrictedServices === "function" && typeof p.health === "function" && typeof p.awaitSync === "function" &&
    typeof p.readSite === "function" && typeof p.withHub === "function" && typeof p.verifyDelivery === "function");
  const providers = new Map<DbVerb,Provider>([...bindings.preparation,...bindings.repeat,...bindings.apply]);
  return {id:"ledger-v15",preflight:bindings.preflight,fence:bindings.fence,restoreShim:bindings.restoreShim,
    prepare:bindings.prepare,async convert(d,plan) {
      requireReady(d.cut.id === "ledger-v15" && d.cut.mode === "apply");
      await bindings.convert(d,plan);
    },ready:d=>ledgerReady(d,p),providers};
}

export function migrationProviders(m:Migration):ReadonlyMap<DbVerb,Provider> {
  requireReady(m.id === "ledger-v15");
  checkProviders(m.providers,allVerbs);
  return new Map(m.providers);
}
