import { expect, it, vi } from "vitest";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import * as idLock from "@spider/herdr/sessions/id-lock";
import * as local from "../relocate/local";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("rechecks a restarted box owner and completes the first move", async () => {
  const { f, id, box, file, project, work, before } = await boxBorn();
  let dropped = false;
  f.onReply(kind => { if (!dropped && kind === "source") { dropped = true; throw new Error("Source reply lost"); } });
  const first = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(dropped).toBe(true); expect(first).toMatchObject({ ok: false, step: "check", home: null });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(readLocal(f.hub.options.globalDb, "relocate-box-origin", id)).toBeDefined();
  expect(readLocal(box.options.globalDb, "relocate-box-origin", id)).toBeDefined();
  const original = readLocal<Record<string, unknown>>(box.options.globalDb, "participant-origin", id)!;
  const pid = 83077, startIdentity = "restarted-fixture-process";
  box.options.globalDb.raw.transaction(() => writeLocal(box.options.globalDb, "participant-origin", id, { ...original, pid, startIdentity, stopped: false })).immediate();
  f.owners.set(id, [{ machine: BOX, pid, cwd: project, file, epoch: 1 }]);
  const inspect = vi.mocked(idLock.inspectIdLock).getMockImplementation()!;
  vi.mocked(idLock.inspectIdLock).mockImplementation(async (...args) => {
    const lock = await inspect(...args);
    return lock?.identity.pid === pid ? { ...lock, identity: { ...lock.identity, startIdentity } } : lock;
  });
  const probe = vi.mocked(local.probeLocalProcess).getMockImplementation()!;
  vi.mocked(local.probeLocalProcess).mockImplementation(async processId => processId === pid
    ? { kind: "live", startIdentity, pi: true } : probe(processId));
  f.onReply(() => {});
  const retry = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(readLocal(box.options.globalDb, "relocate-box-origin", id)).toMatchObject({ owner: { pid, startIdentity } });
  expect(readLocal(f.hub.options.globalDb, "relocate-box-origin", id)).toMatchObject({ candidate: { owner: { pid, startIdentity } } });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
