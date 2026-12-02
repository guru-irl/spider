import { posix } from "node:path";
import type { Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { validUnicode } from "@spider/db-core/roam/hlc";
import type { GitPorts, WorkspaceSnapshot } from "../contracts";
import type { InstalledSession, SessionPlacement } from "./types";

export type WorkspaceConfigHold = { reason: "workspace-config-changed"; paths: readonly string[] };
export type ConfigCheckedInstall = InstalledSession & { workspaceConfigChanges: readonly string[] };
type SnapshotTrees = Pick<WorkspaceSnapshot, "head" | "indexTree" | "workingTree">;

// Keep both the journal record and the eventual control reply bounded.
const pathBudget = 128 * 1024;
const autoLoaded = /(?:^|\/)(?:\.pi(?:\/|$)|\.agents\/skills(?:\/|$)|\.spider\/(?:skills(?:\/|$)|config\.json$))/;
const pathSize = (path: string) => Buffer.byteLength(JSON.stringify(path)) + 1;
function configPath(value: unknown): value is string {
  return validUnicode(value) && value.length <= 4096 && !value.includes("\0") && autoLoaded.test(value) &&
    value.split("/").every(part => part && part !== "." && part !== "..");
}

export function parseWorkspaceConfigChanges(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every(configPath) || new Set(value).size !== value.length ||
      value.reduce((size, path) => size + pathSize(path), 0) > 2 * pathBudget) {
    throw new Error("Invalid project config changes");
  }
  return value;
}

export function parseWorkspaceConfigHold(value: unknown): WorkspaceConfigHold {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2 || !("reason" in value) ||
      value.reason !== "workspace-config-changed" || !("paths" in value)) {
    throw new Error("Invalid project config hold");
  }
  const paths = parseWorkspaceConfigChanges(value.paths);
  if (!paths.length) throw new Error("Empty project config hold");
  return { reason: value.reason, paths };
}

const holdStore = "relocate-workspace-config-hold";
export type ConfigReview = { generation: string; hold: WorkspaceConfigHold };
export type ConfigCheckout = Pick<Extract<SessionPlacement, { version?: undefined }>, "machineId" | "repoKey" | "workspaceId">;
export const configWorktree = (checkout: ConfigCheckout | SessionPlacement): string =>
  "version" in checkout && checkout.version === 1 ? checkout.stores[0] : `worktree:${checkout.repoKey}:${checkout.workspaceId}`;
const holdKey = (machine: string, worktree: string): string => JSON.stringify([machine, worktree]);
export const isConfigReviewGeneration = (value: unknown): value is string =>
  typeof value === "string" && /^v0-[A-Za-z0-9._-]{1,124}$/.test(value);

export function readCheckoutConfigReview(db: Db, machine: string, worktree: string): ConfigReview | undefined {
  const row = readLocal<unknown>(db, holdStore, holdKey(machine, worktree));
  if (row === undefined) return undefined;
  if (!row || typeof row !== "object" || !("generation" in row) || !isConfigReviewGeneration(row.generation) || !("hold" in row))
    throw new Error("Invalid saved checkout config review");
  return { generation: row.generation, hold: parseWorkspaceConfigHold(row.hold) };
}

/** A move adds paths but cannot acknowledge paths from an earlier import. */
export function rememberCheckoutConfigChanges(db: Db, checkout: ConfigCheckout | SessionPlacement, generation: string,
  changes: readonly string[]): readonly string[] {
  if (!isConfigReviewGeneration(generation)) throw new Error("Invalid checkout config review generation");
  const worktree = configWorktree(checkout);
  return db.withRetry(() => db.raw.transaction(() => {
    const prior = readCheckoutConfigReview(db, checkout.machineId, worktree);
    const paths = parseWorkspaceConfigChanges([...new Set([...(prior?.hold.paths ?? []), ...changes])].sort());
    if (paths.length) writeLocal(db, holdStore, holdKey(checkout.machineId, worktree),
      { generation, hold: { reason: "workspace-config-changed", paths } } satisfies ConfigReview);
    return paths;
  }).immediate());
}

