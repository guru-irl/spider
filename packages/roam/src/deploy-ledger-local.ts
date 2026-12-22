import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { HomeProof } from "@spider/db-core/roam/upgrade-contracts";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import { requireMigrationRestarters, type InhibitionJournal, type RestarterCheck } from "./deploy-inhibit";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { artifactPath, canonicalJson, type Site, type Artifact, type Stage } from "./deploy-wire";
import type { Manifest } from "./ledger-upgrade-contracts";
import type { LedgerPlan } from "./deploy-ledger-plan";
import { homeProofKey, orderLedger, type Unit } from "./deploy-ledger-order";
export type { LedgerPlan } from "./deploy-ledger-plan";
export type { Unit } from "./deploy-ledger-order";
import { coldVersion, confirmedManifest, localFileStatus, preflightPlan, selectLocalUnit, upgradeLocalPass } from "./ledger-upgrade";
import { confirmUpgrade } from "./ledger-upgrade-check";

type At = Stage["manifest"]["from"];
export type LocalCut = {site:Site;plan:LedgerPlan;proof?:InhibitionJournal;at:At};
export type LocalPorts = {
  /** Materialize the exact producer-bound artifacts through the deployment driver. */
  materialize(site:Site,plan:LedgerPlan):Promise<{manifest:string;plan:string}>;
  priorHomes?:readonly HomeProof[];
  order(manifest:Manifest,confirm:string):readonly Unit[];
  /** Reopen the recorded proof for an already committed sibling, never the selected write. */
  committedProof?(cut:LocalCut,unit:Unit):Promise<InhibitionJournal>;
  /** Authenticate the exact prerequisite exports and their producer actions. */
  proof(site:Site,ref:InhibitionJournal,unit:Unit|undefined,requires:readonly Unit[]):Promise<{
    homes:readonly HomeProof[];completed:readonly string[];
  }>;
  cold(site:Site,at:At):Promise<{census:CensusResult;restarters:RestarterCheck}>;
};

function pinned(path:string, ref:Artifact):void {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path ||
      !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > 256 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(ref.sha256)) {
    throw new Error("Invalid plan artifact");
  }
  const link = lstatSync(path,{bigint:true});
  if (!link.isFile() || link.nlink !== 1n || link.size !== BigInt(ref.bytes) ||
      typeof process.getuid === "function" && link.uid !== BigInt(process.getuid()) ||
      process.platform !== "win32" && (link.mode & 0o077n) !== 0n) throw new Error("Unsafe plan artifact");
  const fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd,{bigint:true});
    if (before.dev !== link.dev || before.ino !== link.ino) throw new Error("Changed plan artifact");
    const hash = createHash("sha256"), block = Buffer.allocUnsafe(128 * 1024);
    let size = 0;
    for (;;) {
      const n = readSync(fd,block,0,block.length,null);
      if (!n) break;
      size += n;
      if (size > ref.bytes) throw new Error("Changed plan artifact");
      hash.update(block.subarray(0,n));
    }
    const after = fstatSync(fd,{bigint:true}), named = lstatSync(path,{bigint:true});
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || named.dev !== before.dev || named.ino !== before.ino ||
        size !== ref.bytes || hash.digest("hex") !== ref.sha256) {
      throw new Error("Changed plan artifact");
    }
  } finally { closeSync(fd); }
}

function publish(c:LocalCut, value:unknown):Artifact {
  const bytes = Buffer.from(canonicalJson(value));
  if (bytes.length > 1024 * 1024) throw new Error("Local evidence is too large");
  const name = `local-${randomBytes(8).toString("hex")}.json`;
  const path = artifactPath(c.site,c.at.run,c.at.action,c.at.slot,name);
  const fd = openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { writeFileSync(fd,bytes); fsyncSync(fd); } finally { closeSync(fd); }
  const dir = openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(dir); } finally { closeSync(dir); }
  const artifact = {name,sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length};
  pinned(path,artifact);
  return artifact;
}

