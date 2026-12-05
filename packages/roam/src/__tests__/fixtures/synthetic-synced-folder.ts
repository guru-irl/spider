import { mkdirSync, mkdtempSync, realpathSync, rmSync, constants } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, onTestFinished } from "vitest";
import { buildSyncedFolderWriter } from "../../../../../scripts/build-synced-folder-writer.mjs";
import { inspectPublishDirectory, loadPublishAdapter } from "../../synced-folder/checked-writer.js";
import { ObjectLedger, type ObjectScope } from "../../synced-folder/ledger.js";
import type { CheckedObjectReader, ObjectClock, ObjectPublisher, Quarantine, SealSource } from "../../synced-folder/object.js";

export const scope: ObjectScope = {
  kind: "move", operation: "move-1", source: "source.invalid", destination: "peer.invalid",
  enrollment: "grant-1", artifactDigest: "a".repeat(64), generation: 1,
};

let install: string;
let adapter: ReturnType<typeof loadPublishAdapter>;
beforeAll(() => {
  install = mkdtempSync(join(tmpdir(), "synced-writer-build-"));
  adapter = loadPublishAdapter(buildSyncedFolderWriter(join(install, "checked-writer.node")));
});
afterAll(() => { if (install) rmSync(install, { recursive: true, force: true }); });

export function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

interface ManualClock extends ObjectClock {
  advance(by: number): void;
  timer(): Promise<void>;
  advanceNext(): void;
  expire(): void;
}

export function manualClock(): ManualClock {
  let now = 0;
  const timers = new Map<number, { at: number; wake: () => void }>();
  let id = 0;
  let changed = deferred<void>();
  const next = () => [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
  const advance = (by: number) => {
    now += by;
    for (let timer = next(); timer && timer[1].at <= now; timer = next()) {
      timers.delete(timer[0]);
      timer[1].wake();
    }
  };
  return {
    now: () => now,
    schedule(delay, wake) {
      const token = id++;
      timers.set(token, { at: now + delay, wake });
      changed.resolve();
      changed = deferred<void>();
      return () => { timers.delete(token); };
    },
    advance,
    async timer() {
      // Verification has one attempt deadline. A second timer means the current read is drained.
      while (timers.size < 2) await changed.promise;
    },
    advanceNext() {
      const timer = next();
      if (!timer) throw new Error("No manual timer");
      advance(timer[1].at - now);
    },
    expire() { advance(180_000); },
  } satisfies ObjectClock & { advance(by: number): void; timer(): Promise<void>; advanceNext(): void; expire(): void };
}

export function bytes(data: Buffer): SealSource {
  let offset = 0;
  return { byteLength: data.length, async read(buffer) {
    const count = data.copy(buffer, 0, offset, Math.min(data.length, offset + buffer.length));
    offset += count;
    return count;
  } };
}

interface SyncedFolderFixture {
  root: string;
  destination: string;
  replica: string;
  ledger: ObjectLedger;
  publisher: ObjectPublisher;
  quarantine: Quarantine;
  reader: CheckedObjectReader;
  reserved(): number;
  clock: ManualClock;
}

export async function fixture(): Promise<SyncedFolderFixture> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "synced-folder-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const makeDir = (parent: string, name: string) => {
    const directory = join(parent, name);
    mkdirSync(directory, { mode: 0o700 });
    return directory;
  };
  const approved = makeDir(root, "approved");
  const destination = makeDir(approved, "peer");
  const replica = makeDir(root, "replica");
  const ledger = new ObjectLedger(makeDir(root, "ledger"));
  const publisher = { ledger, binding: { adapter, rootPath: approved, rootIdentity: inspectPublishDirectory(adapter, approved),
    destination: "peer", destinationIdentity: inspectPublishDirectory(adapter, destination) } };
  let reserved = 0;
  const quarantine: Quarantine = { directory: makeDir(root, "quarantine"), async reserve(rawBytes) {
    reserved += rawBytes;
    return () => { reserved -= rawBytes; };
  } };
  const reader: CheckedObjectReader = async name => {
    let file;
    try { file = await open(join(replica, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "pending" };
      return { kind: "unsafe" };
    }
    if (!(await file.stat()).isFile()) {
      await file.close();
      return { kind: "unsafe" };
    }
    return { kind: "file", file: {
      async read(buffer) { return (await file.read(buffer, 0, buffer.length, null)).bytesRead; },
      close: () => file.close(),
    } };
  };
  return { root, destination, replica, ledger, publisher, quarantine, reader, reserved: () => reserved, clock: manualClock() };
}
