import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, renameSync, writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { resolveCatalogPaths, type ProjectInfo } from "./registry";
import { privateStateAnchor } from "./roam/store-links";

type StateProject = string | Pick<ProjectInfo, "stateRoot" | "storage">;

function statePaths(project: StateProject): { stateRoot: string; anchor: string } {
  const { stateRoot, storage } = typeof project === "string" ? resolveCatalogPaths(project) : project;
  // Private state is <global>/roam/state/<key>. Start at the verified
  // global root so the chain can create the state parent and reject symlinks.
  const parent = dirname(stateRoot);
  return { stateRoot, anchor: storage === "private" ? privateStateAnchor({ stateRoot }) : parent };
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const LOG_LIMIT = 1024 * 1024;

function owned(stat: Stats): boolean {
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
}

function checkDirectory(dir: string): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || !owned(stat)) throw new Error(`Not an owned directory: ${dir}`);
}

function walkDirectoryChain(root: string, directory: string, create: boolean): void {
  const subpath = relative(root, directory);
  const components = subpath ? subpath.split(sep) : [];
  if (isAbsolute(subpath) || components.includes("..")) throw new Error(`Directory outside worktree: ${directory}`);
  let dir = root;
  checkDirectory(dir);
  for (const component of components) {
    dir = join(dir, component);
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    checkDirectory(dir);
  }
}

export function assertOwnedDirectoryChain(root: string, directory: string): void {
  walkDirectoryChain(root, directory, false);
}

export function ensurePrivateWorktreeDirectory(project: StateProject, ...components: string[]): string {
  if (components.some(name => !name || basename(name) !== name || name === "." || name === "..")) {
    throw new Error("Invalid worktree directory name");
  }
  const { stateRoot, anchor } = statePaths(project);
  const dir = join(stateRoot, ...components);
  walkDirectoryChain(anchor, dir, true);
  return dir;
}

function checkLogFile(file: string, stat: Stats): void {
  if (!stat.isFile() || !owned(stat) || stat.nlink !== 1) throw new Error(`Not an owned regular log file: ${file}`);
}

function checkSameLogFile(file: string, before: Stats, after: Stats): void {
  checkLogFile(file, after);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error(`Log file changed: ${file}`);
}

function openLog(file: string): number {
  const flags = constants.O_WRONLY | constants.O_APPEND | NOFOLLOW;
  try { return openSync(file, flags | constants.O_CREAT | constants.O_EXCL, 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const before = lstatSync(file);
  checkLogFile(file, before);
  const fd = openSync(file, flags | (constants.O_NONBLOCK ?? 0));
  try { checkSameLogFile(file, before, fstatSync(fd)); }
  catch (error) { closeSync(fd); throw error; }
  return fd;
}

function setPrivateMode(fd: number): void {
  if (process.platform !== "win32" && (fstatSync(fd).mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
}

/** A diagnostics write must never fail the action it describes. */
export function appendPrivateWorktreeLog(project: StateProject, name: string, line: string, assertPath?: (file: string) => void): void {
  try {
    if (basename(name) !== name || name === "." || name === ".." || !name) throw new Error("Invalid log filename");
    const { stateRoot, anchor } = statePaths(project);
    const dir = join(stateRoot, "logs");
    const file = join(dir, name);
    assertPath?.(file);
    walkDirectoryChain(anchor, dir, true);
    let fd: number | undefined = openLog(file);
    try {
      const opened = fstatSync(fd);
      if (opened.size > 0 && opened.size + Buffer.byteLength(line) > LOG_LIMIT) {
        const rotated = `${file}.1`;
        const previous = lstatSync(rotated, { throwIfNoEntry: false });
        if (previous) checkLogFile(rotated, previous);
        assertOwnedDirectoryChain(anchor, dir);
        checkSameLogFile(file, opened, lstatSync(file));
        setPrivateMode(fd);
        renameSync(file, rotated);
        const oldFd = fd;
        fd = undefined;
        closeSync(oldFd);
        fd = openLog(file);
      }
      setPrivateMode(fd);
      writeFileSync(fd, line);
    } finally { if (fd !== undefined) closeSync(fd); }
  } catch (error) {
    console.warn(`Spider skipped ${name}: ${String(error)}`);
  }
}