export function createOrderedLocal(ports:Omit<LocalPorts,"order">):ReturnType<typeof createLocal> {
  return createLocal({...ports,order:orderLedger});
}

export function createLocal(ports:LocalPorts): {
  checkLocal(c:LocalCut,u?:Unit):Promise<Artifact>;
  applyUnit(c:LocalCut,u:Unit):Promise<Artifact>;
  observeUnit(c:LocalCut,u:Unit):Promise<Artifact>;
} {
  const committedProof = ports.committedProof;
  if (typeof committedProof !== "function") throw Error("committedProof-missing");
  const readCommittedProof:NonNullable<LocalPorts['committedProof']> = committedProof;
  async function requireCold(c:LocalCut) {
    const quiet = await ports.cold(c.site,c.at);
    requireMigrationQuiet(quiet.census);
    requireMigrationRestarters(quiet.restarters);
  }
  async function bind(c:LocalCut,u?:Unit,observing = false) {
    await requireCold(c);
    const paths = await ports.materialize(c.site,c.plan);
    pinned(paths.manifest,c.plan.manifest); pinned(paths.plan,c.plan.plan);
    const manifest = confirmedManifest(paths.manifest,paths.plan), plan = manifest.evidence!.plan;
    if (manifest.cohort !== c.plan.cohort || evidenceDigest(plan) !== c.plan.confirm ||
        plan.releaseDigest !== c.plan.release || plan.limit !== c.plan.limit) throw new Error("Changed confirmed plan");
    const ordered = ports.order(manifest,c.plan.confirm);
    const chosen = u && ordered.find(unit => unit.id === u.id);
    if (u && (!chosen || canonicalJson(chosen) !== canonicalJson(u) || chosen.machine !== c.site.machine)) throw new Error("Unplanned unit");
    const requires = chosen ? chosen.requires.map(id => {
      const predecessor = ordered.find(unit => unit.id === id);
      if (!predecessor) throw new Error("Missing prerequisite");
      return predecessor;
    }) : [];
    if (requires.length && !c.proof && !observing) throw new Error("Missing prerequisite evidence");
    const proof = c.proof ? await ports.proof(c.site,c.proof,chosen,requires) : {homes:[],completed:[]};
    if (c.proof && (new Set(proof.completed).size !== proof.completed.length || proof.completed.length !== requires.length ||
        requires.some(required => !proof.completed.includes(required.id)))) throw new Error("Incorrect prerequisite evidence");
    const checked = confirmUpgrade(manifest,c.plan.cohort,c.plan.confirm,proof.homes).files;
    if (chosen && c.proof && canonicalJson(proof.homes.map(home => homeProofKey(checked,home)).sort()) !== canonicalJson([...chosen.proofs].sort())) {
      throw new Error("Incorrect home proof evidence");
    }
    const machines = new Set(checked.map(file => file.machine));
    for (const machine of machines) {
      const files = checked.filter(file => file.machine === machine);
      const units = ordered.filter(unit => unit.machine === machine);
      if (!units.length) throw new Error("Missing cohort unit");
      for (const unit of units) selectLocalUnit(files,unit,ordered);
    }
    if (ordered.some(unit => !machines.has(unit.machine))) throw new Error("Unexpected cohort unit");
    const homes=new Map<string,HomeProof>();
    for(const home of [...ports.priorHomes??[],...proof.homes]) {
      const key=homeProofKey(checked,home),prior=homes.get(key);
      if (prior && canonicalJson(prior)!==canonicalJson(home)) throw Error('ledger-home-conflict');
      homes.set(key,home);
    }
    const files = checked.filter(file => file.machine === c.site.machine);
    if (!files.length || files.some(file => file.globalRoot !== c.site.root)) throw new Error("Wrong local machine");
    const selected = chosen ? selectLocalUnit(files,chosen,ordered) : files;
    // Preflight verifies every committed file. Authenticate sibling proofs
    // separately so none can authorize the selected unit's writes.
    for (const unit of ordered) {
      if (unit.machine!==c.site.machine || unit===chosen || !unit.proofs.length ||
          !unit.files.some(path=>coldVersion(path)===15) || unit.proofs.every(key=>homes.has(key))) continue;
      const ref=await readCommittedProof(c,unit);
      const dependencies=ordered.filter(other=>unit.requires.includes(other.id));
      const previous=await ports.proof(c.site,ref,unit,dependencies);
      if (dependencies.length!==unit.requires.length || canonicalJson([...previous.completed].sort())!==canonicalJson([...unit.requires].sort()) ||
          canonicalJson(previous.homes.map(home=>homeProofKey(checked,home)).sort())!==canonicalJson([...unit.proofs].sort()))
        throw Error("Incorrect committed prerequisite evidence");
      for (const home of previous.homes) {
        const key=homeProofKey(checked,home);
        if (homes.has(key) && canonicalJson(homes.get(key))!==canonicalJson(home)) throw Error("Conflicting home proof");
        homes.set(key,home);
      }
    }
    pinned(paths.manifest,c.plan.manifest); pinned(paths.plan,c.plan.plan);
    return {paths,manifest,plan,ordered,homes:[...homes.values()],requires,chosen,selected,observing};
  }
  function preflight(c:LocalCut, state:Awaited<ReturnType<typeof bind>>) {
    const {paths,manifest,plan,homes,ordered,chosen,requires} = state;
    const local = preflightPlan(paths.manifest,manifest,c.plan.cohort,c.plan.confirm,homes,c.site.root,true);
    if (local.machine !== c.site.machine) throw new Error("Wrong local machine");
    const selected = chosen ? selectLocalUnit(local.localFiles,chosen,ordered) : local.localFiles;
    for (const previous of requires.filter(unit => !state.observing && unit.machine === c.site.machine)) {
      const requiredFiles = selectLocalUnit(local.localFiles,previous,ordered);
      if (requiredFiles.some(file => localFileStatus(file,plan.hub,local.localContext,local.format) !== "committed")) {
        throw new Error("Local prerequisite is not committed");
      }
    }
    pinned(paths.manifest,c.plan.manifest); pinned(paths.plan,c.plan.plan);
    return {...state,local,selected};
  }
  function evidence(c:LocalCut, state:ReturnType<typeof preflight>) {
    const files = state.selected.map(file => {
      const status = localFileStatus(file,state.plan.hub,state.local.localContext,state.local.format);
      return {path:file.inventory.file.path,
        status:state.observing && state.requires.length && !c.proof && status === "committed" ? "unknown" : status};
    });
    return publish(c,{version:1,machine:c.site.machine,plan:c.plan.confirm,unit:state.chosen?.id ?? null,files});
  }
  return {
    async checkLocal(c,u) { return evidence(c,preflight(c,await bind(c,u))); },
    async applyUnit(c,u) {
      const state = preflight(c,await bind(c,u));
      await requireCold(c);
      upgradeLocalPass(state.local.localFiles,state.plan.hub,state.local.localContext,state.local.format,
        state.local.checkJournal,state.chosen!,state.ordered);
      return evidence(c,state);
    },
    async observeUnit(c,u) {
      const bound = await bind(c,u,true);
      let state:ReturnType<typeof preflight>;
      try { state = preflight(c,bound); }
      catch {
        pinned(bound.paths.manifest,c.plan.manifest); pinned(bound.paths.plan,c.plan.plan);
        return publish(c,{version:1,machine:c.site.machine,plan:c.plan.confirm,unit:bound.chosen!.id,
          files:bound.selected.map(file => ({path:file.inventory.file.path,status:"unknown"}))});
      }
      return evidence(c,state);
    },
  };
}
