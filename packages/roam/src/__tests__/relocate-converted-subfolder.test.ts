import { convertedFixture } from "./relocate-converted-fixture";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readLocal } from "@spider/db-core/roam/local-state";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";

async function movedFromSubfolder() {
  const f = await convertedFixture({ liveHub: true }), own = f.freshFolder();
  const subfolder = join(own.project, "packages");
  mkdirSync(subfolder);
  const lines = readFileSync(own.transcript, "utf8").split("\n");
  lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), cwd: subfolder });
  writeFileSync(own.transcript, lines.join("\n"));
  f.owners.get(own.id)![0].cwd = subfolder;

  // The destination has to approve the nested parent just like a real host.
  const parent = join(f.f.root, BOX, "workspaces", "after-upgrade");
  mkdirSync(parent, { mode: 0o700 });
  const stat = lstatSync(parent, { bigint: true });
  const global = f.f.sources.find(source => source.machine === BOX)!.globalRoot;
  const policyFile = join(global, "roam", "move-policy.json");
  const policy = JSON.parse(readFileSync(policyFile, "utf8"));
  policy.approvedParents.push({ path: parent, dev: String(stat.dev), ino: String(stat.ino), namePattern: "[a-z-]+" });
  const serialized = JSON.stringify(policy);
  writeFileSync(policyFile, serialized);
  writeFileSync(join(global, "roam", "move-policy.sha256"), createHash("sha256").update(serialized).digest("hex") + "\n");
  const moved = await f.hub.services.relocate({ sessionId: own.id, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX } } });
  if (!moved.ok) throw new Error("Move failed");
  expect(readLocal(f.hub.options.globalDb, "relocate-native-origin", own.id)).toMatchObject({ folder: { path: subfolder } });
  return { f, own, epoch: moved.value.home.epoch };
}

it("returns a subfolder agent when another linked folder is missing", async () => {
  const { f, own } = await movedFromSubfolder();
  const other = f.f.sources[0].projects[0].project;
  renameSync(other, `${other}-removed`);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: own.id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(own.id)?.map(owner => owner.machine)).toEqual([HUB]);
}, 120_000);

it("stops a subfolder agent when another linked folder is missing", async () => {
  const { f, own, epoch } = await movedFromSubfolder();
  const other = f.f.sources[0].projects[0].project;
  renameSync(other, `${other}-removed`);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.stop({ operationId: "stop-subfolder", sessionId: own.id, machineId: BOX, homeEpoch: epoch, mode: "graceful" });
  // The fixture cannot confirm a real Pi process exit.
  expect(result, JSON.stringify(result)).toMatchObject({ outcome: "pending", homeState: "stopped" });
  expect(await f.hub.homes.read(own.id)).toMatchObject({ state: "stopped", machineId: BOX });
}, 120_000);

it("refuses both return and Stop when the subfolder agent's own project is missing", async () => {
  const { f, own, epoch } = await movedFromSubfolder();
  renameSync(own.project, `${own.project}-removed`);
  const stops = f.stops.length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const returned = await f.hub.services.relocate({ sessionId: own.id, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: false });
  const stopped = await f.hub.services.stop({ operationId: "stop-own-subfolder-missing", sessionId: own.id,
    machineId: BOX, homeEpoch: epoch, mode: "graceful" });
  expect(stopped, JSON.stringify(stopped)).toMatchObject({ outcome: "refused" });
  expect(f.stops).toHaveLength(stops);
  expect(f.owners.get(own.id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(await f.hub.homes.read(own.id)).toMatchObject({ state: "running", machineId: BOX, epoch });
}, 120_000);
