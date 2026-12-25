import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as processes from "../relocate/local-process";
import * as hc from "@spider/herdr/client/hc";
import type { CoreId } from "@spider/herdr/contracts";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { convertedFixture, sessionData } from "./relocate-converted-fixture";

it("moves a session from an approved parent to a separate child and back", async () => {
  const f = await convertedFixture({ liveHub: true }), own = f.freshFolder();
  // The fixture owns the process inventory; do not scan real Pi processes.
  vi.spyOn(processes, "locklessPiInCheckout").mockImplementation(async (checkout, scope) =>
    (f.owners.get(scope.sessionId) ?? []).filter(owner => owner.cwd === checkout).map(owner => `PID ${owner.pid} (pi; this session)`));
  // No restored shell exists in the in-memory terminal model.
  vi.spyOn(hc, "observeCoreIdentity").mockResolvedValue({ coreId: "fixture-core" as CoreId, socket: "/fixture/socket", sessionNamespace: "fixture" });
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, args) => {
    if (args[0] !== "get") throw new Error("Unexpected terminal query");
    return { address: "fixture-terminal", state: "finished", labels: {} };
  });
  const sourceParent = join(f.f.root, HUB, "workspaces");
  const lines = readFileSync(own.transcript, "utf8").split("\n");
  lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), cwd: sourceParent });
  writeFileSync(own.transcript, lines.join("\n"));
  f.owners.get(own.id)![0].cwd = sourceParent;

  const destinationParent = join(f.f.root, BOX, "workspaces");
  const existing = join(destinationParent, "unrelated");
  mkdirSync(existing); writeFileSync(join(existing, "keep"), "unchanged");
  const global = f.f.sources.find(source => source.machine === BOX)!.globalRoot;
  const policyFile = join(global, "roam", "move-policy.json");
  const policy = JSON.parse(readFileSync(policyFile, "utf8"));
  policy.approvedParents[0].namePattern = "[a-z0-9-]+";
  const serialized = JSON.stringify(policy);
  writeFileSync(policyFile, serialized);
  writeFileSync(join(global, "roam", "move-policy.sha256"), createHash("sha256").update(serialized).digest("hex") + "\n");
  const before = sessionData(own.projectFile, own.id);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const out = await f.hub.services.relocate({ sessionId: own.id, destinationMachine: BOX });
  expect(out, JSON.stringify({ out, stops: f.stops, launches: f.launches })).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!out.ok || !("placement" in out.value)) throw new Error("Move did not return a placement");
  const placement = out.value.placement;
  expect(placement.cwd).toMatch(new RegExp(`^${destinationParent}/roam-[0-9a-f]{16}$`));
  expect(lstatSync(placement.cwd).isDirectory()).toBe(true);
  expect(readdirSync(placement.cwd)).toEqual([]);
  expect(readFileSync(join(existing, "keep"), "utf8")).toBe("unchanged");
  expect(f.owners.get(own.id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(sessionData(f.runtimes.get(BOX)!.options.ledger!.open(placement.stores[0]).raw.name, own.id)).toEqual(before);
  expect(readFileSync(placement.file, "utf8")).toContain("destination folder may be empty or contain different files");
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: own.id, destinationMachine: HUB });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(own.id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(sessionData(own.projectFile, own.id)).toEqual(before);
}, 90_000);
