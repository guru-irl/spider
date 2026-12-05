import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readFile, type FileHandle } from "node:fs/promises";

export interface Entry {
  readonly kind: "directory" | "regular" | "other";
  readonly redirect: "none" | "cloud-file" | "redirect" | "unknown";
  readonly identity: string;
  readonly links: number;
}
interface IdentityHandle {
  readonly entry: Entry;
  readonly mountId: string;
  close(): Promise<void>;
}
export interface MetadataHandle extends IdentityHandle {
  openReadOnly(): Promise<ReadHandle>;
}
interface ReadHandle extends IdentityHandle {
  readonly byteLength: number;
  read(buffer: Buffer, position: number, signal: AbortSignal): Promise<number>;
}
/** pin never opens a data stream, and lstat/pin operate relative to the held parent. */
export interface CheckedFileSystem {
  base(): Promise<MetadataHandle>;
  lstat(parent: MetadataHandle, name: string): Promise<Entry>;
  pin(parent: MetadataHandle, name: string): Promise<MetadataHandle>;
}

export interface DirectoryBinding {
  readonly mountRoot: string;
  readonly localRoot: string;
  readonly rootIdentity: string;
  readonly directory: string;
  readonly identity: string;
}

export type ReadFailure = "absent" | "not-hydrated" | "unsafe" | "unavailable" | "cancelled";
export class CheckedReadError extends Error {
  constructor(readonly kind: ReadFailure) { super(`Synced folder read: ${kind}`); }
}
function classify(error: unknown): ReadFailure {
  if (error instanceof CheckedReadError) return error.kind;
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case "ENOENT": return "absent";
    case "ELOOP": case "ENOTDIR": return "unsafe";
    default: return "unavailable";
  }
}
function refuse(kind: ReadFailure): never { throw new CheckedReadError(kind); }
function checkSignal(signal?: AbortSignal): void { if (signal?.aborted) refuse("cancelled"); }
function check(entry: Entry, kind: Entry["kind"]): void {
  if (entry.redirect === "unknown" || entry.identity.endsWith(":0")) refuse("unavailable");
  if (entry.kind !== kind || entry.redirect === "redirect" ||
      (kind === "directory" && entry.redirect !== "none") || (kind === "regular" && entry.links !== 1)) refuse("unsafe");
}
function same(opened: IdentityHandle, expected: IdentityHandle): void {
  if (!opened.mountId || !expected.mountId) refuse("unavailable");
  if (opened.mountId !== expected.mountId || opened.entry.identity !== expected.entry.identity) refuse("unsafe");
}

export interface CheckedRegularFile {
  readonly kind: "file";
  /** Reported by fstat, not evidence that the object is complete. */
  readonly byteLength: number;
  /** Reads candidate ciphertext only; the ingest caller must authenticate it. */
  read(buffer: Buffer, position: number): Promise<number>;
  close(): Promise<void>;
}
type OpenResult = CheckedRegularFile | { kind: ReadFailure };
declare const checkedRoot: unique symbol;
export interface CheckedObjectRoot { readonly [checkedRoot]: true }
const roots = new WeakMap<CheckedObjectRoot, (name: string, signal: AbortSignal) => Promise<OpenResult>>();
const objectName = /^[a-f0-9]{32}\.enc$/;

export async function openCheckedObject(root: CheckedObjectRoot, relativeName: string, signal: AbortSignal): Promise<OpenResult> {
  if (typeof relativeName !== "string" || relativeName.length !== 36 || !objectName.test(relativeName)) return { kind: "unsafe" };
  return roots.get(root)?.(relativeName, signal) ?? { kind: "unavailable" };
}

export interface CheckedReader {
  qualify(binding: DirectoryBinding, stillApproved: () => Promise<boolean>): Promise<CheckedObjectRoot>;
}

