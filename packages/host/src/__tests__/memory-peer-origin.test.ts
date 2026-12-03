import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { openDb, openDbReadOnly, setGlobalDbPathForTests } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { addMemory, getMemory } from "@spider/memory";
import spiderExtension from "../extension";
import { createHerdrDataSource } from "../herdr/data-source";
import type { Owner } from "../../../herdr/src/contracts";
import { createMemoryReviewDbs, decideMemoryReview, listMemoryReview } from "../herdr/memory-review";
import { renderSpiderResult } from "../render-result";
import { hostUnitPorts, withPiEvents } from "./fixtures/pi-events";

vi.mock("@spider/memory", async original => ({
  ...await original<typeof import("@spider/memory")>(), getReadyEmbedder: () => null, resolveEmbedder: async () => null,
}));

const HUB = "10000000-0000-4000-8000-000000000001";
const PEER = "20000000-0000-4000-8000-000000000002";
const ALIAS = "box-a.invalid";
const CONTENT = "Keep fixture labels short.";

function hubFixture(cleanup: (fn: () => void) => void, enrolled = true) {
  const hub = createReplica("global", HUB);
  cleanup(() => { setGlobalDbPathForTests(null); hub.close(); });
  setGlobalDbPathForTests(hub.db.raw.name);
  if (enrolled) {
    const roam = join(hub.root, "roam");
    mkdirSync(roam, { recursive: true, mode: 0o700 });
    writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
    writeFileSync(join(roam, "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
      coreUnit: "fixture.service", peers: [{ machineId: PEER, alias: ALIAS, node: "/fixture/node", pi: "/fixture/pi", cli: "/fixture/cli", core: "/fixture/core", globalRoot: "/fixture/global" }],
    }), { mode: 0o600 });
  }
  return hub;
}

async function receiveMemory(hub: ReturnType<typeof createReplica>, cleanup: (fn: () => void) => void, scope: "global" | "repo" = "global") {
  const source = createReplica(scope, PEER);
  const table = scope === "global" ? "global_memory" : "memory";
  cleanup(() => source.close());
  const { uuid } = addMemory(source.db, scope, { category: "convention", content: CONTENT, source: "user" });
  source.db.prepare(`UPDATE ${table} SET machine_id = ? WHERE uuid = ?`).run(HUB, uuid);
  enableMemoryCapture(source.db, source.storeKey);
  enableMemoryCapture(hub.db, hub.storeKey);
  const artifact = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: "memory-origin" }, { encode: (_entity, body) => body });
  const now = Date.now();
  const batch = await validateBatch(artifact, { storeKey: hub.storeKey, senderMachine: PEER, senderStream: artifact.header.senderStream, now });
  applyBatch(hub.db, batch, { hubMachine: HUB, now, sessionHome: () => null, effects: createReplicaEffects(() => {}) });
  expect(hub.db.prepare(`SELECT machine_id, source, status FROM ${table} WHERE uuid = ?`).get(uuid))
    .toEqual({ machine_id: HUB, source: "user", status: "staged" });
  return uuid;
}

function toolFixture(hub: ReturnType<typeof createReplica>, cleanup: (fn: () => void | Promise<void>) => void) {
  // The host resolves a real project in buildActionCtx. Keep its writes in this fixture.
  execFileSync("git", ["init", "-q"], { cwd: hub.root });
  const tools: Pick<ToolDefinition, "name" | "execute">[] = [];
  const shutdown: Array<(event: { reason: "quit" }, ctx: unknown) => unknown> = [];
  const ctx = { cwd: hub.root };
  const pi = withPiEvents({
    registerTool: (tool: Pick<ToolDefinition, "name" | "execute">) => tools.push(tool),
    on: (event: string, handler: (event: { reason: "quit" }, ctx: unknown) => unknown) => { if (event === "session_shutdown") shutdown.push(handler); },
  });
  cleanup(async () => { for (const close of shutdown) await close({ reason: "quit" }, ctx); });
  spiderExtension(pi as never, hostUnitPorts);
  const tool = tools.find(candidate => candidate.name === "spider")!;
  return (sub: string, uuid?: string) => tool.execute(sub, { action: "control", command: "memory", scope: "global", cwd: hub.root, sub, uuid }, undefined, undefined, ctx as never);
}

it("lists received memory under the enrolled alias in the tool output", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  const pending = await run("pending");
  expect(pending.details).toMatchObject([{ uuid, origin: ALIAS }]);
  expect(pending.content[0]).toMatchObject({ text: expect.stringContaining(ALIAS) });
});

