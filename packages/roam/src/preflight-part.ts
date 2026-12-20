import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "./machine-id";
import { parseSourceList, partSha256, type ManifestPart, type SourceList } from "./ledger-upgrade-inventory";
import { readPrivateProvisionJson } from "./provision-input";
import type { CohortEvidence } from "./ledger-upgrade-contracts";
import { backupStores } from "./preflight-backup";
import { createBackupGuard } from "./preflight-guard";

type RehearsalPart = { kind: "rehearsal"; machine: MachineId; cohort: string; content: ManifestPart };

export type LocalRequest = { run: string; releaseSha256: string; cohort: string; machines: readonly MachineId[]; sources: readonly SourceList[]; metadataSha256: string; scratch: string };
export type RehearsalRequest = LocalRequest & Pick<CohortEvidence, "writers" | "stores" | "holders">;
export type BoundPart = RehearsalPart & { run: string; releaseSha256: string; digest: string };
export type PartProviders = {
  sealInventory(sources: SourceList, scratch: string): { metadataSha256: string; databases: readonly string[] };
  collectRehearsal(sources: SourceList, cohort: string, scratch: string, copies: ReadonlyMap<string, string>): RehearsalPart;
  backupStores: typeof import("./preflight-backup").backupStores;
  createBackupGuard: typeof import("./preflight-guard").createBackupGuard;
};

const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const known = new Set(["source-mismatch", "metadata-mismatch", "mapping-missing", "copy-changed", "inventory-incomplete", "guard-unavailable", "backup-failed", "part-held"]);
function refusal(error: unknown): Error {
  return new Error(error instanceof Error && known.has(error.message) ? error.message : "unavailable");
}
function rootIdentity(root: string) {
  if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root) throw new Error("unavailable");
  const stat = lstatSync(root);
  if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 ||
      typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("unavailable");
  return { dev: stat.dev, ino: stat.ino };
}
function sameRoot(root: string, initial: { dev: number; ino: number }) {
  const now = rootIdentity(root);
  if (now.dev !== initial.dev || now.ino !== initial.ino) throw new Error("unavailable");
}
export type CollectionSite = { globalRoot: string; agentDir: string;
  registeredStores: readonly { path: string; project?: string }[] };