export function createCheckedReader(fs: CheckedFileSystem): CheckedReader {
  async function pin(parent: MetadataHandle, name: string, kind: "directory" | "regular", signal?: AbortSignal) {
    checkSignal(signal);
    const listed = await fs.lstat(parent, name);
    check(listed, kind);
    checkSignal(signal);
    const opened = await fs.pin(parent, name);
    try {
      checkSignal(signal);
      check(opened.entry, kind);
      if (opened.entry.identity !== listed.identity) refuse("unsafe");
      if (!opened.mountId) refuse("unavailable");
      return opened;
    } catch (error) { await opened.close(); throw error; }
  }

  async function walk(binding: DirectoryBinding, signal?: AbortSignal) {
    const parts = `${binding.localRoot}/${binding.directory}`.slice(1).split("/");
    if (parts.some(part => !part || part === "." || part === ".." || /[\\:\0]/.test(part))) refuse("unsafe");
    let current = await fs.base();
    try {
      check(current.entry, "directory");
      let mount = binding.mountRoot === "/" ? current.mountId : undefined;
      const lineage = [directoryIdentity(current)];
      let here = "";
      for (const component of parts) {
        here += `/${component}`;
        const child = await pin(current, component, "directory", signal);
        const previous = current;
        current = child;
        await previous.close();
        if (here === binding.mountRoot) mount = child.mountId;
        if (mount !== undefined && child.mountId !== mount) refuse("unsafe");
        if (here === binding.localRoot && child.entry.identity !== binding.rootIdentity) refuse("unsafe");
        lineage.push(directoryIdentity(child));
      }
      if (!mount) refuse("unavailable");
      if (current.entry.identity !== binding.identity) refuse("unsafe");
      return { handle: current, lineage };
    } catch (error) { await current.close(); throw error; }
  }

  function directoryIdentity(handle: MetadataHandle): string {
    if (!handle.mountId) refuse("unavailable");
    return `${handle.mountId}/${handle.entry.identity}`;
  }
  function compareLineage(actual: readonly string[], expected: readonly string[]): void {
    if (actual.length !== expected.length || actual.some((identity, i) => identity !== expected[i])) refuse("unsafe");
  }
  async function recheck(binding: DirectoryBinding, expected: readonly string[], signal: AbortSignal) {
    const current = await walk(binding, signal);
    try { compareLineage(current.lineage, expected); } finally { await current.handle.close(); }
  }

  return {
    async qualify(input, stillApproved) {
      const binding = { ...input };
      const checked = await walk(binding);
      await checked.handle.close();
      const root = Object.freeze({}) as CheckedObjectRoot;
      roots.set(root, async (name, signal) => {
        let parent: MetadataHandle | undefined, metadata: MetadataHandle | undefined, data: ReadHandle | undefined;
        try {
          checkSignal(signal);
          if (!await stillApproved()) refuse("unavailable");
          const current = await walk(binding, signal);
          parent = current.handle;
          compareLineage(current.lineage, checked.lineage);
          metadata = await pin(parent, name, "regular", signal);
          if (metadata.mountId !== parent.mountId) refuse("unsafe");
          await recheck(binding, checked.lineage, signal);
          checkSignal(signal);
          data = await metadata.openReadOnly();
          check(data.entry, "regular");
          same(data, metadata);
          if (!Number.isSafeInteger(data.byteLength) || data.byteLength < 0) refuse("unavailable");
          await recheck(binding, checked.lineage, signal);
          checkSignal(signal);
          const file = checkedFile(data, signal);
          data = undefined;
          return file;
        } catch (error) {
          if (signal.aborted) return { kind: "cancelled" };
          const kind = classify(error);
          // A missing component is not an absent object.
          return { kind: kind === "absent" && (!parent || metadata) ? "unsafe" : kind };
        } finally {
          await Promise.allSettled([data?.close(), metadata?.close(), parent?.close()]);
        }
      });
      return root;
    },
  };
}

