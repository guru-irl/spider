import type { Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { validUnicode } from "@spider/db-core/roam/hlc";
import type { InstalledSession, SessionPlacement } from "./types";

export type WorkspaceConfigHold = { reason: "workspace-config-changed"; paths: readonly string[] };
export type ConfigCheckedInstall = InstalledSession & { workspaceConfigChanges: readonly string[] };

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
