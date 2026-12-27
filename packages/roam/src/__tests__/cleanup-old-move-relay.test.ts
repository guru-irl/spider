import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BOX, HUB } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OTHER, PARENT, convertedFixture } from "./relocate-converted-fixture";
import { sweepOldMoveCopies } from "../relocate/move-copies";
import { parseMoveId, sessionArtifactForMove } from "../relocate/journal";

it("retains the first relay leg until a later leg has a saved result", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  expect(await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX })).toMatchObject({ ok: true });
  const journal = f.hub.options.journal, record = journal.record.bind(journal);
  let first = "";
  vi.spyOn(journal, "record").mockImplementation((moveId, action, data) => {
    const result = record(moveId, action, data);
    const home = (data.result as { home?: { state?: string } } | undefined)?.home;
    if (!first && action === "done" && home?.state === "stopped") { first = moveId; f.offline.add(OTHER); }
    return result;
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const interrupted = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(interrupted.ok).toBe(false);
  parseMoveId(first);
  const root = join(f.hub.options.root, "roam", "staging"), transcript = sessionArtifactForMove(first);
  const pools = [join(root, "outgoing"), ...[HUB, BOX, OTHER].map(machine => join(root, "incoming", machine, "artifacts"))];
  const copies = pools.flatMap(pool => [first, transcript, `tail-${transcript}`].map(name => join(pool, name))).filter(existsSync);
  expect(copies.length).toBeGreaterThan(0);
  await sweepOldMoveCopies(f.hub.options.root, f.hub.options.config, Date.now());
  for (const copy of copies) expect(existsSync(copy)).toBe(true);
  f.offline.delete(OTHER);
  const finished = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(finished, JSON.stringify(finished)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  await sweepOldMoveCopies(f.hub.options.root, f.hub.options.config, Date.now());
  for (const copy of copies) expect(existsSync(copy)).toBe(false);
}, 90_000);
