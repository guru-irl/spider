import type { At, Ref, Pin, Cut, DbVerb, Driver } from './deploy-migration';
export type { At, Ref, Pin, Cut, DbVerb, Driver } from './deploy-migration';
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Digest } from "./fleet-record";
import type { Artifact, Check, Request, Site } from "./deploy-wire";
import { requireMigrationRestarters, type PinnedCoreRoute, type RestarterCheck } from "./deploy-inhibit";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { publishedInertRecord, type PublicationRecordBinding } from "./deploy-publication-record";

export type BeforePublish = (site:Site,prior:Artifact,from:At,journal:Ref,route:PinnedCoreRoute,at:At)=>Promise<void>;
export type LegacyPublication = {prior(site:Site,q:Request):Promise<{tree:Ref;sha:Digest;path:string}>;inert(site:Site,q:Request):Promise<{bytes:Buffer;sha256:Digest;successor:Ref}>;beforePublish:BeforePublish};
export type LegacyEvidence = {run:string;machine:MachineId;attempt:string;schema:14;build:Digest;prior:{tree:Ref;sha:Digest;path:string};inert:{bytes:Buffer;sha256:Digest;successor:Ref}};
export type ColdRead = {census:CensusResult;restarters:RestarterCheck};
export type InstalledReadback = {machine:MachineId;shimSha256:Digest;checks:{modes:Check;node:Check;native:Check;settings:Check;pointer:Check;binding:Check;replacements:Check;publishedRecord:Check}};
export type InstallHistory = {completed:readonly Pin[];unresolved:readonly MachineId[]};
// All ports authenticate their inputs and origins. No production defaults are supplied.
// committed verifies the approved cut and completed conversion against the run.
// installReady verifies every committed unit and the fresh cohort-wide install gate.
// legacy authenticates the v14 tree, inert bytes and separate approved successor.
// verifyPrior checks the tree at its current or journalled previous location.
// switchCold binds the supplied journal and route to fresh stopped and inactive evidence.
// installHistory includes every unresolved action and every independently observed install.
// siteRole and installContext bind the enrolled cohort and the saved request.
// publicationBinding authenticates the exact saved install path and release pins.
// installed combines a fresh independent installed-path observation with verified
// publication-record and replacements artifacts, including their origin and hashes.
export type PublicationPorts = {
  committed(site:Site,q:Request,cut:Cut):Promise<Check>;
  installReady(d:Driver):Promise<Check>;
  legacy(site:Site,q:Request,cut:Cut):Promise<LegacyEvidence|null>;
  verifyPrior(site:Site,q:Request,prior:LegacyEvidence["prior"]):Promise<void>;
  readShim(site:Site,q:Request):Promise<Buffer>;
  switchCold:BeforePublishCold;
  installHistory(d:Driver):Promise<InstallHistory>;
  siteRole(d:Driver,machine:MachineId):Promise<Site["role"]>;
  installContext(d:Driver,pin:Pin):Promise<{site:Site;q:Request}>;
  installCold(d:Driver,pin:Pin):Promise<ColdRead>;
  publicationBinding(d:Driver,pin:Pin):Promise<PublicationRecordBinding>;
  /** Run publishedBoxRecord at the pinned box, independently of installed(). */
  boxRecord?(site:Site,q:Request,binding:PublicationRecordBinding):Promise<{sha:string;manifestSha256:string;path:string}>;
  installed(d:Driver,pin:Pin,inertSha256:Digest):Promise<InstalledReadback>;
};
export type BeforePublishCold = (site:Site,prior:Artifact,from:At,journal:Ref,route:PinnedCoreRoute,at:At)=>Promise<ColdRead>;
const digest = (v:string):boolean => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function requireValid(value:unknown):asserts value {
  if (!value) throw Error("publication-unverified");
}
function validRef(ref:Ref,run:string):boolean {
  return !!ref && !!ref.artifact && typeof ref.artifact.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(ref.artifact.name) &&
    digest(ref.artifact.sha256) && Number.isSafeInteger(ref.artifact.bytes) && ref.artifact.bytes >= 0 && !!ref.from && ref.from.run === run &&
    digest(ref.from.action) && typeof ref.from.slot === "string" && /^(?:in|inputs|act|observe-[a-f0-9]{32})$/.test(ref.from.slot);
}
function samePin(a:Pin,b:Pin):boolean {return a.machine === b.machine && isDeepStrictEqual(a.ref,b.ref);}
function requireCold(read:ColdRead):void {
  requireMigrationQuiet(read.census);
  requireMigrationRestarters(read.restarters);
}
function copyEvidence(value:LegacyEvidence):LegacyEvidence {
  return {...value,prior:structuredClone(value.prior),inert:{...value.inert,bytes:Buffer.from(value.inert.bytes),successor:structuredClone(value.inert.successor)}};
}