export const partPath = (globalRoot: string, run: string): string => join(globalRoot, "roam", "preflight", run, "part.json");
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};
// Reject symlinks even when the final source has not yet been created.
function noLinks(path: string) {
  let current: string = sep;
  for (const component of path.split(sep).filter(Boolean)) {
    current = join(current, component);
    try { if (lstatSync(current).isSymbolicLink()) throw new Error("source-mismatch"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
  }
}
function validateLocal(source: SourceList, site: CollectionSite) {
  const valid = (path: unknown): path is string => typeof path === "string" && isAbsolute(path) && resolve(path) === path;
  if (!site || !valid(site.globalRoot) || !valid(site.agentDir) || !Array.isArray(site.registeredStores) ||
      site.registeredStores.some(store => !valid(store.path) || (store.project !== undefined && !valid(store.project))) ||
      source.globalRoot !== site.globalRoot) throw new Error("source-mismatch");
  const registered = (path: string, project?: string) => site.registeredStores.some(store =>
    store.path === path && (project === undefined || store.project === project));
  for (const path of [site.globalRoot, site.agentDir, ...source.transcriptRoots]) noLinks(path);
  if (source.transcriptRoots.some(path => !inside(site.agentDir, path) && !inside(site.globalRoot, path))) throw new Error("source-mismatch");
  for (const entry of [...source.projects, ...source.repos, ...source.additional]) {
    noLinks(entry.path);
    if (entry.project) noLinks(entry.project);
    if (!(inside(site.agentDir, entry.path) && (!entry.project || inside(site.agentDir, entry.project))) &&
        !registered(entry.path, entry.project)) throw new Error("source-mismatch");
  }
  return (path: string) => valid(path) && (inside(site.agentDir, path) || registered(path) ||
    path === join(site.globalRoot, "spider.db") || path === join(site.globalRoot, "roam", "journal.db"));
}

type InventoryPorts = Pick<PartProviders, "sealInventory" | "collectRehearsal"> & Partial<Pick<PartProviders, "backupStores" | "createBackupGuard">>;

/** A rehearsal part is advisory; it is never a cold migration manifest. */
export async function makePart(request: LocalRequest, machine: MachineId, injected?: InventoryPorts, site?: CollectionSite): Promise<BoundPart> {
  try {
    if (!request || !isMachineId(machine) || !isMachineId(request.run) || !digest(request.releaseSha256) ||
        !digest(request.metadataSha256) || typeof request.cohort !== "string" || !request.cohort.trim() ||
        request.cohort.length > 128 || /[\u0000-\u001f\u007f]/.test(request.cohort) ||
        !Array.isArray(request.machines) || !request.machines.length || !request.machines.every(isMachineId) ||
        new Set(request.machines).size !== request.machines.length || !request.machines.includes(machine) ||
        !Array.isArray(request.sources) || request.sources.length !== request.machines.length ||
        request.sources.some(s => !s || !request.machines.includes(s.machine)) ||
        new Set(request.sources.map(s => s.machine)).size !== request.machines.length) throw new Error("source-mismatch");
    if (!site) throw new Error("unavailable");
    let source: SourceList;
    try { source = parseSourceList(request.sources.find(s => s.machine === machine)); }
    catch { throw new Error("source-mismatch"); }
    const localSite = structuredClone(site);
    rootIdentity(localSite.globalRoot);
    validateLocal(source, localSite);
    if (join(request.scratch, "part.json") !== partPath(localSite.globalRoot, request.run)) throw new Error("source-mismatch");
    const requestSeal = canonicalScopedJson(request);
    const root = rootIdentity(request.scratch);
    const checkRequest = () => {
      try {
        if (canonicalScopedJson(readPrivateProvisionJson(join(request.scratch, "request.json"), 4 * 1024 * 1024)) !== requestSeal)
          throw new Error("source-mismatch");
      } catch { throw new Error("source-mismatch"); }
    };
    checkRequest();
    if (!injected) throw new Error("unavailable");
    const providers: PartProviders = { backupStores, createBackupGuard, ...injected };
    const seal = () => {
      if (canonicalScopedJson(request) !== requestSeal) throw new Error("source-mismatch");
      sameRoot(request.scratch, root);
      checkRequest();
      const allowedDatabase = validateLocal(source, localSite);
      const result = providers.sealInventory(source, request.scratch);
      if (result.metadataSha256 !== request.metadataSha256) throw new Error("metadata-mismatch");
      if (!Array.isArray(result.databases) || result.databases.some(path => !allowedDatabase(path))) throw new Error("source-mismatch");
      for (const path of result.databases) noLinks(path);
      return result;
    };
    const inventory = seal();
    let guard;
    try { guard = providers.createBackupGuard(process.platform); } catch { throw new Error("guard-unavailable"); }
    let copies: ReadonlyMap<string, string>;
    try { copies = await providers.backupStores(inventory.databases, request.scratch, guard); }
    catch (error) { throw new Error(error instanceof Error && error.message === "guard-unavailable" ? "guard-unavailable" : "backup-failed"); }
    seal();
    const part = providers.collectRehearsal(source, request.cohort, request.scratch, copies);
    seal();
    if (part.kind !== "rehearsal" || part.machine !== machine || part.cohort !== request.cohort ||
        part.content.machine !== machine || part.content.cohort !== request.cohort ||
        canonicalScopedJson(part.content.sources) !== canonicalScopedJson(source) ||
        !Array.isArray(part.content.errors) || part.content.errors.length || !Array.isArray(part.content.files) ||
        part.content.files.some((file: ManifestPart["files"][number]) => file.kind !== "present" || !Array.isArray(file.errors) || file.errors.length)) throw new Error("part-held");
    const bound: BoundPart = { ...part, run: request.run, releaseSha256: request.releaseSha256, digest: partSha256(part.content) };
    const bytes = Buffer.from(`${canonicalScopedJson(bound)}\n`, "utf8");
    if (bytes.length > 4 * 1024 * 1024) throw new Error("part-held");
    const temp = join(request.scratch, `.part-${randomBytes(16).toString("hex")}`);
    sameRoot(request.scratch, root);
    writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
    try {
      sameRoot(request.scratch, root);
      linkSync(temp, partPath(localSite.globalRoot, request.run));
    } finally {
      sameRoot(request.scratch, root);
      unlinkSync(temp);
    }
    sameRoot(request.scratch, root);
    return bound;
  } catch (error) { throw refusal(error); }
}
