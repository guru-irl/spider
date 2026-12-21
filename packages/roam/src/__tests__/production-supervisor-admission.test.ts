import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity";
import { beginPause, endPause, readPauseGeneration } from "../maintenance";
import { setAdmission } from "../deploy-admission";
import { withSupervisorSpawnAdmission } from "../production-supervisor";
import { createDurableLaunchPort } from "../supervisor";
import type { HostIntent } from "../contracts";
import type { IntentStore, VersionedIntent } from "../intent";

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

it.each([false, true])("refuses a legacy spawn after a pause while waiting (resume=%s)", async resume => {
  const root = mkdtempSync(join(dirname(scratchDbPath("legacy-admission")), "supervisor-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const generation = readPauseGeneration(root);
  expect(generation).toBe(0);
  let enter!: () => void, release!: () => void, spawns = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  const pending = (async () => {
    enter(); await held;
    return withSupervisorSpawnAdmission(root, generation!, async () => { spawns++; return "terminal"; });
  })();
  await entered;
  await beginPause(root, run);
  if (resume) await endPause(root, run);
  release();
  await expect(pending).rejects.toThrow();
  expect(spawns).toBe(0);
});

it.each([false, true])("carries the generation through legacy authorization (pause=%s)", async pause => {
  const root = mkdtempSync(join(dirname(scratchDbPath("legacy-admission")), "supervisor-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const intent: HostIntent = { sessionId: "s", epoch: 1, desired: "running", suspended: null, file: "/session", cwd: "/checkout", moveId: null };
  let row: VersionedIntent = { version: 1, value: { intent, failures: [], supervision: { kind: "idle", nextAttemptAt: null } } };
  const intents: IntentStore = {
    async list() { return [intent.sessionId]; }, async get() { return structuredClone(row); },
    async update(_id, version, value) { if (version !== row.version) return { kind: "stale", currentVersion: row.version }; row = { version: row.version + 1, value }; return { kind: "updated", version: row.version }; },
  };
  let enter!: () => void, release!: () => void, spawns = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  let observedGeneration: number | undefined;
  const launch = createDurableLaunchPort({ intents, operationId: () => "op", async authorize() { enter(); await held; return true; },
    async invoke(request) {
      observedGeneration = request.pauseGeneration;
      await withSupervisorSpawnAdmission(root, request.pauseGeneration!, async () => { spawns++; });
      return { code: 3, reason: "pending", operationId: "op", home: null, epoch: 1, repairCommand: null, value: null };
    } });
  const pending = launch({ intent, mode: "fresh", pauseGeneration: 0 });
  await entered;
  if (pause) { await beginPause(root, run); await endPause(root, run); }
  release();
  if (pause) await expect(pending).rejects.toThrow("Maintenance generation changed");
  else expect((await pending).reason).toBe("pending");
  expect(observedGeneration).toBe(0);
  expect(spawns).toBe(pause ? 0 : 1);
});

it.each(["services", "roster"] as const)("parks an ordinary box retry in %s mode", async mode => {
  const identity = vi.spyOn(processIdentity,"processStartTime").mockReturnValue("fixture-start");
  onTestFinished(() => identity.mockRestore());
  const root = mkdtempSync(join(dirname(scratchDbPath("legacy-admission")), "supervisor-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  await beginPause(root, run); await setAdmission(root, run, mode); await endPause(root, run);
  const generation = readPauseGeneration(root);
  if (generation === null) throw Error("missing generation");
  let spawns = 0;
  await expect(withSupervisorSpawnAdmission(root, generation, async () => { spawns++; })).rejects.toMatchObject({code:"maintenance-paused"});
  expect(spawns).toBe(0);
});
