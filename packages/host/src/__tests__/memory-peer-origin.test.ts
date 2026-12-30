import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  installLedgerSchema,
  installLedgerPublicationSchema,
  openDb,
  openDbReadOnly,
  openRepo,
  paths,
  resolveProject,
  setGlobalDbPathForTests,
  installLedgerReviewSchema,
} from "@spider/db-core";
import { runHerdrCli } from "@spider/herdr/setup/cli";
import { createReplica } from "@spider/db-core/testutil";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { addMemory, getMemory, tagMemory } from "@spider/memory";
import spiderExtension from "../extension";
import { createHerdrDataSource } from "../herdr/data-source";
import type { Owner } from "../../../herdr/src/contracts";
import { createMemoryReviewDbs, decideMemoryReview, listMemoryReview } from "../herdr/memory-review";
import { createProductionHerdrCliPorts } from "../herdr/ports";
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

type MemoryStore = Pick<ReturnType<typeof createReplica>, "db" | "storeKey">;

async function applyMemoryFrom(source: MemoryStore, hub: MemoryStore) {
  const artifact = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: randomUUID() }, { encode: (_entity, body) => body });
  const now = Date.now();
  const batch = await validateBatch(artifact, { storeKey: hub.storeKey, senderMachine: PEER, senderStream: artifact.header.senderStream, now });
  applyBatch(hub.db, batch, { hubMachine: HUB, now, sessionHome: () => null, effects: createReplicaEffects(() => {}) });
}

async function receiveMemory(hub: MemoryStore, cleanup: (fn: () => void) => void, scope: "global" | "repo" = "global") {
  const source = createReplica(scope, PEER);
  const table = scope === "global" ? "global_memory" : "memory";
  cleanup(() => source.close());
  const { uuid } = addMemory(source.db, scope, { category: "convention", content: CONTENT, source: "user", status: "staged" });
  source.db.prepare(`UPDATE ${table} SET machine_id = ? WHERE uuid = ?`).run(HUB, uuid);
  enableMemoryCapture(source.db, source.storeKey);
  enableMemoryCapture(hub.db, hub.storeKey);
  await applyMemoryFrom(source, hub);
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
    on: (event: string, handler: (event: { reason: "quit" }, ctx: unknown) => unknown) => {
      if (event === "session_shutdown") shutdown.push(handler);
      return () => { const index = shutdown.indexOf(handler); if (index >= 0) shutdown.splice(index, 1); };
    },
  });
  cleanup(async () => { for (const close of shutdown) await close({ reason: "quit" }, ctx); });
  spiderExtension(pi as never, hostUnitPorts);
  const tool = tools.find(candidate => candidate.name === "spider")!;
  return (sub: string, uuid?: string, scope: "global" | "repo" = "global") =>
    tool.execute(sub, { action: "control", command: "memory", scope, cwd: hub.root, sub, uuid }, undefined, undefined, ctx as never);
}

async function approveViaCli(root: string, uuid: string, env: NodeJS.ProcessEnv) {
  const ports = createProductionHerdrCliPorts(root, { ...env, SPIDER_GLOBAL_ROOT: root });
  let output = "";
  try {
    const exitCode = await runHerdrCli(["memory", "approve", "--scope", "global", "--uuid", uuid], {
      ...ports, stdout: text => { output += text; },
    });
    return { exitCode, reply: JSON.parse(output) };
  } finally { await ports.dispose(); }
}

it("lists received memory under the enrolled alias in the tool output", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  const pending = await run("pending");
  expect(pending.details).toMatchObject([{ uuid, origin: ALIAS }]);
  expect((pending.details as unknown[])[0]).not.toHaveProperty("machineId");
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
  expect(approval.content[0]).toMatchObject({ text: expect.stringMatching(/^Error:.*box-a\.invalid.*ask the user.*shell.*Review memories/i) });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("staged");
  expect((await run("reject", uuid)).details).toMatchObject({ ok: true, uuid });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("rejected");
});

it("refuses repo memory approval through the tool when the text came from a peer", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const previousRoot = paths.globalRoot;
  onTestFinished(() => { paths.globalRoot = previousRoot; });
  paths.globalRoot = hub.root;
  const run = toolFixture(hub, onTestFinished);
  const db = openRepo(resolveProject(hub.root));
  onTestFinished(() => db.close());
  const uuid = await receiveMemory({ db, storeKey: "repo:fixture-repo" }, onTestFinished, "repo");
  expect(await run("approve", uuid, "repo")).toMatchObject({ isError: true,
    content: [{ text: expect.stringMatching(/^Error:.*box-a\.invalid.*shell.*Review memories/i) }],
  });
  expect(getMemory(db, "repo", uuid)?.status).toBe("staged");
});

it.for([
  ["PI_CODING_AGENT", { PI_CODING_AGENT: "true" }],
  ["PI_SUBAGENT_CHILD", { PI_SUBAGENT_CHILD: "1" }],
  ["PI_SPIDER_TOP_SESSION_ID", { PI_SPIDER_TOP_SESSION_ID: "fixture-session" }],
] as const)("refuses CLI approval of peer text from an agent shell marked by %s", async ([_marker, env], { onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  expect(await approveViaCli(hub.root, uuid, env)).toMatchObject({ exitCode: 1,
    reply: { ok: false, message: expect.stringMatching(/shell.*Review memories/i) },
  });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("staged");
});

it("approves peer text through the CLI from a human shell", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  expect(await approveViaCli(hub.root, uuid, {})).toEqual({ exitCode: 0, reply: { ok: true, op: "approve", uuid } });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("active");
});

