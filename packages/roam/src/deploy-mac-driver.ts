export {inspectMacSwitch,checkMacSwitch} from './deploy-mac-switch';
import {macLaunchRoot,macPointer} from './deploy-mac-pointer';
import {checkMacSwitch,macPaths} from './deploy-mac-switch';
import {migrationShim,type MigrationInstall} from './deploy-migration-install';
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { userInfo } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { Peer } from "./contracts";
import { expectedJobDefinitions, generatePinnedShim, localReplacementArtifacts, localReplacementFiles, priorReplacementPlan,
  readInstallStage, readPublicationMaterials, type BeforePublish, type InstallInputs, type InstallRef, type PublicationDriver,
  type ReadInstallInputs, type Replacement, type ReplacementPorts } from "./deploy-box";
import { legacyMacRoot, legacyMacDestination, verifyLegacyMacTree, type LegacyMacTree, localDirectoryRenames, verifyInstalledTree, type PriorTree } from "./deploy-mac";
import { copyLocalStage, verifyLocalPublishedStageSync, verifyLocalStage, verifyLocalStageTree } from "./deploy-stage";
import { localPublicationRecord, publicationMarkerBytes, publishedMarkerPath, publishedRecord } from "./deploy-publication-record";
import { hubServiceDefinition, hubServiceLabel } from "./launchd";
import { readLocalRoamIdentity } from "./local-identity";
import { readMovePolicy } from "./relocate/move-policy";
import { assertProvisionPeerActive, prepareOrdinaryPublicationLocked, publishProvisionPeer, verifyProvisionPublication, withProvisionConfiguration } from "./provision-config";
import { openJournal } from "./journal";
import { validProvisionOperationId } from "./provision-input";
import { readDirectPeerSlots, type PeerPublicationIntent } from "./peer-publication";
import { canonicalJson, strictFleetJson, type Request, type Site, type Stage } from "./deploy-wire";

export type PeerSlots = { peer: Peer; route: Peer };
export type MacDriverPorts = {
  migration?: MigrationInstall;
  readInputs: ReadInstallInputs;
  beforePublish: BeforePublish;
  managerDirectory: string;
  cliLink: string;
  guard(): Promise<void>;
  unloaded(site: Site): Promise<void>;
  stableConfig?(site: Site, inputs: InstallInputs, prior: readonly Replacement[] | null): Promise<void>;
  readPeer?(site: Site, machine: string): Promise<PeerSlots>;
  verifyPeer(site: Site, machine: string, proof: InstallRef, before: PeerSlots): Promise<PeerSlots>;
  publishPeer?(site: Site, before: PeerSlots, after: PeerSlots, operationId: string): Promise<void>;
  beginPeerOperation?(site: Site, operationId: string, before: PeerSlots, after: PeerSlots): Promise<void>;
  step: ReplacementPorts["step"];
  readStage?(site: Site, q: Request, inputs: InstallInputs): Promise<Stage>;
  materials?: PublicationDriver["materials"];
  verifyStage?: PublicationDriver["verifyStage"];
  generateShim?(site: Site, stage: Stage, bundle: string, expected: string): Promise<Buffer>;
  copyStage?(site: Site, stage: Stage, packageDir: string): Promise<void>;
  verifyCopy?(site: Site, stage: Stage, packageDir: string): Promise<{ ok: boolean }>;
  verifyPublished?(site: Site, stage: Stage, packageDir: string, recordSha256: string): boolean;
};
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const encoded = (value: unknown) => Buffer.from(canonicalJson(value));
const b64 = (bytes: Buffer) => bytes.toString("base64");
function decode(value: string | null): Buffer | null {
  if (value === null) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw Error("evidence-conflict");
  return bytes;
}
function path(value: string) {
  if (!isAbsolute(value) || resolve(value) !== value || value === "/" || /[\x00-\x1f\x7f]/.test(value)) throw Error("unsafe-path");
  return value;
}
function pinned(value: string | null, wanted: string | null): Buffer | null {
  const bytes = decode(value);
  if (bytes === null ? wanted !== null : hash(bytes) !== wanted) throw Error("evidence-conflict");
  return bytes;
}
function oldValue(name: string, current: string | null, old: readonly Replacement[] | null): string | null {
  if (!old) return current;
  const rows = old.filter(row => row.name === name); if (rows.length !== 1) throw Error("evidence-conflict");
  return rows[0].before;
}
function assertShim(bytes: Buffer, bundle: string) {
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n"), decl = lines.filter(line => line.startsWith("  const bundle = "));
  if (lines[0] !== "// spider STABLE shim, generated from scripts/extension-shim.mjs." ||
      !/^\/\/ spider sqlite-addon-guard:v(?:[2-9]|[1-9][0-9]+)$/.test(lines[1]) ||
      decl.length !== 1 || decl[0] !== `  const bundle = ${JSON.stringify(bundle)};`) throw Error("shim-unverified");
}
function rawSlots(value: unknown): PeerSlots {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== "peer,route") throw Error("peer-unverified");
  const row = value as PeerSlots;
  if (!row.peer || !row.route || !unchangedIdentity(row.peer, row.route) || [row.peer, row.route].some(peer =>
      typeof peer.machineId !== "string" || typeof peer.alias !== "string" || !peer.alias || typeof peer.core !== "string" || !peer.core ||
      ![peer.node, peer.pi, peer.cli, peer.globalRoot].every(value => typeof value === "string" && isAbsolute(value) && resolve(value) === value))) throw Error("peer-unverified");
  return structuredClone(row);
}
function slots(value: unknown): PeerSlots {
  const row = rawSlots(value); if (!isDeepStrictEqual(row.peer, row.route)) throw Error("peer-unverified"); return row;
}
function unchangedIdentity(before: Peer, after: Peer) {
  const a = { ...before, node: "", cli: "" }, b = { ...after, node: "", cli: "" };
  return isDeepStrictEqual(a, b);
}

