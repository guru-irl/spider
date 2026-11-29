import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { validUnicode } from "@spider/db-core/roam/hlc";
import type { InstalledSession } from "./types";

export type WorkspaceConfigHold = { reason: "workspace-config-changed"; paths: readonly string[] };
export type ConfigCheckedInstall = InstalledSession & { workspaceConfigChanges: readonly string[] };
type Inventory = Record<string, string>;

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

export function installConfigChanges(installed: InstalledSession): readonly string[] | undefined {
  return (installed as Partial<ConfigCheckedInstall>).workspaceConfigChanges;
}

export function parseProjectConfigInventory(value: unknown): Inventory {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid project config inventory");
  const paths = parseWorkspaceConfigChanges(Object.keys(value));
  const entries = Object.entries(value);
  if (paths.reduce((size, path) => size + pathSize(path), 0) > pathBudget ||
      entries.some(([, digest]) => typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
    throw new Error("Invalid project config inventory");
  }
  return Object.fromEntries(entries);
}

export function changedProjectConfig(before: Inventory, after: Inventory): readonly string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(path => before[path] !== after[path]).sort();
}

function within(root: string, path: string): boolean {
  const rest = relative(root, path);
  return !isAbsolute(rest) && rest !== ".." && !rest.startsWith(`..${sep}`);
}

async function ifPresent<T>(promise: Promise<T>): Promise<T | undefined> {
  try { return await promise; }
  catch (error) {
    if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** Compare the materialized config, not Git blobs: sparse checkout and links affect what Pi loads. */
export async function inspectProjectConfig(root: string, cwd: string): Promise<Inventory> {
  if (resolve(root) !== root || resolve(cwd) !== cwd || !within(root, cwd))
    throw new Error("Project config cwd is outside the checkout or is not canonical");
  const inventory: Inventory = Object.create(null);
  const canonical = await ifPresent(realpath(root));
  if (!canonical) return inventory;
  if (canonical !== root) throw new Error("Project config checkout is not canonical");
  const roots = new Set([join(root, ".pi"), join(cwd, ".pi"), join(root, ".spider/config.json"),
    join(root, ".spider/skills"), join(cwd, ".spider/skills")]);
  // Pi finds .agents/skills at the launch cwd and its ancestors through the repository root.
  for (let dir = cwd; ; dir = dirname(dir)) {
    roots.add(join(dir, ".agents/skills"));
    if (dir === root) break;
  }
  let budget = pathBudget, visited = 0;
  function record(label: string, hash: ReturnType<typeof createHash>) {
    if (!(label in inventory)) budget -= pathSize(label);
    if (budget < 0 || !configPath(label)) throw new Error("Project config inventory exceeds its path limits");
    inventory[label] = hash.digest("hex");
  }
  async function visit(file: string, label: string, parents: ReadonlySet<string>, link?: string): Promise<void> {
    if (++visited > 16_384) throw new Error("Project config inventory exceeds its entry limit");
    const stat = await ifPresent(lstat(file));
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      const target = await readlink(file), resolved = await ifPresent(realpath(file));
      if (resolved && within(root, resolved) && !parents.has(resolved)) await visit(resolved, label, parents, target);
      else record(label, createHash("sha256").update(`link:${target}`));
      return;
    }
    const hash = createHash("sha256").update(JSON.stringify([link ?? null, stat.mode]));
    if (stat.isDirectory()) {
      const singleFile = /(?:^|\/)\.spider\/config\.json$/.test(label);
      if (link !== undefined || singleFile) record(label, hash);
      if (parents.has(file) || singleFile) return;
      const next = new Set([...parents, file]);
      for (const entry of await readdir(file, { encoding: "buffer" })) {
        const name = entry.toString("utf8");
        if (!Buffer.from(name).equals(entry)) throw new Error("Project config filename is not UTF-8");
        await visit(join(file, name), `${label}/${name}`, next);
      }
      return;
    }
    if (stat.isFile()) {
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev) throw new Error("Project config changed during inspection");
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
        const after = await handle.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
          throw new Error("Project config changed during inspection");
      } finally { await handle.close(); }
    }
    record(label, hash);
  }
  for (const path of roots) {
    const parent = await ifPresent(realpath(dirname(path)));
    if (parent && within(root, parent)) await visit(join(parent, basename(path)), relative(root, path), new Set([root]));
  }
  return inventory;
}
