import { EventEmitter } from "node:events";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { createSupervisorEvents } from "../production-supervisor";
import { mainSharedLockOwner } from "./fixtures/main-lock";

function idleCore(unsubscribe = () => {}, dispose = () => {}): Parameters<typeof createSupervisorEvents>[1] {
  return { events: () => ({
    ready: Promise.resolve(), async lookup() { return null; }, subscribe: () => unsubscribe, dispose,
  }) };
}

it("disposing a supervisor subscription leaves the catalog's SQLite main lock in place", async () => {
  const fixture = createReplica("global", "00000000-0000-4000-8000-000000000001");
  let dispose: (() => void) | undefined;
  onTestFinished(() => { try { dispose?.(); } finally { fixture.close(); } });
  const file = fixture.db.raw.name;
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  dispose = createSupervisorEvents(file, idleCore()).subscribe(() => {});
  // Let libuv register the watcher before disposing it. kqueue file watches
  // hold a real descriptor for the watched inode on Darwin.
  await setImmediate();
  const stop = dispose;
  dispose = undefined;
  stop();
  await setImmediate();
  expect(mainSharedLockOwner(file)).toBe(process.pid);
});

it("re-reads after watch registration and for SQLite notices without watching the file", async () => {
  const fixture = createReplica("global", "00000000-0000-4000-8000-000000000001");
  type Notice = (event: string, name: string | null) => void;
  const watchers: { path: string; notice: Notice; close: () => void }[] = [];
  const watch = vi.spyOn(nodeFs, "watch").mockImplementation(((path: string, _options: unknown, notice: Notice) => {
    const close = vi.fn();
    watchers.push({ path, notice, close });
    return Object.assign(new EventEmitter(), { close });
  }) as unknown as typeof nodeFs.watch);
  syncBuiltinESMExports();
  let stop: (() => void) | undefined;
  onTestFinished(() => {
    try { stop?.(); } finally { watch.mockRestore(); syncBuiltinESMExports(); fixture.close(); }
  });
  const file = fixture.db.raw.name, name = basename(file);
  const read = vi.fn(() => fixture.db.prepare("SELECT value FROM watch_state").get());
  fixture.db.raw.exec("CREATE TABLE watch_state(value INTEGER); INSERT INTO watch_state VALUES (0)");
  const unsubscribe = vi.fn(), dispose = vi.fn();
  stop = createSupervisorEvents(file, idleCore(unsubscribe, dispose)).subscribe(read);
  fixture.db.raw.exec("UPDATE watch_state SET value = 1");
  await setImmediate();
  expect(read).toHaveBeenCalledOnce();
  expect(read).toHaveReturnedWith({ value: 1 });
  read.mockClear();
  expect(watchers.map(watcher => watcher.path)).toEqual([dirname(file)]);
  const [folder] = watchers;
  folder.notice("change", "not-the-database");
  expect(read).not.toHaveBeenCalled();
  folder.notice("change", `${name}-wal`);
  folder.notice("rename", name);
  folder.notice("change", null);
  expect(read).toHaveBeenCalledTimes(3);
  expect(watchers).toHaveLength(1);
  stop(); stop = undefined;
  folder.notice("change", name);
  expect(read).toHaveBeenCalledTimes(3);
  expect(folder.close).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
});
