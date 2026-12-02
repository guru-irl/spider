import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb } from "@spider/db-core";
import { runSessionAction, runV0Control } from "../relocate/cli";
import { configWorktree, readCheckoutConfigReview } from "../relocate/project-config";
import { requestV0Services, serveV0Control } from "../relocate/service";
import type { RelocateId, StoppedHome } from "../relocate/types";
import { contextRelocateFixture, destination, id, mac, source, stoppedRelocateFixture as fixture } from "./fixtures/stopped-relocate";
import { inspectSession } from "../session-file";

it("moves a bound non-Git session out and back without a checkout map or bundle", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  const before = (await f.runtime.homes.read(id))!;
  const original = readFileSync(f.file), sourceLeaf = (await inspectSession(f.file, id)).leaf;
  const originalProject = f.project.raw.name, originalRepo = f.repo.raw.name;
  expect(f.arrivalExists()).toBe(false);
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped", epoch: before.epoch + 2 } } });
  const stoppedArrival = await f.target.homes.read(id);
  expect(stoppedArrival?.state).toBe("stopped");
  expect(f.artifactKinds()).toEqual(["session"]);
  f.withPiStores(true, (project, repo) => {
    expect(project.raw.name).toMatch(/\/roam\/stores\//);
    expect(repo.raw.name).toMatch(/\/roam\/stores\//);
    expect(project.prepare("SELECT text FROM todos WHERE session_id=?").pluck().all(id)).toEqual(["hub todo"]);
    expect(repo.prepare("SELECT content FROM memory WHERE uuid='hub-memory'").pluck().get()).toBe("hub memory");
  });
  expect(readdirSync(f.arrival)).toEqual([]);
  f.writeBoxMemory();
  writeFileSync(join(f.arrival, "box-only.txt"), "keep on the box\n");
  expect(await f.relocate(mac)).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "stopped", epoch: before.epoch + 4 } } });
  const placement = await f.runtime.adapters.ports.locate(mac, id);
  expect(placement).toMatchObject({ ok: true, value: { cwd: f.cwd, file: f.file, historyMachine: mac,
    nativeOrigin: { machineId: mac, folder: { path: f.cwd, ...f.originalFolder }, file: f.file } } });
  const folder = lstatSync(f.cwd, { bigint: true });
  expect({ dev: String(folder.dev), ino: String(folder.ino) }).toEqual(f.originalFolder);
  expect((await inspectSession(f.file, id)).leaf).toBe(sourceLeaf);
  expect(readFileSync(f.file)).toEqual(original);
  f.withPiStores(false, (project, repo) => {
    expect(project.raw.name).toBe(originalProject);
    expect(repo.raw.name).toBe(originalRepo);
    const returnedRepoMemory = repo.prepare("SELECT status FROM memory WHERE uuid='box-memory'").get();
    expect(returnedRepoMemory).toEqual({ status: "pending" });
    expect(project.prepare("SELECT state FROM roam_sessions WHERE session_id='unrelated'").pluck().get()).toBe("active");
    expect(project.prepare("SELECT status FROM runs WHERE id='unrelated-run'").pluck().get()).toBe("running");
  });
  expect(f.launches).toEqual([]);
  expect(readdirSync(f.cwd)).toEqual(["source-only.txt"]);
  expect(readdirSync(f.arrival)).toEqual(["box-only.txt"]);
  for (const replica of [f.hub, f.box]) {
    expect(replica.db.prepare("SELECT * FROM roam_workspace_maps").all()).toEqual([]);
    expect(replica.db.prepare("SELECT * FROM roam_repo_maps").all()).toEqual([]);
  }
});

it("refuses an enrolled old destination before first home, Stop or folder claims", async () => {
  const f = await contextRelocateFixture();
  f.oldBox();
  expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required",
    nextStep: "Upgrade the destination box to a release that supports context-only moves, then retry." } });
  expect(await f.runtime.homes.read(id)).toBeNull();
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.map(({ input }) => input.kind)).toEqual(["hello"]);
  expect(f.project.prepare("SELECT state FROM roam_sessions WHERE session_id=?").get(id)).toBeUndefined();
});

