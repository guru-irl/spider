import { EventEmitter } from "node:events";
import nodeFs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { openDb } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity";
import { DEFAULT_LIMITS, disabledIntercom, type Clock, type RoamConfig } from "../contracts";
import { beginPause, endPause } from "../maintenance";
import * as local from "../relocate/local";
import { startV0Supervisor } from "../relocate/runtime";
import type { SessionId } from "../relocate/types";

const machine = "11111111-1111-4111-8111-111111111111";
const hub = "22222222-2222-4222-8222-222222222222";
const run = "33333333-3333-4333-8333-333333333333";
const session = "retry-session" as SessionId;

it("does not launch a queued v0 retry during pause, then launches once after release", async () => {
  const replica = createReplica("global", machine);
  let supervisor: Awaited<ReturnType<typeof startV0Supervisor>> | undefined;
  let writer: ReturnType<typeof openDb> | undefined;
  onTestFinished(async () => {
    await supervisor?.stop();
    writer?.close();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    replica.close();
  });
  vi.spyOn(processIdentity, "processStartTime").mockImplementation(pid => pid === process.pid ? "fixture-owner" : null);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== process.pid || signal !== 0) throw new Error("Unexpected process probe");
    return true;
  });
  mkdirSync(join(replica.root, "roam"), { mode: 0o700 });
  writeFileSync(join(replica.root, "roam", "config.json"), "{}", { mode: 0o600 });
  writer = openDb(replica.db.raw.name, { fileMustExist: true, checkpointOnClose: false });
  writer.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?, ?, 1, NULL, 1, 'running', NULL)").run(session, machine);
  const placement = { sessionId: session, machineId: machine, repoKey: "repo", workspaceId: "ws",
    repository: replica.root, cwd: replica.root, file: join(replica.root, "session.jsonl"), stores: ["global"], historyMachine: machine };
  writeLocal(replica.db, "relocate-managed", session, placement);

  const config: RoamConfig = { enabled: true, role: "box", machineId: machine, hubMachineId: hub,
    peers: [], discoveryRoots: [], coreUnit: "fixture", syncMs: 120_000,
    limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  let now = 1;
  const timers = new Set<{ at: number; fn: () => void }>();
  const clock: Clock = { now: () => now, later: (ms, fn) => {
    const scheduled = { at: now + ms, fn };
    timers.add(scheduled);
    return () => { timers.delete(scheduled); };
  } };
  function advance(ms: number) {
    now += ms;
    const due = [...timers].filter(timer => timer.at <= now);
    if (!due.length) throw new Error("Expected a scheduled retry");
    for (const timer of due) { timers.delete(timer); timer.fn(); }
  }
  let notify: ((event: string, file: string) => void) | undefined;
  vi.spyOn(nodeFs, "watch").mockImplementation(((_dir: string, _options: unknown, listener: typeof notify) => {
    notify = listener;
    return Object.assign(new EventEmitter(), { close() {} });
  }) as unknown as typeof nodeFs.watch);
  syncBuiltinESMExports();

  // Keep the runtime adapter, supervisor, catalog and marker real. Replace only
  // the local owner and launch boundary, which would otherwise invoke services.
  let owner = true;
  let launches = 0;
  let notifyOwner!: () => void, notifySweep!: () => void, notifyLaunch!: () => void;
  const initialOwner = new Promise<void>(resolve => { notifyOwner = resolve; });
  const pausedSweep = new Promise<void>(resolve => { notifySweep = resolve; });
  const launched = new Promise<void>(resolve => { notifyLaunch = resolve; });
  let watchingSweep = false;
  const createLocal = local.createLocalRuntime;
  vi.spyOn(local, "createLocalRuntime").mockImplementation((options, io) => {
    const actual = createLocal(options, io);
    return { ...actual,
      async entries() { const entries = await actual.entries(); if (watchingSweep) notifySweep(); return entries; },
      async owner() { notifyOwner(); return owner ? { kind: "live", pid: 123, terminal: "fixture" } : { kind: "free" }; },
      async activate() { return { ok: true, value: undefined }; },
      async start() { launches++; owner = true; notifyLaunch(); return { ok: true, value: { terminal: "fixture" } }; },
    };
  });
  const overrides = { openCore: () => ({ root: replica.root, config, db: replica.db, close() {} }), clock };
  supervisor = await startV0Supervisor(replica.root, overrides);
  await initialOwner;
  expect(launches).toBe(0);

  owner = false;
  expect((await beginPause(replica.root, run)).status).toBe("paused");
  writer.prepare("UPDATE session_homes SET updated_at=2 WHERE session_id=?").run(session);
  watchingSweep = true;
  advance(10_000);
  expect(notify).toBeDefined();
  notify!("change", `${basename(replica.db.raw.name)}-wal`);
  await pausedSweep;
  await supervisor.stop();
  supervisor = undefined;
  expect(launches).toBe(0);
  expect(await endPause(replica.root, run)).toBe("released");
  supervisor = await startV0Supervisor(replica.root, overrides);
  await launched;
  await supervisor.stop();
  supervisor = undefined;
  expect(launches).toBe(1);
});