export function createLedgerPublication(p:PublicationPorts):{ledgerPublication(site:Site,q:Request,cut:Cut):Promise<LegacyPublication>;requireNextInstall(d:Driver,target:MachineId):Promise<void>;verifyCohortInstall(d:Driver,installed:readonly Pin[]):Promise<void>} {
  const boxRecord = p.boxRecord;
  if (typeof boxRecord !== "function") throw Error("boxRecord-missing");
  const readBoxRecord:NonNullable<PublicationPorts['boxRecord']> = boxRecord;
  async function ledgerPublication(site:Site,q:Request,cut:Cut):Promise<LegacyPublication> {
    const boundSite = structuredClone(site), request = structuredClone(q), migration = structuredClone(cut);
    requireValid(migration.id === "ledger-v15" && migration.mode === "apply" && request.role === "act" && request.step === "install" && request.verb === "install" &&
      request.target === boundSite.machine && Object.hasOwn(migration.old,boundSite.machine) && digest(migration.old[boundSite.machine]));
    async function evidence():Promise<LegacyEvidence> {
      requireValid((await p.committed(boundSite,request,migration)).ok === true);
      const value = await p.legacy(boundSite,request,migration);
      requireValid(value && value.run === request.run && value.machine === boundSite.machine && value.attempt === migration.attempt &&
        value.schema === 14 && value.build === migration.old[boundSite.machine] && value.prior && digest(value.prior.sha) &&
        typeof value.prior.path === "string" && isAbsolute(value.prior.path) && resolve(value.prior.path) === value.prior.path && !/[\x00-\x1f\x7f]/.test(value.prior.path) &&
        validRef(value.prior.tree,request.run) && value.inert && Buffer.isBuffer(value.inert.bytes) && digest(value.inert.sha256) &&
        createHash("sha256").update(value.inert.bytes).digest("hex") === value.inert.sha256 && validRef(value.inert.successor,request.run) &&
        !isDeepStrictEqual(value.inert.successor,value.prior.tree));
      return copyEvidence(value);
    }
    const initial = await evidence();
    async function pinned():Promise<LegacyEvidence> {
      const current = await evidence();
      requireValid(isDeepStrictEqual(current,initial));
      return current;
    }
    function bound(actual:Site,actualRequest:Request):void {
      requireValid(isDeepStrictEqual(actual,boundSite) && isDeepStrictEqual(actualRequest,request));
    }
    return {
      async prior(actual,actualRequest) {
        bound(actual,actualRequest);
        return (await pinned()).prior;
      },
      async inert(actual,actualRequest) {
        bound(actual,actualRequest);
        return (await pinned()).inert;
      },
      async beforePublish(actual,prior,from,journal,route,at) {
        requireValid(isDeepStrictEqual(actual,boundSite) && at.run === request.run && at.action === request.action && at.slot === "act");
        const value = await pinned();
        await p.verifyPrior(boundSite,request,value.prior);
        requireCold(await p.switchCold(boundSite,prior,from,journal,route,at));
        const actualShim = await p.readShim(boundSite,request);
        requireValid(Buffer.isBuffer(actualShim) && actualShim.equals(value.inert.bytes));
      },
    };
  }
  async function verifyCohortInstall(d:Driver,installed:readonly Pin[]):Promise<void> {
    requireValid(d.cut.id === "ledger-v15" && d.cut.mode === "apply" && d.sites.length > 0 && new Set(d.sites).size === d.sites.length &&
      installed.length === d.sites.length && new Set(installed.map(pin => pin.machine)).size === installed.length &&
      installed.every(pin => d.sites.includes(pin.machine)));
    await d.check();
    requireValid((await p.installReady(d)).ok === true);
    const history = await p.installHistory(d), order = history.completed;
    requireValid(history.unresolved.length === 0 && order.length === installed.length && new Set(order.map(pin => pin.machine)).size === order.length &&
      order.every(pin => installed.some(candidate => samePin(pin,candidate))));
    const contexts = await Promise.all(order.map(async pin => ({pin,...await p.installContext(d,pin)})));
    const roles = await Promise.all(contexts.map(row => p.siteRole(d,row.pin.machine)));
    requireValid(contexts.every((row,index) => row.site.role === roles[index]));
    requireValid(contexts.length > 0 && contexts.at(-1)?.site.role === "hub" && contexts.slice(0,-1).every(row => row.site.role === "box") &&
      contexts.every(row => row.site.machine === row.pin.machine && row.q.target === row.pin.machine && row.q.action === row.pin.ref.from.action &&
        validRef(row.pin.ref,row.q.run) && row.pin.ref.from.slot === "act") && new Set(contexts.map(row => row.q.run)).size === 1);
    for (let pass = 0; pass < 2; pass++) {
      for (const {pin,site,q} of contexts) {
        await d.check();
        const legacy = await ledgerPublication(site,q,d.cut), shim = await legacy.inert(site,q);
        requireCold(await p.installCold(d,pin));
        const binding = await p.publicationBinding(d,pin);
        if (site.role === "hub") await publishedInertRecord(site,q,legacy,binding);
        else {
          const saved=await readBoxRecord(site,q,structuredClone(binding));
          requireValid(saved.sha===binding.archiveSha256 && saved.manifestSha256===binding.manifestSha256 &&
            saved.path===resolve(binding.packageDir,"../../..",".spider-deploy/published.json"));
        }
        const readback = await p.installed(d,pin,shim.sha256);
        requireValid(readback && readback.machine === pin.machine && readback.shimSha256 === shim.sha256 && readback.checks &&
          [readback.checks.modes,readback.checks.node,readback.checks.native,readback.checks.settings,readback.checks.pointer,
            readback.checks.binding,readback.checks.replacements,readback.checks.publishedRecord].every(check => check && check.ok === true));
        const actualShim = await p.readShim(site,q);
        requireValid(Buffer.isBuffer(actualShim) && actualShim.equals(shim.bytes));
      }
    }
    requireValid((await p.installReady(d)).ok === true);
    await d.check();
  }
  async function requireNextInstall(d:Driver,target:MachineId):Promise<void> {
    requireValid(d.cut.id === "ledger-v15" && d.cut.mode === "apply" && d.sites.length > 0 &&
      new Set(d.sites).size === d.sites.length && d.sites.includes(target));
    await d.check();
    requireValid((await p.installReady(d)).ok === true);
    const roles = new Map(await Promise.all(d.sites.map(async machine => [machine,await p.siteRole(d,machine)] as const)));
    requireValid([...roles.values()].every(role => role === "box" || role === "hub") &&
      [...roles.values()].filter(role => role === "hub").length === 1);
    const history = await p.installHistory(d), completed = history.completed;
    requireValid(history.unresolved.length === 0 && completed.length < d.sites.length &&
      new Set(completed.map(pin => pin.machine)).size === completed.length &&
      completed.every(pin => roles.get(pin.machine) === "box" && pin.machine !== target));
    for (const pin of completed) {
      const {site,q} = await p.installContext(d,pin);
      requireValid(site.machine === pin.machine && site.role === "box" && q.target === pin.machine && q.role === "act" &&
        q.step === "install" && q.verb === "install" && q.action === pin.ref.from.action && validRef(pin.ref,q.run) && pin.ref.from.slot === "act");
    }
    if (roles.get(target) === "hub") requireValid(completed.length === d.sites.length-1);
    requireValid((await p.installReady(d)).ok === true);
    await d.check();
  }
  return {ledgerPublication,requireNextInstall,verifyCohortInstall};
}