it("refuses a first move with an unproved project binding", async () => {
  const f = await contextRelocateFixture();
  f.hub.db.prepare("UPDATE session_bindings SET worktree_root=? WHERE session_id=?").run(f.cwd, id);
  expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "source-binding-unproved" } });
  expect(await f.runtime.homes.read(id)).toBeNull();
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.filter(({ input }) => input.kind === "stop" || input.kind === "destination")).toEqual([]);
});

it.each(["missing", "replaced", "old source"] as const)("refuses a return before Stop when the original folder is %s", async fault => {
  const f = await contextRelocateFixture({ stopped: true });
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true });
  if (fault === "old source") f.oldBox();
  else {
    renameSync(f.cwd, `${f.cwd}-original`);
    if (fault === "replaced") mkdirSync(f.cwd);
  }
  const before = f.calls.length;
  const result = await f.relocate(mac);
  if (fault === "old source") expect(result).toMatchObject({ ok: false, refusal: { code: "source-upgrade-required", nextStep: expect.stringContaining("arrival.invalid") } });
  else expect(result).toMatchObject({ ok: false, refusal: { code: "return-folder-missing", message: expect.stringContaining(f.cwd) } });
  expect(await f.runtime.homes.read(id)).toEqual(moved.ok && moved.value.home);
  expect(f.calls.slice(before).filter(({ input }) => input.kind === "stop" || input.kind === "destination")).toEqual([]);
  expect(existsSync(f.cwd)).toBe(fault !== "missing");
});

function expectCompletedMove(root: string, home: StoppedHome, disposition: "relocated" | "undone") {
  const db = openDb(join(root, "roam", "journal.db"), { fileMustExist: true, checkpointOnClose: false });
  try {
    const result = { moveId: home.moveId, home, disposition };
    const row = db.prepare("SELECT kind,result_json FROM roam_operations WHERE operation_id=?").get(home.moveId) as { kind: string; result_json: string | null };
    expect(row.kind).toBe("relocate-v0");
    expect(row.result_json && JSON.parse(row.result_json)).toEqual({ result });
    const actions = db.prepare("SELECT action,result_json FROM roam_operation_actions WHERE operation_id=? AND action='done'").all(home.moveId) as { action: string; result_json: string }[];
    expect(actions.map(action => ({ action: action.action, result: JSON.parse(action.result_json) }))).toEqual([{ action: "done", result: { result } }]);
    const incomplete = db.prepare("SELECT operation_id FROM roam_operations WHERE result_json IS NULL ORDER BY operation_id").all() as { operation_id: string }[];
    expect(incomplete.map(row => row.operation_id)).not.toContain(home.moveId);
  } finally { db.close(); }
}

it("returns a session to its existing Mac checkout without starting it when config changed", async () => {
  const f = await fixture({ startRunning: true, targetMachine: mac });
  const paths = [".pi/settings.json"];
  const originalSettings = join(f.originalCheckout!, paths[0]);
  expect(readFileSync(originalSettings, "utf8")).toBe("{}\n");
  writeFileSync(join(f.checkout, paths[0]), '{"quietStartup":true}\n');
  const hold = { reason: "workspace-config-changed", paths };
  const reply = await f.relocate();
  expect(reply, JSON.stringify(f.cache.current(id))).toMatchObject({ ok: true, value: { disposition: "relocated", home: { machineId: mac, state: "stopped", epoch: 10 },
    stop: { status: "stopped", workspaceConfigHold: hold } } });
  if (!reply.ok || reply.value.home.state !== "stopped") throw new Error("Expected a stopped home");
  expectCompletedMove(f.hub.root, reply.value.home, "relocated");
  expect(readFileSync(originalSettings, "utf8")).toBe('{"quietStartup":true}\n');
  expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stopped", workspaceConfigHold: hold });
  expect(f.membership(f.target)).toEqual({ epoch: 10, state: "frozen" });
  expect(f.activationOrLaunchEffects).toEqual([]);
});

it.each([true, false])("automatically starts an ordinary workspace edit on another box (existing config=%s)", async existingCheckout => {
  const f = await fixture({ startRunning: true, existingCheckout });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { disposition: "relocated", terminal: "fixture-terminal",
    home: { machineId: destination, epoch: 10, state: "running" } } });
  expect(f.membership(f.target)).toEqual({ epoch: 10, state: "active" });
  expect(f.activationOrLaunchEffects).toEqual(["fixture-terminal", "start"]);
});