export async function readVerifiedPeer(site: Site, machine: string,
    ports: { lock<T>(site: Site, work: () => T): Promise<T>; config(site: Site): unknown; slots(site: Site, alias: string, machine: string): unknown } = {
      lock(target, work) { return withProvisionConfiguration(target.root, work); },
      config(target) { return readLocalRoamIdentity(target.root); },
      slots(target, alias, id) { return readDirectPeerSlots(target.root, alias, id); },
    }): Promise<PeerSlots> {
  if (site.role !== "hub") throw Error("peer-unverified");
  return ports.lock(site, () => {
    const value = ports.config(site);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("peer-unverified");
    const config = value as { role?: unknown; machineId?: unknown; peers?: unknown };
    if (config.role !== "hub" || config.machineId !== site.machine || !Array.isArray(config.peers)) throw Error("peer-unverified");
    const matches = config.peers.filter((peer: Peer) => peer && peer.machineId === machine);
    if (matches.length !== 1 || typeof matches[0].alias !== "string") throw Error("peer-unverified");
    const result = rawSlots(ports.slots(site, matches[0].alias, machine));
    if (!isDeepStrictEqual(result.peer, matches[0])) throw Error("peer-unverified");
    return result;
  });
}

/** Call only inside the admitted journalStep that will publish this peer. */
export async function beginPeerOperation(site: Site, operationId: string, beforeInput: PeerSlots, afterInput: PeerSlots): Promise<void> {
  const before = slots(beforeInput), after = slots(afterInput);
  if (site.role !== "hub" || !validProvisionOperationId(operationId) || !unchangedIdentity(before.peer, after.peer)) throw Error("peer-unverified");
  await withProvisionConfiguration(site.root, () => {
    assertProvisionPeerActive(site.root, before.peer.machineId);
    const intent = prepareOrdinaryPublicationLocked(site.root, before.peer, after.peer, operationId, { node: after.peer.node });
    if (!intent || intent.operationId !== operationId || !isDeepStrictEqual(intent.before, before) || !isDeepStrictEqual(intent.after, after)) throw Error("peer-unverified");
    const attempt = openJournal(join(site.root, "roam/journal.db")).begin({ id: operationId, machineId: before.peer.machineId,
      expectedEpoch: null, kind: "deploy-peer-publication", args: { version: 1, beforeSha256: hash(encoded(before)), afterSha256: hash(encoded(after)) } });
    if (attempt.kind === "done") throw Error("peer-unverified");
  });
}