it("shows the machine alias on the rendered pending card", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  await receiveMemory(hub, onTestFinished);
  const pending = await run("pending");
  for (const expanded of [false, true]) {
    const card = renderSpiderResult(pending, { expanded }, {}, { args: { action: "control", command: "memory", sub: "pending" } });
    expect(card.render(120).join("\n")).toContain(`From ${ALIAS}`);
  }
});

it("lets the agent reject received memory but not approve it", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  const approval = await run("approve", uuid);
  expect(approval.content[0]).toMatchObject({ text: expect.stringMatching(/^Error:.*box-a\.invalid.*ask the user.*memory review/i) });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("staged");
  expect((await run("reject", uuid)).details).toMatchObject({ ok: true, uuid });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("rejected");
});

it("lists the persisted origin for Herdr and lets the user approve that memory", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  const dbs = createMemoryReviewDbs();
  expect(listMemoryReview(dbs, []).items).toMatchObject([{ uuid, content: CONTENT, origin: ALIAS }]);
  expect(decideMemoryReview(dbs, "approve", { scope: "global", repoKey: null, uuid })).toEqual({ ok: true, op: "approve", uuid });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("active");
});

it("publishes the peer alias on Herdr approval previews", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const runs = createReplica("worktree", HUB);
  onTestFinished(() => runs.close());
  const feed = createHerdrDataSource({
    resolveRunDb: () => ({ db: openDbReadOnly(runs.db.raw.name)!, dbPath: runs.db.raw.name }),
    openApprovalDbs: () => ({ global: openDbReadOnly(hub.db.raw.name)!, repo: null }),
    runEvents: { on: () => () => {} }, scheduler: { listTriggers: () => [], subscribe: () => () => {} },
    readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    readConfig: () => ({ limits: { auxiliaryPanes: 2, completedRows: 10, completedHours: 24 } }), clock: () => 1,
  });
  onTestFinished(() => feed.dispose());
  const uuid = await receiveMemory(hub, onTestFinished);
  const owner: Owner = { sessionId: "fixture" as Owner["sessionId"], generation: "g" as Owner["generation"],
    terminal: { coreId: "core" as never, terminalId: "terminal" as never, address: "terminal" as never, socket: "/fixture/socket", sessionNamespace: "fixture" },
    cwd: hub.root, sessionFile: null, name: "Fixture" };
  expect((await feed.snapshot(owner)).approvals).toMatchObject([{ uuid, preview: CONTENT, origin: ALIAS }]);
});

it("reads the repository memory origin from the repository store", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const repo = createReplica("repo", HUB);
  onTestFinished(() => repo.close());
  const uuid = await receiveMemory(repo, onTestFinished, "repo");
  const dbs = {
    openGlobal: () => openDbReadOnly(hub.db.raw.name)!,
    readRepo: () => openDbReadOnly(repo.db.raw.name)!,
    writeRepo: () => openDb(repo.db.raw.name, { fileMustExist: true }),
  };
  const repoKey = "fixture-repo";
  expect(listMemoryReview(dbs, [repoKey]).items).toMatchObject([{ uuid, scope: "repo", repoKey, origin: ALIAS }]);
  expect(decideMemoryReview(dbs, "approve", { scope: "repo", repoKey, uuid })).toEqual({ ok: true, op: "approve", uuid });
  expect(getMemory(repo.db, "repo", uuid)?.status).toBe("active");
});

it("falls back to the recorded machine ID when the alias is unavailable", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished, false);
  const run = toolFixture(hub, onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  expect((await run("pending")).details).toMatchObject([{ uuid, origin: PEER }]);
  expect((await run("approve", uuid)).content[0]).toMatchObject({ text: expect.stringContaining(PEER) });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("staged");
});

it("keeps local approvals unchanged, including after the hub edits a received row", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  const { uuid: local } = addMemory(hub.db, "global", { category: "convention", content: "Keep fixture names distinct.", status: "staged" });
  const received = await receiveMemory(hub, onTestFinished);
  const before = (await run("pending")).details as Array<{ uuid: string; origin?: string }>;
  expect(before.find(row => row.uuid === local)).not.toHaveProperty("origin");
  expect(before.find(row => row.uuid === received)).toHaveProperty("origin", ALIAS);
  hub.db.prepare("UPDATE global_memory SET content = ? WHERE uuid = ?").run("Use short labels for fixtures.", received);
  const after = (await run("pending")).details as Array<{ uuid: string; origin?: string }>;
  expect(after.find(row => row.uuid === received)).not.toHaveProperty("origin");
  for (const uuid of [local, received]) {
    expect((await run("approve", uuid)).details).toMatchObject({ uuid, status: "active" });
  }
});
