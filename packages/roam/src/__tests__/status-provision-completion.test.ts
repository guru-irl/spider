import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { migrate, openDb } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { main } from "../cli";
import { openJournal } from "../journal";
import { writeEnabledConfig } from "./fixtures/enabled-config";

const HUB = "00000000-0000-4000-8000-000000000001", BOX = "00000000-0000-4000-8000-000000000002";
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("excludes a verified historical completion but keeps an unverified marker", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("roam-status")), "status-provision-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PATH", root);
  writeEnabledConfig(root, { enabled: true, peers: [] });
  const global = openDb(join(root, "spider.db"));
  try { migrate(global, "global", { machineId: HUB, globalRoot: root }); } finally { global.close(); }
  const file = join(root, "roam", "journal.db"), journal = openJournal(file), releaseHash = "a".repeat(64);
  const operation = { id: "trial", machineId: BOX, expectedEpoch: null, kind: "provision-cli", args: {} };
  journal.begin(operation);
  journal.begin({ ...operation, id: "trial-install", kind: "provision" });
  journal.record("trial", "human-consent", { actor: "fixture-user", at: 123, operationId: "trial", machineId: BOX,
    target: "box.invalid", consent: "destination-auth", providers: [], files: [], releaseHash, settingsFingerprint: null, settingsKeys: [] });
  journal.record("trial-install", "done", { code: 0, reason: "installed", operationId: "trial-install",
    value: { hostingReady: true, permissionTightenings: 0 }, home: null, epoch: null, repairCommand: null });
  journal.record("trial", "provision-completed", { installOperationId: "trial-install", releaseHash, contextDigest: "b".repeat(64) });
  journal.begin({ ...operation, id: "invalid" });
  journal.record("invalid", "provision-completed", { installOperationId: "invalid-install", releaseHash, contextDigest: "b".repeat(64) });
  const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
  expect(err).toEqual([]);
  expect(JSON.parse(out.join("")).incompleteOperations.map((row: { id: string }) => row.id)).toEqual(["invalid"]);
  const db = openDb(file, { fileMustExist: true, checkpointOnClose: false });
  try { expect(db.prepare("SELECT result_json FROM roam_operations WHERE operation_id='trial'").get()).toEqual({ result_json: null }); }
  finally { db.close(); }
});