export async function publishVerifiedPeer(site: Site, beforeInput: PeerSlots, afterInput: PeerSlots, operationId: string,
    ports: { plan(site: Site, before: PeerSlots, after: PeerSlots, operationId: string): Promise<unknown | null>;
      publish(site: Site, intent: unknown): Promise<void>; verify(site: Site, after: PeerSlots): Promise<void> } = {
      async plan(target, before, after, id) {
        return withProvisionConfiguration(target.root, () => prepareOrdinaryPublicationLocked(target.root, before.peer, after.peer, id,
          before.peer.node === after.peer.node ? {} : { node: after.peer.node }));
      },
      async publish(target, intent) { await publishProvisionPeer(target.root, intent as PeerPublicationIntent); },
      async verify(target, after) { await verifyProvisionPublication(target.root, after.peer); },
    }): Promise<void> {
  const before = slots(beforeInput), after = slots(afterInput);
  if (site.role !== "hub" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operationId) || !unchangedIdentity(before.peer, after.peer)) throw Error("peer-unverified");
  const intent = await ports.plan(site, before, after, operationId);
  if (!intent) throw Error("peer-unmanaged");
  await ports.publish(site, intent); await ports.verify(site, after);
}

export async function verifyMacStableConfig(site: Site, inputs: InstallInputs, plan: readonly Replacement[] | null,
    ports: { readConfig(site: Site): unknown; readPolicy(site: Site): string } = {
      readConfig(target) { return readLocalRoamIdentity(target.root); },
      readPolicy(target) { return readMovePolicy(target.root, userInfo().homedir).sha256; },
    }): Promise<void> {
  if (!inputs.mac || !inputs.peers || ports.readPolicy(site) !== inputs.mac.policySha256) throw Error("policy-drift");
  const value = ports.readConfig(site);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("config-drift");
  const config = value as { role?: unknown; machineId?: unknown; peers?: unknown };
  if (config.role !== "hub" || config.machineId !== site.machine || !Array.isArray(config.peers) || config.peers.length !== inputs.peers.length) throw Error("config-drift");
  const seen = new Set<string>();
  const restored = config.peers.map((peer: Peer) => {
    if (!peer || typeof peer.machineId !== "string" || seen.has(peer.machineId)) throw Error("config-drift");
    seen.add(peer.machineId);
    const index = inputs.peers!.findIndex(row => row.machine === peer.machineId);
    if (index < 0) throw Error("config-drift");
    const change = plan?.find(row => row.name === `peer-${index}`);
    if (!change) return peer;
    const beforeBytes = decode(change.before), afterBytes = decode(change.after);
    if (!beforeBytes || !afterBytes) throw Error("config-drift");
    const before = slots(strictFleetJson(beforeBytes)), after = slots(strictFleetJson(afterBytes));
    if (hash(encoded(before)) !== inputs.peers![index].beforeSha256 || before.peer.machineId !== peer.machineId ||
        !unchangedIdentity(before.peer, after.peer) || !(isDeepStrictEqual(peer, before.peer) || isDeepStrictEqual(peer, after.peer))) throw Error("config-drift");
    return before.peer;
  });
  if (hash(encoded({ ...config, peers: restored })) !== inputs.mac.configSha256) throw Error("config-drift");
}

