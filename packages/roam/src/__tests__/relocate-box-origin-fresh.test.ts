import { freshBoxBorn, BOX, HUB, sessionData } from "./relocate-box-origin-linked-fixture";
import { OTHER } from "./relocate-converted-fixture";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDbReadOnly } from "@spider/db-core";
import { openLinkedStore, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { commitChange } from "@spider/ledger";

function transcriptBody(file: string) {
  return readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type !== "session");
}
function repoMemory(db: Parameters<typeof verifyStoreLink>[0], key: Parameters<typeof verifyStoreLink>[1], uuid: string) {
  const repo = openLinkedStore(db, verifyStoreLink(db, key), openDbReadOnly);
  try { return repo.prepare("SELECT uuid,content FROM memory WHERE uuid=?").get(uuid); }
  finally { repo.close(); }
}

it("checks a fresh folder without writes, moves to the Mac and returns to the box", async () => {
  const { f, id, box, root, work, keys, file, task, memory, before } = await freshBoxBorn();
  const expected = join(f.f.root, HUB, "workspaces", "box-new"), originalBody = transcriptBody(file);
  const catalog = f.hub.options.globalDb, beforeCheck = catalog.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all();
  const checked = await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: HUB });
  expect(checked, JSON.stringify(checked)).toMatchObject({ ok: true, value: { folder: expected } });
  expect(existsSync(expected)).toBe(false);
  expect(catalog.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all()).toEqual(beforeCheck);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  const incoming = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(incoming, JSON.stringify(incoming)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" }, placement: { cwd: expected } } });
  if (!incoming.ok || !("placement" in incoming.value)) throw new Error("move failed");
  expect(transcriptBody(incoming.value.placement.file).slice(0, originalBody.length)).toEqual(originalBody);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  const hubWork = f.hub.options.ledger!.open(keys.worktree);
  expect(sessionData(hubWork.raw.name, id)).toEqual(before);
  expect(repoMemory(catalog, keys.repo, memory.uuid)).toMatchObject({ content: "Fresh box repository memory" });
  commitChange(hubWork, { project: keys.worktree, sessionId: id }, { op: "record", id: task.id,
    operationId: "fresh-hub-edit", expectedRevision: task.revision, checkpoint: "Edited on the Mac" });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const afterEdit = sessionData(hubWork.raw.name, id);
  expect(sessionData(work.raw.name, id)).toEqual(afterEdit);
  const back = await f.hub.services.relocate({ sessionId: id, destinationMachine: BOX });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!back.ok || !("placement" in back.value)) throw new Error("return failed");
  expect(back.value.placement.cwd).not.toBe(root);
  expect(existsSync(join(root, ".spider"))).toBe(false);
  expect(transcriptBody(back.value.placement.file).slice(0, originalBody.length)).toEqual(originalBody);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(box.options.ledger!.open(keys.worktree).raw.name, id)).toEqual(afterEdit);
}, 90_000);

it("moves a fresh box session directly to another box without launching it on the Mac", async () => {
  const { f, id, work, keys, file, memory, before } = await freshBoxBorn({ liveHub: true });
  const originalBody = transcriptBody(file);
  const checked = await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: OTHER });
  expect(checked, JSON.stringify(checked)).toMatchObject({ ok: true });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" },
    placement: { cwd: checked.ok ? checked.value.folder : null } } });
  if (!result.ok || !("placement" in result.value)) throw new Error("relay failed");
  expect(transcriptBody(result.value.placement.file).slice(0, originalBody.length)).toEqual(originalBody);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([OTHER]);
  expect(f.launches.filter(launch => launch.machine === HUB)).toEqual([]);
  for (const machine of [BOX, OTHER]) for (let round = 0; round < 2; round++)
    expect((await f.hub.sync.sync(machine)).filter(row => row.code !== 0)).toEqual([]);
  const destination = f.runtimes.get(OTHER)!;
  expect(sessionData(destination.options.ledger!.open(keys.worktree).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
  expect(repoMemory(destination.options.globalDb, keys.repo, memory.uuid)).toMatchObject({ content: "Fresh box repository memory" });
}, 90_000);
