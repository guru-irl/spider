import { isAbsolute, join, resolve } from "node:path";
import type { Db } from "../db";
import { isRoamUuid, storeScope } from "./codec";
import { readLocal } from "./local-state";
import type { StoreKey } from "./types";

type FolderPin = { path: string; dev: string; ino: string };
export interface BoxLanding {
  machine: string;
  session: string;
  nonce: string;
  stores: [`worktree:${string}:${string}`, `repo:${string}`];
  folder: FolderPin;
  state: FolderPin | null;
  files: { worktree: string; repo: string | null };
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const fields = (value: Record<string, unknown>, names: string[]) => Object.keys(value).sort().join(",") === names.sort().join(",");
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
const path = (value: unknown): value is string => text(value) && isAbsolute(value) && resolve(value) === value;
const decimal = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
function pin(value: unknown): value is FolderPin {
  return record(value) && fields(value, ["path", "dev", "ino"]) && path(value.path) && decimal(value.dev) && decimal(value.ino) && value.ino !== "0";
}

/** Read only the exact, structurally valid reservation for this worktree. */
export function readBoxLanding(db: Db, worktreeKey: StoreKey): BoxLanding | undefined {
  const value = readLocal<unknown>(db, "box-landing", worktreeKey);
  if (value === undefined) return;
  if (!record(value) || !fields(value, ["machine", "session", "nonce", "stores", "folder", "state", "files"]) ||
      !isRoamUuid(value.machine) || !text(value.session) || !isRoamUuid(value.nonce) ||
      !Array.isArray(value.stores) || value.stores.length !== 2 || value.stores[0] !== worktreeKey ||
      typeof value.stores[0] !== "string" || typeof value.stores[1] !== "string" ||
      storeScope(value.stores[0]) !== "worktree" || storeScope(value.stores[1]) !== "repo" ||
      value.stores[0].slice(9, value.stores[0].lastIndexOf(":")) !== value.stores[1].slice(5) ||
      !pin(value.folder) || !(value.state === null || pin(value.state)) ||
      !record(value.files) || !fields(value.files, ["worktree", "repo"])) throw new Error("Invalid box landing reservation");
  const statePath = join(value.folder.path, ".spider");
  if (value.state !== null && (value.state as FolderPin).path !== statePath ||
      value.files.worktree !== join(statePath, "project.db") ||
      !(value.files.repo === null || value.files.repo === join(statePath, "repo.db"))) throw new Error("Invalid box landing paths");
  return value as unknown as BoxLanding;
}