it("still approves local text through the CLI from an agent shell", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const { uuid } = addMemory(hub.db, "global", { category: "convention", content: CONTENT, status: "staged" });
  expect(await approveViaCli(hub.root, uuid, { PI_CODING_AGENT: "true" })).toEqual({ exitCode: 0, reply: { ok: true, op: "approve", uuid } });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("active");
});

it("lists the persisted origin for Herdr and lets the user approve that memory", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  const dbs = createMemoryReviewDbs();
  expect(listMemoryReview(dbs, []).items).toMatchObject([{ uuid, content: CONTENT, origin: ALIAS }]);
  expect(decideMemoryReview(dbs, "approve", { scope: "global", repoKey: null, uuid }, "agent"))
    .toMatchObject({ ok: false, code: "peer-approval-required", message: expect.stringMatching(/shell.*Review memories/i) });
  expect(decideMemoryReview(dbs, "approve", { scope: "global", repoKey: null, uuid }, "user")).toEqual({ ok: true, op: "approve", uuid });
  expect(getMemory(hub.db, "global", uuid)?.status).toBe("active");
});

it("publishes the peer alias on Herdr approval previews", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const runs = createReplica("worktree", HUB);
  onTestFinished(() => runs.close());
  installLedgerSchema(runs.db);
  installLedgerReviewSchema(runs.db);
  installLedgerPublicationSchema(runs.db);
  runs.db.prepare("INSERT INTO sessions(id, started_at, origin_machine) SELECT ?, ?, machine_id FROM roam_meta").run("fixture", 1);
  const feed = createHerdrDataSource({
    resolveRunDb: () => ({ db: openDbReadOnly(runs.db.raw.name)!, dbPath: runs.db.raw.name,
      ledgerOwner: { project: runs.storeKey, sessionId: "fixture" } }),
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
  const snapshot = await feed.snapshot(owner);
  expect(snapshot.approvals).toMatchObject([{ uuid, preview: CONTENT, origin: ALIAS }]);
  expect(snapshot.ledger).toMatchObject({ ready: true, active: 0, total: 0 });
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
  expect(decideMemoryReview(dbs, "approve", { scope: "repo", repoKey, uuid }, "user")).toEqual({ ok: true, op: "approve", uuid });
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

it.for([
  ["a tag edit", (hub: ReturnType<typeof createReplica>, uuid: string) => tagMemory(hub.db, uuid, null)],
  ["a byte-identical content rewrite", (hub: ReturnType<typeof createReplica>, uuid: string) => {
    hub.db.prepare("UPDATE global_memory SET content = ?, updated_at = created_at + 1 WHERE uuid = ?").run(CONTENT, uuid);
  }],
] as const)("keeps peer text in user approval after %s", async ([_edit, touch], { onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  touch(hub, uuid);
  expect(hub.db.prepare("SELECT origin_machine FROM roam_versions WHERE entity = 'global_memory' AND row_key = ?").get(uuid))
    .toEqual({ origin_machine: HUB });
  const approval = await run("approve", uuid);
  expect(approval.content[0]).toMatchObject({ text: expect.stringMatching(/^Error:.*box-a\.invalid.*ask the user/i) });
  expect(getMemory(hub.db, "global", uuid)).toMatchObject({ status: "staged", content: CONTENT });
  expect((await run("pending")).details).toMatchObject([{ uuid, origin: ALIAS }]);
});

it("ignores a losing version when finding the origin of unchanged peer text", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  const older = createReplica("global", PEER);
  onTestFinished(() => older.close());
  const newer = createReplica("global", PEER);
  onTestFinished(() => newer.close());
  const { uuid } = addMemory(older.db, "global", { category: "convention", content: "Old fixture text.", status: "staged" });
  newer.db.prepare(`INSERT INTO global_memory (uuid, category, content, scope, status, source, created_at)
    VALUES (?, 'convention', ?, 'global', 'staged', 'user', 1)`).run(uuid, CONTENT);
  // Pin the newer clock ahead of the older one without depending on which time
  // SQLite samples while the two fixtures are being created.
  enableMemoryCapture(older.db, older.storeKey);
  newer.db.prepare("UPDATE roam_meta SET hlc_ms = ? WHERE id = 1")
    .run(older.db.prepare("SELECT hlc_ms + 1 FROM roam_meta WHERE id = 1").pluck().get());
  enableMemoryCapture(newer.db, newer.storeKey);
  enableMemoryCapture(hub.db, hub.storeKey);
  await applyMemoryFrom(newer, hub);
  await applyMemoryFrom(older, hub);
  expect(getMemory(hub.db, "global", uuid)).toMatchObject({ status: "staged", content: CONTENT });
  tagMemory(hub.db, uuid, HUB);
  expect((await run("approve", uuid)).isError).toBe(true);
  expect((await run("pending")).details).toMatchObject([{ uuid, origin: ALIAS }]);
});

it("keeps approval with the user for a text edit that capture did not record", async ({ onTestFinished }) => {
  const hub = hubFixture(onTestFinished);
  const run = toolFixture(hub, onTestFinished);
  const uuid = await receiveMemory(hub, onTestFinished);
  hub.db.prepare("UPDATE roam_meta SET capture_enabled = 0 WHERE id = 1").run();
  const edited = "Use short labels for fixtures.";
  hub.db.prepare("UPDATE global_memory SET content = ? WHERE uuid = ?").run(edited, uuid);
  const approval = await run("approve", uuid);
  expect(approval.content[0]).toMatchObject({ text: expect.stringMatching(/^Error:.*box-a\.invalid.*ask the user/i) });
  expect(getMemory(hub.db, "global", uuid)).toMatchObject({ status: "staged", content: edited });
  expect((await run("pending")).details).toMatchObject([{ uuid, origin: ALIAS }]);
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
