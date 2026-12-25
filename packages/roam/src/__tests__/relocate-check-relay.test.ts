import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";

it("does not join stores or claim a final folder when checking a relay", async () => {
  const f = await convertedFixture({ liveHub: true });
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  const sourceStore = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  sourceStore.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('check-writer',?,'worker','waiting')").run(OLD);
  const target = f.runtimes.get(OTHER)!;
  const links = () => target.options.globalDb.prepare("SELECT * FROM roam_store_links ORDER BY store_key").all();
  const claims = () => {
    const path = join(target.options.root, "roam", "move-folders");
    return existsSync(path) ? readdirSync(path).sort() : [];
  };
  const home = await f.hub.homes.read(OLD), beforeLinks = links(), beforeClaims = claims();
  const beforeStops = [...f.stops], beforeLaunches = [...f.launches], beforeJoins = [...f.joinCalls];
  const kinds: string[] = [];
  f.onCall(kind => kinds.push(kind));
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocateCheck!({ sessionId: OLD, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { sourceMachine: BOX, destinationMachine: OTHER,
    folder: join(f.f.root, OTHER, "workspaces", "project"), sourceState: expect.any(String),
    writers: expect.arrayContaining([expect.stringContaining("check-writer")]),
    notChecked: expect.arrayContaining([expect.stringContaining("Store joins")]) } });
  expect(await f.hub.homes.read(OLD)).toEqual(home);
  expect(links()).toEqual(beforeLinks);
  expect(claims()).toEqual(beforeClaims);
  expect(existsSync(join(f.f.root, OTHER, "workspaces", "project"))).toBe(false);
  expect(f.joinCalls).toEqual(beforeJoins);
  expect(f.stops).toEqual(beforeStops);
  expect(f.launches).toEqual(beforeLaunches);
  expect(kinds).toEqual(["check-hello", "check-hello", "check-source", "check-destination"]);
}, 90_000);