it("starts in an unchanged returning checkout with a large ignored package tree", async () => {
  const f = await fixture({ startRunning: true, existingCheckout: true });
  const root = f.originalCheckout!;
  const exclude = (await f.git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude")).toString().trim();
  writeFileSync(exclude, "/.pi/npm/node_modules/\n");
  const packages = join(root, ".pi/npm/node_modules");
  mkdirSync(packages, { recursive: true });
  for (let i = 0; i < 3_100; i++) writeFileSync(join(packages, `fixture-package-${i}.txt`), "fixture\n");
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { state: "running" }, terminal: "fixture-terminal" } });
  expect(f.activationOrLaunchEffects).toEqual(["fixture-terminal", "start"]);
});

it.each([false, true])("uses the mapped repository's base for a new checkout (working config change=%s)", async changed => {
  const f = await fixture({ startRunning: true, committedConfig: true });
  const path = ".pi/extensions/y.ts";
  if (changed) {
    mkdirSync(join(f.checkout, ".pi/extensions"));
    writeFileSync(join(f.checkout, path), "// fixture only\n");
  }
  const reply = await f.relocate();
  if (changed) {
    expect(reply).toMatchObject({ ok: true, value: { home: { state: "stopped" }, stop: {
      workspaceConfigHold: { reason: "workspace-config-changed", paths: [path] },
    } } });
    expect(f.activationOrLaunchEffects).toEqual([]);
  } else {
    expect(reply).toMatchObject({ ok: true, value: { home: { state: "running" }, terminal: "fixture-terminal" } });
    expect(f.activationOrLaunchEffects).toEqual(["fixture-terminal", "start"]);
  }
});

it("leaves a running move stopped when the destination gets new project config", async () => {
  const f = await fixture({ startRunning: true });
  const paths = [".pi/settings.json"];
  mkdirSync(join(f.checkout, ".pi"));
  writeFileSync(join(f.checkout, paths[0]), '{"quietStartup":true}\n');
  const workspaceConfigHold = { reason: "workspace-config-changed", paths };
  f.observeDestinationExit();
  const server = await serveV0Control(f.hub.root, f.runtime.services);
  try {
    const client = requestV0Services(f.hub.root);
    const out: string[] = [], err: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line), confirmation: async () => null };
    expect(await runV0Control({ kind: "relocate", session: id, machine: destination }, f.config, [{ id, name: null }], client, io,
      { json: true })).toBe(0);
    const reply = JSON.parse(out.join(""));
    expect(reply).toMatchObject({ ok: true, value: { disposition: "relocated", home: { machineId: destination, state: "stopped", epoch: 10 },
      stop: { status: "stopped", workspaceConfigHold } } });
    expect(reply.value).not.toHaveProperty("terminal");
    expect(await f.runtime.homes.read(id)).toEqual(reply.value.home);
    expect(await client.sessionStatus({ sessionId: id })).toMatchObject({ status: "stopped", workspaceConfigHold });
    expect(f.membership(f.target)).toEqual({ epoch: 10, state: "frozen" });
    expect(f.activationOrLaunchEffects).toEqual([]);
    const saved = await f.moveJournal.load(reply.value.moveId);
    expect(readFileSync(join(saved!.installed!.placement.cwd, paths[0]), "utf8")).toBe('{"quietStartup":true}\n');

    out.length = 0;
    expect(await runV0Control({ kind: "relocate", session: id, machine: destination }, f.config, [{ id, name: null }], client, io)).toBe(0);
    expect(out.join("")).toMatch(/Stopped[\s\S]*\.pi\/settings\.json[\s\S]*spider roam start/);
    expect(f.activationOrLaunchEffects).toEqual([]);

    expect(await client.start({ operationId: "no-review", sessionId: id, machineId: destination, homeEpoch: 10 })).toMatchObject({
      outcome: "refused", homeState: "stopped", workspaceConfigHold,
    });
    expect(f.activationOrLaunchEffects).toEqual([]);
    const placement = saved!.installed!.placement;
    expect(readCheckoutConfigReview(f.target.options.globalDb, destination, configWorktree(placement))).toMatchObject({ hold: workspaceConfigHold });

    out.length = 0;
    expect(await runSessionAction({ kind: "start", session: id }, f.config, f.hub.db, client, io, false)).toBe(0);
    expect(out.join("")).toMatch(/Project config changed[\s\S]*\.pi\/settings\.json[\s\S]*Running/);
    expect(err).toEqual([]);
    const status = await client.sessionStatus({ sessionId: id });
    expect(status).toMatchObject({ status: "running", homeEpoch: 11 });
    expect(status).not.toHaveProperty("workspaceConfigHold");
    expect(readCheckoutConfigReview(f.target.options.globalDb, destination, configWorktree(placement))).toBeUndefined();
    expect(readCheckoutConfigReview(f.hub.db, destination, configWorktree(placement))).toBeUndefined();
    expect(f.membership(f.target)).toEqual({ epoch: 11, state: "active" });
    expect(f.activationOrLaunchEffects).toEqual(["fixture-terminal", "activate", "start"]);
  } finally { await server.close(); }
});

