import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { commitChange } from "@spider/ledger";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OTHER, convertedFixture, sessionData } from "./relocate-converted-fixture";

it("relays an unreleased joined folder through the stopped hub", async () => {
  const f = await convertedFixture({ liveHub: true });
  const session = f.freshFolder();
  const first = await f.hub.services.relocate({ sessionId: session.id, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!first.ok || "stop" in first.value || first.value.placement.version !== 1) throw new Error("Expected a running context placement");
  const key = first.value.placement.stores[0];
  const box = f.runtimes.get(BOX)!.options.ledger!.open(key);
  commitChange(box, { project: key, sessionId: session.id }, { op: "add", operationId: "box-work",
    goal: "Work on the first box", doneWhen: "Recorded", next: "Move" });
  const owner = f.owners.get(session.id)?.[0];
  if (!owner || owner.machine !== BOX) throw new Error("Expected the running box owner");
  const tail = JSON.stringify({ type: "message", id: "joined-tail", parentId: "reply", timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "work before relay" }] } }) + "\n";
  appendFileSync(owner.file, tail);
  const rows = sessionData(box.raw.name, session.id), beforeLaunches = f.launches.length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: session.id, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.launches.slice(beforeLaunches).filter(item => item.id === session.id).map(item => item.machine)).toEqual([OTHER]);
  expect(f.owners.get(session.id)?.map(item => item.machine)).toEqual([OTHER]);
  expect(f.joinCalls.some(item => item.machine === OTHER && item.key === key)).toBe(true);
  expect(sessionData(f.runtimes.get(OTHER)!.options.ledger!.open(key).raw.name, session.id)).toEqual(rows);
  const target = f.owners.get(session.id)?.[0];
  if (!target) throw new Error("Expected the final owner");
  expect(readFileSync(target.file, "utf8")).toContain(tail);
}, 90_000);