/** A duplicate acknowledgement is harmless, but an older one cannot clear newer paths. */
export function clearCheckoutConfigReview(db: Db, checkout: ConfigCheckout | SessionPlacement, generation: string): boolean {
  const worktree = configWorktree(checkout);
  return db.withRetry(() => db.raw.transaction(() => {
    const prior = readCheckoutConfigReview(db, checkout.machineId, worktree);
    if (!prior) return true;
    if (prior.generation !== generation) return false;
    writeLocal(db, holdStore, holdKey(checkout.machineId, worktree), undefined);
    return true;
  }).immediate());
}

export function installConfigChanges(installed: InstalledSession): readonly string[] | undefined {
  return (installed as Partial<ConfigCheckedInstall>).workspaceConfigChanges;
}

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** A new checkout trusts only a base commit already in the mapped repository. */
export async function inspectProjectConfigBase(repository: string, candidate: string, run: GitPorts["run"]): Promise<string | null> {
  if (!oid.test(candidate)) throw new Error("Invalid project config base commit");
  const result = await run(repository, ["git", "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    stdin: Buffer.from(`${candidate}\n`),
  });
  if (result.toString() === `${candidate} commit\n`) return candidate;
  if (result.toString() === `${candidate} missing\n`) return null;
  throw new Error("Invalid project config base commit");
}

function gitText(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) throw new Error("Project config path is not UTF-8");
  return text;
}

/** Compare Git objects, even for paths the sparse checkout never writes to disk. */
export async function changedSnapshotProjectConfig(repository: string, before: SnapshotTrees | null,
  after: SnapshotTrees, run: GitPorts["run"]): Promise<readonly string[]> {
  const git = (...argv: string[]) => run(repository, ["git", ...argv]);
  const paths = new Set<string>();
  const compared = new Set<string>();
  for (const key of ["head", "indexTree", "workingTree"] as const) {
    const base = before?.[key], tree = after[key];
    if (!oid.test(tree) || base !== undefined && !oid.test(base)) throw new Error("Invalid project config tree");
    const pair = `${base ?? ""}:${tree}`;
    if (base === tree || compared.has(pair)) continue;
    compared.add(pair);
    const fields = (bytes: Buffer) => bytes.toString("latin1").split("\0").slice(0, -1);
    const changed = base === undefined ? null : new Set(fields(await git("diff-tree", "--no-commit-id", "--no-renames",
      "--name-only", "-r", "-z", base, tree, "--")));
    if (changed?.size === 0) continue;
    for (const name of changed ?? []) {
      if (autoLoaded.test(name)) paths.add(gitText(Buffer.from(name, "latin1")));
    }
    for (const entry of fields(await git("ls-tree", "--full-tree", "-r", "-z", tree, "--"))) {
      const tab = entry.indexOf("\t");
      const name = entry.slice(tab + 1);
      if (!autoLoaded.test(name)) continue;
      if (changed !== null && !entry.startsWith("120000 blob ")) continue;
      const path = gitText(Buffer.from(name, "latin1"));
      if (changed === null) paths.add(path);
      if (!entry.startsWith("120000 blob ")) continue;
      const blob = entry.slice("120000 blob ".length, tab);
      if (!oid.test(blob)) throw new Error("Invalid project config link object");
      const link = gitText(await git("cat-file", "blob", blob));
      if (posix.isAbsolute(link)) continue;
      const target = posix.join(posix.dirname(path), link).replace(/\/$/, "");
      if (target === ".." || target.startsWith("../")) continue;
      if (changed === null || changed.has(name)) {
        if (configPath(target)) paths.add(target);
      } else {
        // A tracked config link can also load a changed file outside the config directories.
        const encoded = Buffer.from(target).toString("latin1");
        if (changed.has(encoded) || [...changed].some(file => file.startsWith(`${encoded}/`))) paths.add(path);
      }
    }
  }
  return parseWorkspaceConfigChanges([...paths].sort());
}