it("lists the held checkout paths even when the most recent record is a Stop", async () => {
  const f = await fixture({ startRunning: true });
  mkdirSync(join(f.checkout, ".pi"));
  writeFileSync(join(f.checkout, ".pi/settings.json"), "{}\n");
  const workspaceConfigHold = { reason: "workspace-config-changed", paths: [".pi/settings.json"] };
  f.observeDestinationExit();
  expect(await f.relocate()).toMatchObject({ ok: true, value: { stop: { status: "stopped", workspaceConfigHold } } });
  const saved = f.cache.current(id);
  if (!saved || saved.action === "start") throw new Error("Expected a stopped home");
  // Model a Stop observation replacing the original relocate transition.
  const { workspaceConfigHold: _, ...proof } = saved;
  f.cache.write({ ...proof, action: "stop", operationId: "fixture-explicit-stop" });
  expect(await f.runtime.stopSession({ operationId: "second-stop", sessionId: id, machineId: destination,
    homeEpoch: saved.committed.epoch, mode: "graceful" })).toMatchObject({ outcome: "complete" });
  expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stopped", workspaceConfigHold });
});

it("directs a running move back to its managed source after a publication rollback", async () => {
  const f = await fixture({ startRunning: true });
  f.config.peers.find(peer => peer.machineId === source)!.alias = "source-box";
  f.failMovingPublication();
  const nextStep = `Run spider roam relocate ${id} source-box to finish undoing this move, then retry.`;
  const failed = await f.relocate();
  expect.soft(failed).toMatchObject({ ok: false, step: "mark-moving", refusal: {
    code: "sync-failed", message: "The peer home could not be read back.", nextStep,
  } });
  expect(f.membership(f.src)).toEqual({ epoch: 8, state: "active" });
  expect(await f.relocate()).toMatchObject({ ok: false, step: "check", moveId: null, refusal: { code: "move-in-progress", nextStep } });
  const restored = await f.relocate(source);
  expect(restored).toMatchObject({ ok: true, value: { disposition: "undone", home: { machineId: source, epoch: 10, state: "running" } } });
  if (!restored.ok) throw new Error("Expected the managed source to finish the undo");
  expect(f.membership(f.src)).toEqual({ epoch: 10, state: "active" });
  expect(await f.moveJournal.load(restored.value.moveId!)).toMatchObject({ result: { disposition: "undone", home: restored.value.home } });
});