/** A20 supplies proof validation; the driver owns the serial, journaled switch. */
export function createMacDriver(deps: MacDriverPorts): PublicationDriver {
  path(deps.managerDirectory); path(deps.cliLink);
  const readStage = deps.readStage ?? readInstallStage, materials = deps.materials ?? readPublicationMaterials;
  const verifyStage = deps.verifyStage ?? verifyLocalStage, copy = deps.copyStage ?? copyLocalStage, verifyCopy = deps.verifyCopy ?? verifyLocalStageTree;
  const verifyPublished = deps.verifyPublished ?? ((site, stage, pkg, sha) => verifyLocalPublishedStageSync(site, stage, pkg, sha).ok);
  const publishPeer = deps.publishPeer ?? publishVerifiedPeer, beginPeer = deps.beginPeerOperation ?? beginPeerOperation,
    stableConfig = deps.stableConfig ?? verifyMacStableConfig, readPeer = deps.readPeer ?? readVerifiedPeer;
  return { readInputs: deps.readInputs, beforePublish: deps.beforePublish, readStage, materials, verifyStage,
    async prepare(site, q, inputs, stage, material, currentPlan) {
      const migration=await migrationShim(site,q,inputs,deps.migration);
      if (site.role !== "hub" || !inputs.peers || !inputs.mac || (!migration && inputs.strictness !== "compatible") || !inputs.inhibition.journal ||
          inputs.before.launcher !== null || inputs.peers.some(peer => peer.outcome === "unknown")) throw Error("peer-outcomes-unverified");
      const artifacts = localReplacementArtifacts(site), prior = currentPlan ?? await priorReplacementPlan(site, q, inputs, artifacts);
      await stableConfig(site, inputs, prior);
      const markerPath = publishedMarkerPath(site), markerIO = localReplacementFiles({ marker: { path: markerPath, kind: "file", mode: 0o600 } });
      const markerNow = await markerIO.read("marker"), markerBefore = oldValue("marker", markerNow, prior), markerBytes = pinned(markerBefore, inputs.before.pointer);
      const legacy = !markerBytes && !!migration && inputs.before.pointer===null;
      const marker = markerBytes ? strictFleetJson(markerBytes) as { machine?: unknown; packageDir?: unknown; archiveSha256?: unknown } : null;
      if (!legacy && (!marker || marker.machine !== site.machine || typeof marker.packageDir !== "string" || typeof marker.archiveSha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(marker.archiveSha256) || marker.archiveSha256 === stage.archiveSha256)) throw Error("published-record-unverified");
      const current = legacy ? legacyMacRoot() : path(marker!.packageDir as string), parent = dirname(current);
      const previous = legacy ? current : join(parent, `.spider-prev-${marker!.archiveSha256}`);
      const sibling = legacy ? legacyMacDestination(stage.archiveSha256) : join(parent, `.spider-${stage.archiveSha256}`);
      const launch=macLaunchRoot(current);
      const pointer=legacy ? macPointer(stage.archiveSha256,{tree:material.priorTree as LegacyMacTree,hash:inputs.before.tree}) :
        launch!==current ? macPointer(stage.archiveSha256,{release:marker!.archiveSha256 as string}) : undefined;
      const destination = pointer ? sibling : current;
      const verifyLegacy = () => {
        // Once moved, only the journaled directory identity may be inspected.
        return pointer!.read('move-legacy')===null ?
          verifyLegacyMacTree(current,material.priorTree as LegacyMacTree,inputs.before.tree) : inputs.before.tree;
      };
      if (legacy) {
        const installed=deps.migration?.record.snapshot.installed;
        if (!installed?.legacy || installed.packageDir!==current || installed.treeSha256!==inputs.before.tree ||
            [deps.cliLink,deps.managerDirectory,site.agentDir,site.root].some(p=>p===current || p.startsWith(current+'/')))
          throw Error('installed-tree-unverified');
        const paths=macPaths(site),manifest=deps.migration?.record.snapshot.macSwitch;
        checkMacSwitch(site,manifest,true);
        if(!manifest || paths.cli!==deps.cliLink || dirname(paths.unit)!==deps.managerDirectory ||
          manifest.some(row=>row.sha256!==inputs.before[row.kind==='cli'?'link':row.kind]))throw Error('mac-switch-conflict');
        if(!prior && pointer!.read('move-legacy')!==null)throw Error('mac-pointer-conflict');
        verifyLegacy();
      } else {
        const oldLocations = (pointer?[current]:[current, previous]).filter(candidate => {
          try { return verifyInstalledTree(candidate, material.priorTree as PriorTree, inputs.before.tree) === inputs.before.tree; } catch { return false; }
        });
        if (oldLocations.length !== 1 || !prior && oldLocations[0] !== current) throw Error("installed-tree-unverified");
        if (!prior) { const active = await publishedRecord(site,migration ? {mode:"inert",run:q.run} : undefined); if (active.sha !== marker!.archiveSha256) throw Error("published-record-unverified"); }
      }
      if (material.jobs.length !== 1 || material.jobs[0].mode !== "hub-v0" || material.jobs[0].label !== hubServiceLabel(site.root, "v0") ||
          material.jobs[0].definitionSha256 !== inputs.before.unit) throw Error("job-unverified");
      const unitPath = join(deps.managerDirectory, `${material.jobs[0].label}.plist`), shimPath = join(site.agentDir, "extensions/spider.ts");
      const files = localReplacementFiles({ marker: { path: markerPath, kind: "file", mode: 0o600 },
        shim: { path: shimPath, kind: "file", mode: 0o600, priorModes: [0o600, 0o644] },
        unit: { path: unitPath, kind: "file", mode: 0o600, priorModes: [0o600, 0o644] }, link: { path: deps.cliLink, kind: "symlink" } });
      const [shimNow, unitNow, linkNow] = await Promise.all([files.read("shim"), files.read("unit"), files.read("link")]);
      const linkBefore=linkNow;
      const shimBefore = oldValue("shim", shimNow, prior), unitBefore = pointer ? unitNow : oldValue("unit", unitNow, prior),
        oldShim = pinned(shimBefore, migration ? hash(migration.inert) : inputs.before.shim), oldUnit = pinned(unitBefore, inputs.before.unit), link = pinned(linkBefore, inputs.before.link);
      if (!oldShim || !oldUnit || !link || resolve(dirname(deps.cliLink), new TextDecoder("utf-8", { fatal: true }).decode(link)) !== join(launch, "dist/roam/cli.mjs")) throw Error("link-unverified");
      const bundle = join(launch, "dist/extension.js"); if (!migration) assertShim(oldShim, bundle);
      const observedShim = currentPlan && decode(currentPlan.find(row => row.name === "shim")?.after ?? null);
      const newShim = migration ? migration.successor : currentPlan ? observedShim : await (deps.generateShim ?? generatePinnedShim)(site, stage, bundle, inputs.shimSha256);
      if (!newShim || hash(newShim) !== inputs.shimSha256) throw Error("evidence-conflict"); assertShim(newShim, bundle);
      const managed = hubServiceDefinition(site.root, deps.managerDirectory, "v0");
      if (!managed || ![unitBefore, unitNow].includes(b64(Buffer.from(managed.text)))) throw Error("job-unverified");
      const jobPorts = { async definition() { return new TextDecoder("utf-8", { fatal: true }).decode(oldUnit); },
        async program() { return join(launch, "dist/roam/cli.mjs"); } };
      const definitions = await expectedJobDefinitions(site, material.jobs, stage, jobPorts), newUnit = Buffer.from(definitions[0].definition);
      if(pointer && !oldUnit.equals(newUnit))throw Error('mac-launchagent-drift');
      const recordHash = hash(material.record), newMarker = publicationMarkerBytes(site, destination, material.record),
        record = localPublicationRecord("record", sibling, material.record);
      const newTree = (dir: string) => verifyPublished(site, stage, dir, recordHash);
      const digestTree = (dir: string) => {
        try { return verifyInstalledTree(dir, material.priorTree as PriorTree, inputs.before.tree); }
        catch { if (newTree(dir)) return stage.workerSha256; throw Error("installed-tree-unverified"); }
      };
      const renames = pointer ? null : localDirectoryRenames({
        "rename-old": { source: current, target: previous, observe: "target", sourceSha256: inputs.before.tree },
        "rename-new": { source: sibling, target: current, observe: "source", sourceSha256: stage.workerSha256 },
      }, digestTree);
      const peerPlans: { name: string; before: PeerSlots; after: PeerSlots; machine: string; operationId: string }[] = [];
      const held: { machine: string; sha: string }[] = [];
      for (const [i, peer] of inputs.peers.entries()) {
        const name = `peer-${i}`, currentSlots = rawSlots(await readPeer(site, peer.machine));
        const priorRow = prior?.find(row => row.name === name), saved = priorRow ? decode(priorRow.before) : null;
        const before = saved ? slots(strictFleetJson(saved)) : slots(currentSlots);
        if (before.peer.machineId !== peer.machine || hash(encoded(before)) !== peer.beforeSha256) throw Error("peer-unverified");
        if (peer.outcome === "held") { held.push({ machine: peer.machine, sha: peer.beforeSha256 }); continue; }
        if (peer.outcome !== "installed" || !peer.proof) throw Error("peer-unverified");
        const after = slots(await deps.verifyPeer(site, peer.machine, peer.proof, before));
        if (after.peer.machineId !== peer.machine || !unchangedIdentity(before.peer, after.peer)) throw Error("peer-unverified");
        const operationId = priorRow ? priorRow.operationId : `deploy-${q.run.replaceAll("-", "")}-${hash(Buffer.from(`${q.action}:${peer.machine}`)).slice(0, 56)}`;
        if (!operationId || !validProvisionOperationId(operationId)) throw Error("peer-unverified");
        peerPlans.push({ name, before, after, machine: peer.machine, operationId });
      }
      const plan: Replacement[] = [
        { name: "copy", before: null, after: stage.workerSha256 }, { name: "record", before: null, after: recordHash },
        { name: "shim", before: shimBefore, after: b64(migration?.inert ?? newShim) },
        ...(pointer ? [
          ...pointer.plan,
          { name: "marker", before: markerBefore, after: b64(newMarker), publication: true as const },
        ] : [
          { name: "rename-old", before: null, after: inputs.before.tree, publication: true as const },
          { name: "rename-new", before: "pending", after: "done", publication: true as const },
          { name: "marker", before: markerBefore, after: b64(newMarker) },
          { name: "unit", before: unitBefore, after: b64(newUnit) },
        ]),
        ...peerPlans.map(peer => {
          const before = b64(encoded(peer.before)), after = b64(encoded(peer.after));
          const between = b64(encoded({ peer: peer.before.peer, route: peer.after.route }));
          return { name: peer.name, before, after, operationId: peer.operationId, ...(between !== before && between !== after ? { between } : {}) };
        }),
      ];
      async function copyState() {
        if (lstatSync(sibling, { throwIfNoEntry: false })) {
          const hasRecord = !!lstatSync(join(sibling, ".spider-deploy"), { throwIfNoEntry: false });
          if (hasRecord ? !newTree(sibling) : !(await verifyCopy(site, stage, sibling)).ok) throw Error("stage-unverified");
          return stage.workerSha256;
        }
        if (!pointer && lstatSync(current, { throwIfNoEntry: false }) && newTree(current)) return stage.workerSha256;
        return null;
      }
      async function recordState() {
        if (lstatSync(sibling, { throwIfNoEntry: false })) return record.read("record");
        if (!pointer && lstatSync(current, { throwIfNoEntry: false }) && newTree(current)) return recordHash;
        return null;
      }
      async function newRenameState() {
        if (lstatSync(sibling, { throwIfNoEntry: false })) return "pending";
        if (!pointer && lstatSync(current, { throwIfNoEntry: false }) && newTree(current)) return "done";
        return "pending";
      }
      async function checkHeld() {
        for (const peer of held) if (hash(encoded(slots(await readPeer(site, peer.machine)))) !== peer.sha) throw Error("peer-unverified");
      }
      const replacements: ReplacementPorts = { migration: deps.migration, ...artifacts,
        async step(...args){
          try{await deps.step(...args);}
          catch(cause){
            // Migration install requires requireConverted. The only permitted recovery is forward.
            if(migration && pointer)throw Error('mac-publication-forward-only',{cause});
            throw cause;
          }
        },
        async gate() { await deps.guard(); await deps.unloaded(site); await stableConfig(site, inputs, plan); await checkHeld(); },
        async read(name) {
          if(pointer?.plan.some(row=>row.name===name))return pointer.read(name);
          if (name === "copy") return copyState();
          if (name === "record") return recordState();
          if (renames && name === "rename-old") return renames.read(name);
          if (renames && name === "rename-new") return newRenameState();
          const peer = peerPlans.find(row => row.name === name);
          if (peer) return b64(encoded(rawSlots(await readPeer(site, peer.machine))));
          return files.read(name);
        },
        async prepare(name, before, after) {
          if(pointer?.plan.some(row=>row.name===name))return {commit(){pointer.commit(name);},abort(){}};
          if (name === "copy") {
            if (before !== null || after !== stage.workerSha256 || await copyState() !== null) throw Error("evidence-conflict");
            await copy(site, stage, sibling);
            if (await copyState() !== after) throw Error("stage-unverified");
            return { commit() {}, abort() {} };
          }
          if (name === "record") return record.prepare(name, before, after);
          if (renames && name === "rename-old") return renames.prepare(name, before, after);
          if (renames && name === "rename-new") {
            if (before !== "pending" || after !== "done" || await newRenameState() !== "pending") throw Error("evidence-conflict");
            return renames.prepare(name, stage.workerSha256, null);
          }
          const peer = peerPlans.find(row => row.name === name);
          if (peer) {
            const currentSlots = rawSlots(await readPeer(site, peer.machine));
            if (before !== b64(encoded(peer.before)) || after !== b64(encoded(peer.after)) ||
                !(isDeepStrictEqual(currentSlots, peer.before) || isDeepStrictEqual(currentSlots, { peer: peer.before.peer, route: peer.after.route }))) throw Error("peer-unverified");
            let pending: Promise<void> | undefined;
            return { commit() { pending = (async () => {
              await beginPeer(site, peer.operationId, peer.before, peer.after);
              await publishPeer(site, peer.before, peer.after, peer.operationId);
            })(); },
              async wait() { if (!pending) throw Error("peer-unverified"); await pending; }, abort() {} };
          }
          if (name === "unit") await deps.unloaded(site);
          return files.prepare(name, before, after);
        },
      };
      return { plan, replacements, jobPorts,
        async verifyTarget() { if (legacy) {
            checkMacSwitch(site,deps.migration?.record.snapshot.macSwitch,true);
            verifyLegacy();
          } if (!newTree(sibling) || await recordState() !== recordHash) throw Error("stage-unverified"); },
        async verifyFinal() {
          const active = await publishedRecord(site,migration ? {mode:"inert",run:q.run} : undefined);
          if (active.sha !== stage.archiveSha256 || !newTree(destination) || (legacy ? verifyLegacy() : digestTree(pointer?current:previous)) !== inputs.before.tree ||
              await files.read("link") !== linkBefore) throw Error("evidence-conflict");
          await deps.unloaded(site); await checkHeld();
          for (const peer of peerPlans) if (!isDeepStrictEqual(slots(await readPeer(site, peer.machine)), peer.after)) throw Error("peer-unverified");
        },
        async readJob(job) {
          if (job.label !== material.jobs[0].label) throw Error("job-unverified");
          const bytes = decode(await files.read("unit")); if (!bytes) throw Error("job-unverified"); return hash(bytes);
        },
      };
    },
  };
}
