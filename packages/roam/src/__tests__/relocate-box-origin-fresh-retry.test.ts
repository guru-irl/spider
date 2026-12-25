import { freshBoxBorn, BOX, HUB, sessionData } from "./relocate-box-origin-linked-fixture";
import { expect, it } from "vitest";
import { readBoxLanding } from "@spider/db-core/roam/repo-map";
import { readStoreLink } from "@spider/db-core/roam/store-links";

it("retries a committed join with the same operation and reserved folder", async () => {
  const { f, id, work, keys, before } = await freshBoxBorn();
  f.dropNextJoinReply();
  const first = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(first).toMatchObject({ ok: false, step: "check", home: null });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(await f.hub.homes.read(id)).toBeNull();
  const saved = readBoxLanding(f.hub.options.globalDb, keys.worktree), joins = [...f.joinCalls];
  expect(saved).toBeDefined(); expect(joins).toHaveLength(1);
  expect(joins[0].key).toBe(keys.repo);
  const beforeLinks = [readStoreLink(f.hub.options.globalDb, keys.worktree), readStoreLink(f.hub.options.globalDb, keys.repo)];
  const retry = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" }, placement: { cwd: saved!.folder.path } } });
  expect(f.joinCalls.filter(call => call.key === keys.repo).map(call => call.id)).toEqual([joins[0].id, joins[0].id]);
  expect([readStoreLink(f.hub.options.globalDb, keys.worktree), readStoreLink(f.hub.options.globalDb, keys.repo)]).toEqual(beforeLinks);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(work.raw.name, id)).toEqual(before);
  expect(sessionData(f.hub.options.ledger!.open(keys.worktree).raw.name, id)).toEqual(before);
}, 90_000);
