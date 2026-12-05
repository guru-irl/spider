import { closeSync, fsync, fsyncSync, write } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";

export const OBJECT_NAME: RegExp = /^[a-f0-9]{32}\.enc(?![\s\S])/;
export const TEMP_NAME: RegExp = /^\.[a-f0-9]{32}\.enc\.tmp(?![\s\S])/;
export const FILE_IDENTITY: RegExp = /^(?:[0-9]{1,20}:){5}[0-9]{1,20}(?![\s\S])/;

interface PublishAdapter {
  openRoot(): number;
  openDirectory(parent: number, name: string): number;
  fdIdentity(fd: number, directory: boolean): string;
  leafIdentity(parent: number, name: string): string | null;
  createTemp(parent: number, name: string): number;
  publish(parent: number, tempName: string, finalName: string): void;
  unlinkOwned(parent: number, name: string, identity: string): boolean;
}

/** Load only from a trusted absolute installation path, never from synced settings. */
export function loadPublishAdapter(installedPath: string): PublishAdapter {
  try {
    if (!isAbsolute(installedPath) || !installedPath.endsWith(".node")) throw new Error();
    return createRequire(import.meta.url)(installedPath) as PublishAdapter;
  } catch {
    throw new Error("Checked synced-folder writer unavailable");
  }
}

export interface PublishBinding {
  readonly adapter: PublishAdapter;
  readonly rootPath: string;
  readonly rootIdentity: string;
  readonly destination: string;
  readonly destinationIdentity: string;
}

function openAbsolute(adapter: PublishAdapter, path: string): number {
  if (!isAbsolute(path) || path === "/") throw new Error("Invalid synced-folder root");
  let fd = adapter.openRoot();
  try {
    for (const component of path.slice(1).split("/")) {
      const next = adapter.openDirectory(fd, component);
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Identity observation only. The caller must separately approve the root and mapping. */
export function inspectPublishDirectory(adapter: PublishAdapter, path: string): string {
  const fd = openAbsolute(adapter, path);
  try { return adapter.fdIdentity(fd, true); }
  finally { closeSync(fd); }
}

function openBound(binding: PublishBinding): number {
  const { adapter } = binding;
  const root = openAbsolute(adapter, binding.rootPath);
  try {
    const rootIdentity = adapter.fdIdentity(root, true);
    if (rootIdentity !== binding.rootIdentity) throw new Error("Synced-folder root changed");
    const destination = adapter.openDirectory(root, binding.destination);
    try {
      const id = adapter.fdIdentity(destination, true);
      // Identity contains uid and both device components before inode/birth time.
      if (id !== binding.destinationIdentity || device(id) !== device(rootIdentity)) {
        throw new Error("Synced-folder destination changed");
      }
      return destination;
    } catch (error) {
      closeSync(destination);
      throw error;
    }
  } finally { closeSync(root); }
}

const device = (identity: string) => identity.split(":").slice(0, 3).join(":");

export interface CiphertextTemp {
  readonly name: string;
  readonly identity: string;
  write(bytes: Buffer): Promise<void>;
  sync(): Promise<void>;
  close(): void;
}

export interface CheckedDirectory {
  readonly identity: string;
  readonly rootIdentity: string;
  createCiphertextTemp(name: string): CiphertextTemp;
  publishCiphertext(temp: CiphertextTemp, finalName: string): void;
  assertPublished(finalName: string, fileIdentity: string): void;
  assertCurrent(): void;
  retireName(name: string, expected: string | undefined): boolean;
  sync(): void;
  close(): void;
}

export function openCheckedPublishDir(root: PublishBinding): CheckedDirectory {
  const binding = { ...root };
  const { adapter } = binding;
  const fd = openBound(binding);
  let closed = false;
  const temps = new WeakSet<CiphertextTemp>();
  const checkOpen = () => { if (closed) throw new Error("Checked directory closed"); };
  const assertCurrent = () => {
    checkOpen();
    closeSync(openBound(binding));
  };
  const assertPublished = (finalName: string, fileIdentity: string) => {
    assertCurrent();
    if (!OBJECT_NAME.test(finalName) || adapter.leafIdentity(fd, finalName) !== fileIdentity) {
      throw new Error("Synced-folder publication changed");
    }
  };
  return {
    identity: binding.destinationIdentity, rootIdentity: binding.rootIdentity,
    createCiphertextTemp(name) {
      checkOpen();
      if (!TEMP_NAME.test(name)) throw new Error("Invalid ciphertext temporary name");
      const leaf = adapter.createTemp(fd, name);
      try {
        const temp = ciphertextTemp(name, adapter.fdIdentity(leaf, false), leaf);
        temps.add(temp);
        return temp;
      } catch (error) {
        closeSync(leaf);
        throw error;
      }
    },
    publishCiphertext(temp, finalName) {
      assertCurrent();
      if (!temps.has(temp) || !OBJECT_NAME.test(finalName) ||
          temp.name !== `.${finalName}.tmp` || adapter.leafIdentity(fd, temp.name) !== temp.identity) {
        throw new Error("Synced-folder temporary changed");
      }
      adapter.publish(fd, temp.name, finalName);
      assertPublished(finalName, temp.identity);
    },
    assertPublished,
    assertCurrent,
    retireName(name, expected) {
      checkOpen();
      if (!OBJECT_NAME.test(name) && !TEMP_NAME.test(name)) throw new Error("Invalid ciphertext name");
      return expected === undefined ? adapter.leafIdentity(fd, name) === null : adapter.unlinkOwned(fd, name, expected);
    },
    sync() { checkOpen(); fsyncSync(fd); },
    close() { if (!closed) { closed = true; closeSync(fd); } },
  };
}

function ciphertextTemp(name: string, identity: string, fd: number): CiphertextTemp {
  let closed = false;
  const checkOpen = () => { if (closed) throw new Error("Ciphertext temporary closed"); };
  return {
    name, identity,
    async write(bytes) {
      checkOpen();
      for (let offset = 0; offset < bytes.length;) {
        const count = await new Promise<number>((resolve, reject) => {
          write(fd, bytes, offset, bytes.length - offset, null, (error, count) => error ? reject(error) : resolve(count));
        });
        if (count === 0) throw new Error("Short ciphertext write");
        offset += count;
      }
    },
    sync() {
      checkOpen();
      return new Promise<void>((resolve, reject) => fsync(fd, error => error ? reject(error) : resolve()));
    },
    close() { if (!closed) { closed = true; closeSync(fd); } },
  };
}