function checkedFile(data: ReadHandle, signal: AbortSignal): CheckedRegularFile {
  let pending: Promise<number> | undefined, closing: Promise<void> | undefined;
  return {
    kind: "file", byteLength: data.byteLength,
    async read(buffer, position) {
      checkSignal(signal);
      if (closing || pending || !Number.isSafeInteger(position) || position < 0) refuse("unavailable");
      // Do not hand the caller bytes from a read that finished after cancellation.
      const candidate = Buffer.alloc(Math.min(buffer.length, 1024 * 1024));
      const reading = data.read(candidate, position, signal);
      pending = reading;
      try {
        const count = await reading;
        checkSignal(signal);
        if (closing || !Number.isSafeInteger(count) || count < 0 || count > candidate.length) refuse("unavailable");
        candidate.copy(buffer, 0, 0, count);
        return count;
      } catch (error) { return refuse(signal.aborted ? "cancelled" : classify(error)); }
      finally { pending = undefined; }
    },
    close() {
      return closing ??= (async () => { await pending?.catch(() => {}); await data.close(); })();
    },
  };
}

// Linux O_PATH pins a leaf for fstat without opening a device, pipe, or cloud data stream.
const oPath = 0o10000000;
/** The observer must positively classify reparse metadata. POSIX file type alone is not evidence on a cloud mount. */
export function linuxCheckedFileSystem(observeReparse: (path: string, stat: BigIntStats) => Promise<Entry["redirect"]>): CheckedFileSystem {
  const handles = new WeakMap<MetadataHandle, FileHandle>();
  const fdPath = (fd: FileHandle) => `/proc/self/fd/${fd.fd}`;
  const childPath = (dir: MetadataHandle, name: string) => {
    const parent = handles.get(dir);
    if (!parent || !name || name === "." || name === ".." || name.includes("/")) return refuse("unsafe");
    return `${fdPath(parent)}/${name}`;
  };
  async function entry(path: string, stat: BigIntStats): Promise<Entry> {
    return { kind: stat.isDirectory() ? "directory" : stat.isFile() ? "regular" : "other",
      redirect: stat.isSymbolicLink() ? "redirect" : await observeReparse(path, stat),
      identity: `${stat.dev}:${stat.ino}`, links: Number(stat.nlink) };
  }
  async function inspect(fd: FileHandle) {
    const stat = await fd.stat({ bigint: true });
    const mountId = /^mnt_id:\s*(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${fd.fd}`, "utf8"))?.[1];
    // st_dev does not detect same-filesystem bind mounts.
    if (!mountId) refuse("unavailable");
    return { entry: await entry(fdPath(fd), stat), mountId, byteLength: Number(stat.size) };
  }
  async function pinPath(path: string): Promise<MetadataHandle> {
    const fd = await open(path, oPath | constants.O_NOFOLLOW);
    try {
      const inspected = await inspect(fd);
      const handle: MetadataHandle = {
        ...inspected, close: () => fd.close(),
        async openReadOnly() {
          check(inspected.entry, "regular");
          // This is the kernel link to the held inode, not a path in the synced tree.
          const data = await open(fdPath(fd), constants.O_RDONLY | constants.O_NONBLOCK);
          try {
            return { ...await inspect(data), close: () => data.close(),
              async read(buffer, position, signal) { checkSignal(signal); return (await data.read(buffer, 0, buffer.length, position)).bytesRead; } };
          } catch (error) { await data.close(); throw error; }
        },
      };
      handles.set(handle, fd);
      return handle;
    } catch (error) { await fd.close(); throw error; }
  }
  return {
    async base() { if (process.platform !== "linux") refuse("unavailable"); return pinPath("/"); },
    async lstat(parent, name) { const path = childPath(parent, name); return entry(path, await lstat(path, { bigint: true })); },
    async pin(parent, name) { return pinPath(childPath(parent, name)); },
  };
}
