import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { containsPath, readFolderAssociation } from "@spider/db-core/roam/store-links";
import { foldName, MoveRefusal, parseLogicalPath } from "./logical-path";
import type { BoxOrigin, LandingOptions } from "./box-origin";

const refuse = (code: string, message: string) => new MoveRefusal(code, message);

function safeDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw refuse("destination-parent-missing", `The parent folder ${path} is missing on the Mac.`);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path ||
      typeof process.getuid !== "function" || stat.uid !== process.getuid() || (stat.mode & 0o2022) !== 0)
    throw refuse("destination-parent-foreign", `The parent folder ${path} is not safe to use on the Mac.`);
}

/** Check spelling by bytes, including names a case-insensitive filesystem might alias. */
function leafPresent(parent: string, name: string): boolean {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const target = join(parent, name); let present = false;
  for (const raw of readdirSync(parent, { encoding: "buffer" })) {
    let entry: string;
    try { entry = decoder.decode(raw); } catch { throw refuse("destination-name-unsafe", `The entries beside ${target} cannot be checked safely.`); }
    if (entry === name) present = true;
    else if (foldName(entry) === foldName(name))
      throw refuse("destination-folder-similar", `The folder ${target} is too similar to the existing entry ${JSON.stringify(entry)}.`);
  }
  return present;
}

function assertUnregistered(path: string, options: LandingOptions): void {
  const associations = options.globalDb.prepare("SELECT path FROM roam_folder_associations").all() as { path: string }[];
  const projects = options.globalDb.prepare("SELECT real_path AS path FROM projects").all() as { path: string }[];
  if ([...associations, ...projects].some(row => containsPath(path, row.path) || containsPath(row.path, path)))
    throw refuse("store-link-conflict", `The folder ${path} has an existing or stale project registration.`);
}

/** Predict a fresh box landing without claiming a path, opening a store, or writing to the catalog. */
export function planBoxLanding(candidate: BoxOrigin, options: LandingOptions): { cwd: string; root: string; create: boolean } {
  const birth = candidate.birth;
  if (!birth) throw refuse("source-binding-unproved", "The box folder has no fresh landing proof.");
  const project = parseLogicalPath(birth.project), logical = candidate.placement.logicalPath!;
  if (!project.every((part, index) => logical[index] === part))
    throw refuse("source-binding-unproved", "The box project is not a prefix of its working folder.");
  const home = homedir(); safeDirectory(home);
  let parent = home;
  for (const part of project.slice(0, -1)) {
    if (lstatSync(join(parent, ".git"), { throwIfNoEntry: false }))
      throw refuse("store-link-conflict", `The parent folder ${parent} is already part of a project.`);
    if (!leafPresent(parent, part)) throw refuse("destination-parent-missing", `The parent folder ${join(parent, part)} is missing on the Mac.`);
    parent = join(parent, part); safeDirectory(parent);
  }
  if (readFolderAssociation(options.globalDb, parent) || lstatSync(join(parent, ".git"), { throwIfNoEntry: false }))
    throw refuse("store-link-conflict", `The parent folder ${parent} is already part of a project.`);
  const name = project[project.length - 1], primary = join(parent, name);
  const digest = createHash("sha256").update(JSON.stringify(candidate.placement.stores)).digest("hex").slice(0, 8);
  const longName = `${basename(primary)}-roam-${digest}`;
  const alternate = Buffer.byteLength(longName) <= 255 ? longName : `roam-${digest}`;
  let root = primary;
  if (leafPresent(parent, name)) {
    root = join(parent, alternate);
    if (leafPresent(parent, alternate)) throw refuse("destination-folder-exists", `The alternate folder ${root} already exists on the Mac.`);
  }
  assertUnregistered(root, options);
  return { root, cwd: join(root, ...logical.slice(project.length)), create: true };
}