it.each(["install", "lost commit reply", "undo", "rollback"] as const)("keeps stopped through install, undo, and rollback: %s", async action => {
  const f = await fixture();
  if (action === "rollback") f.failMovingPublication();
  if (action === "undo" || action === "lost commit reply") f.faultAtCommit(action === "undo" ? "before" : "after");
  let reply = await f.relocate();
  const machineId = action === "undo" || action === "rollback" ? source : destination;
  if (action === "undo") {
    expect(reply).toMatchObject({ ok: false, step: "commit-home", home: { machineId: source, epoch: 9, state: "moving" } });
    reply = await f.relocate(source);
  }
  if (action === "rollback") expect(reply).toMatchObject({ ok: false, step: "mark-moving", home: { machineId, epoch: 10, state: "stopped" } });
  if (action === "lost commit reply") expect(reply).toMatchObject({ ok: false, step: "commit-home", home: { machineId, epoch: 10, state: "stopped" } });
  const committed = await f.runtime.homes.read(id);
  expect(committed).toMatchObject({ machineId, epoch: 10, state: "stopped" });
  expect(f.cache.current(id)).toMatchObject({ action: "relocate", mode: "graceful", expected: { epoch: 9, state: "moving" }, committed });
  if (machineId === destination) {
    const checkpoint = await f.moveJournal.load(committed!.moveId as RelocateId);
    expect(checkpoint!.installed).not.toBeNull();
    const file = checkpoint!.installed!.placement.file;
    const bytes = readFileSync(file, "utf8");
    expect(bytes.slice(bytes.indexOf("\n") + 1)).toBe(f.body);
    expect(readFileSync(join(checkpoint!.installed!.placement.cwd, "fixture.txt"), "utf8")).toBe("stopped work\n");
    expect(f.membership(f.target)).toEqual({ epoch: 10, state: "frozen" });
    expect(f.membership(f.src)).toEqual({ epoch: 8, state: "frozen" });
    expect(f.recordAtPublication).toMatchObject({ committed, observations: [] });
    if (action === "install") {
      expect(reply).toMatchObject({ ok: true, value: { disposition: "relocated", stop: {
        status: "stop-pending", homeEpoch: 10, observedAt: 100_000,
      } } });
      if (reply.ok) expect(reply.value).not.toHaveProperty("terminal");
    }
    expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stop-pending", homeEpoch: 10 });
    expect(f.calls.filter(({ input }) => input.kind === "seed")).toEqual([]);
    f.observeDestinationExit();
  } else {
    if (action === "undo") expect(reply).toMatchObject({ ok: true, value: { disposition: "undone", home: committed } });
    if (action === "rollback") {
      expect(f.copies).toHaveLength(0);
      expect(await f.moveJournal.load(committed!.moveId!)).toMatchObject({ result: null });
    }
    expect(f.membership(f.src)).toEqual({ epoch: 10, state: "frozen" });
  }
  if (action !== "rollback") expectCompletedMove(f.hub.root, committed as StoppedHome, action === "undo" ? "undone" : "relocated");
  const before = f.copies;
  const repeat = await f.relocate(machineId);
  expect(repeat).toMatchObject({ ok: true, value: { home: committed, disposition: "already-home", stop: { homeEpoch: 10, status: "stopped" } } });
  if (repeat.ok) expect(repeat.value).not.toHaveProperty("terminal");
  expect(f.copies).toEqual(before);
  expect(f.activationOrLaunchEffects).toEqual([]);
  expectCompletedMove(f.hub.root, committed as StoppedHome, machineId === source ? "undone" : "relocated");
  if (machineId === destination) {
    expect(await f.moveJournal.load(committed!.moveId!)).toMatchObject({
      completed: ["check", "mark-moving", "stop-source", "pull-source", "push-destination", "install-destination", "commit-home"],
      terminal: null, result: { moveId: committed!.moveId, home: committed, disposition: "relocated" },
    });
  }
});

it.each(["receipt", "stale", "older", "displaced"] as const)("requires source proof before copying a stopped home: %s", async evidence => {
  const f = await fixture();
  if (evidence === "displaced") {
    f.saveStop([f.proof], [mac]);
    expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stop-pending", reason: `Stopped on ${source}. ${mac} may still be running.` });
  } else {
    f.corruptSourceProof(evidence);
    expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stopped" });
  }
  expect(await f.relocate()).toMatchObject({ ok: false, step: "check", home: f.stopped, moveId: null });
  expect(await f.runtime.homes.read(id)).toEqual(f.stopped);
  expect(f.copies).toHaveLength(0);
  expect(f.calls.filter(({ input }) => input.kind === "seed")).toEqual([]);
  expect(f.activationOrLaunchEffects).toEqual([]);
  expect(f.membership(f.src)).toEqual({ epoch: 8, state: "frozen" });
  expect(existsSync(join(f.target.options.root, "agent", "sessions", "roaming"))).toBe(false);
});
