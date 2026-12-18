import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { migrate, SCHEMA_VERSION } from "../migrate";
import { scratchDbPath } from "../testutil";
import {
  enqueueMemoryReplay, ensureScopedStartupIndex, exportBatch,
  exportBulkRows, exportScopedExchange,
} from "../roam/export";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import type { ScopedIntent, ScopedPresentReceiver } from "../roam/scoped-types";
import { enableMemoryCapture, seedSession } from "../roam/seed";
import type { ExportPolicy, Scope } from "../roam/types";

const machineId = "00000000-0000-4000-8000-000000000001";
const destination = "00000000-0000-4000-8000-000000000002";
const project = "worktree:example:main";
const policy: ExportPolicy = { encode: (_, body) => body };
const limit = 65536;
const request = { after: 0, batchId: "batch", targetBytes: limit };
const bulk = { ...request, cutoffBytes: 1, maxBytes: limit };
const wrongVersion = `schema ${SCHEMA_VERSION}`;

function source(scope: Scope): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("output")), "output-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "source.db"));
migrate(db, scope, { machineId, globalRoot: root });
  expect(db.pragma("user_version")).toBe(SCHEMA_VERSION);
  return db;
}

function unchanged(db: Db) {
  const before = db.raw.serialize();
  return () => {
    expect(db.raw.inTransaction).toBe(false);
    expect(db.raw.serialize().equals(before)).toBe(true);
    expect(existsSync(join(dirname(db.raw.name), ".roam-batches"))).toBe(false);
  };
}

function startup({ store, instance }: ScopedPresentReceiver): ScopedIntent {
  const digest = "a".repeat(64), moveId = `v0-${store.stream}`;
  return {
    phase: "push-destination", role: "worktree", planDigest: digest, operationId: digest, sessionId: "owner", moveId,
    expectedHome: { sessionId: "owner", machineId, epoch: 2, moveId, updatedAt: 1, state: "moving", destination },
    hubMachine: machineId, sourceMachine: machineId, destinationMachine: destination,
    cursor: { sender: store, after: 0, receiver: { kind: "present", store: { ...store, machineId: destination }, instance: digest } },
    startup: { version: 1, through: 1, sourceInstance: instance, capture: digest },
  };
}

const session = `INSERT INTO sessions(id,started_at,origin_machine) VALUES ('owner',1,'${machineId}')`;
const memory = "INSERT INTO memory(uuid,category,content,created_at) VALUES ('m','insight','note',1)";

it("keeps session seed and startup output on the current schema", () => {
  const db = source("worktree");
  db.exec(session);
  expect(seedSession(db, "owner", 1, project, limit)).toEqual({ complete: true, through: 1 });
  ensureScopedStartupIndex(db);
  const intent = startup(readScopedStoreIdentity(db));
  const frame = exportScopedExchange(db, intent, policy, limit);
  expect(validateScopedFrame(frame, intent, limit).records).toMatchObject([{ entity: "sessions", schema: SCHEMA_VERSION }]);
});

it("preserves current memory replay and emits ordinary and bulk rows", async () => {
  const db = source("repo");
  db.exec(memory);
  enableMemoryCapture(db, "repo:example");
  enqueueMemoryReplay(db, 1);
  enqueueMemoryReplay(db, 1);
  const batch = await exportBatch(db, request, policy);
  const spool = await exportBulkRows(db, bulk, policy);
  if (!spool) throw new Error("Missing bulk artifact");
  for (const artifact of [batch, spool]) {
    expect(artifact.header).toMatchObject({ schema: SCHEMA_VERSION, count: 2, through: 2 });
    const rows = readFileSync(artifact.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
    expect(rows).toMatchObject([{ schema: SCHEMA_VERSION, entity: "memory" }, { schema: SCHEMA_VERSION, entity: "memory" }]);
  }
});

it("rejects an unbound future source by version even before choosing a bulk transfer", async () => {
  const db = source("repo");
  db.exec(`PRAGMA user_version=${SCHEMA_VERSION + 1}`);
  const check = unchanged(db);
  await expect.soft(exportBatch(db, request, policy)).rejects.toThrow(wrongVersion);
  await expect.soft(exportBulkRows(db, { ...bulk, cutoffBytes: limit }, policy)).rejects.toThrow(wrongVersion);
  check();
});

it("still records a trigger diagnosis on a current store", () => {
  const db = source("repo");
  enableMemoryCapture(db, "repo:example");
  db.exec("DROP TRIGGER roam_meta_clock_bu");
  expect(() => enableMemoryCapture(db, "repo:example")).toThrow(/drift/i);
  expect(db.prepare("SELECT capture_enabled, problem FROM roam_meta").get()).toEqual({
    capture_enabled: 0, problem: expect.stringContaining("roam_meta_clock_bu"),
  });
});

// Keep the entire layout and stream compatible. Only the version pin differs.
it("does not export even an empty compatible store under an unknown version", async () => {
  const db = source("repo");
  enableMemoryCapture(db, "repo:example");
  db.exec("PRAGMA user_version=16");
  const check = unchanged(db);
  await expect.soft(exportBatch(db, request, policy)).rejects.toThrow(wrongVersion);
  await expect.soft(exportBulkRows(db, bulk, policy)).rejects.toThrow(wrongVersion);
  check();
});

it("does not seed compatible memory under an unknown version", () => {
  const db = source("repo");
  db.exec(memory);
  db.exec("PRAGMA user_version=16");
  const check = unchanged(db);
  expect.soft(() => enableMemoryCapture(db, "repo:example")).toThrow(wrongVersion);
  check();
});

it("does not install a startup index or seed a compatible session under an unknown version", () => {
  const db = source("worktree");
  db.exec(session);
  db.exec("PRAGMA user_version=16");
  const check = unchanged(db);
  expect.soft(() => ensureScopedStartupIndex(db)).toThrow(wrongVersion);
  expect.soft(() => seedSession(db, "owner", 1, project, limit)).toThrow(wrongVersion);
  check();
});
