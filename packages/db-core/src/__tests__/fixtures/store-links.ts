import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDb, type Db } from "../../db";
import { migrate } from "../../migrate";
import { associateFolder, linkVerifiedStore, type FolderAssociation, type StoreLink } from "../../roam/store-links";
import type { StoreKey } from "../../roam/types";

export const worktreeKey = "worktree:fixture-repo:arrival";
export const repoKey = "repo:fixture-repo";

export function identity(path: string): { dev: string; ino: string } {
  const { dev, ino } = statSync(path, { bigint: true });
  return { dev: String(dev), ino: String(ino) };
}

function privateStoreFile(catalog: Db, key: StoreKey): string {
  return join(realpathSync(dirname(catalog.raw.name)), "roam", "stores", `${createHash("sha256").update(key).digest("hex")}.db`);
}

export function storeFixture(catalog: Db, key: typeof worktreeKey | typeof repoKey, file: string = privateStoreFile(catalog, key)): StoreLink {
  const scope = key === repoKey ? "repo" : "worktree";
  const storage = file === privateStoreFile(catalog, key) ? "private" as const : "native" as const;
  const machineId = catalog.prepare("SELECT machine_id FROM roam_meta WHERE id=1").pluck().get() as string;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const store = openDb(file);
  let streamId: string;
  try {
    migrate(store, scope, { machineId, globalRoot: dirname(catalog.raw.name) });
    store.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
    streamId = store.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
    if (scope === "worktree") store.prepare("INSERT INTO sessions(id,started_at) VALUES ('linked',1)").run();
  } finally { store.close(); }
  chmodSync(file, 0o600);
  return { key, file, storage, machineId, streamId, ...identity(file) };
}

export function registerLinkedFolder(catalog: Db, path: string, files?: { project: string; repo: string; gitCommonDir?: string }):
  { worktree: StoreLink; repo: StoreLink; association: FolderAssociation } {
  const worktree = storeFixture(catalog, worktreeKey, files?.project);
  const repo = storeFixture(catalog, repoKey, files?.repo);
  const association: FolderAssociation = { path, ...identity(path), gitCommonDir: files?.gitCommonDir, worktreeKey, repoKey };
  linkVerifiedStore(catalog, worktree);
  linkVerifiedStore(catalog, repo);
  associateFolder(catalog, association);
  return { worktree, repo, association };
}
