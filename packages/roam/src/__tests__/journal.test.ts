import { afterEach, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import nodeFs, { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { build } from 'vite';
import * as core from "@spider/db-core";
import { openDb } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { Operation } from "../contracts";
import { migratePeerReservationTables, openFreezeJournal, openJournal, pruneJournal, relocateStopCheckFailed } from "../journal";

const roots: string[] = [];
function fixture(): { root: string; file: string } {
  const parent = dirname(scratchDbPath("roam-journal"));
  const root = mkdtempSync(join(parent, "operation-journal-"));
  roots.push(root);
  return { root, file: join(root, "roam", "journal.db") };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const operation: Operation = {
  id: "operation-1",
  machineId: "00000000-0000-4000-8000-000000000001",
  expectedEpoch: 4,
  kind: "import",
  args: { artifact: "artifact-1", options: { beta: 2, alpha: 1 }, chunks: ["a", "b"] },
};

it("same operation returns its durable result", () => {
  const { file } = fixture();
  const first = openJournal(file);
  expect(first.begin(operation)).toEqual({ kind: "new", result: null });
  first.record(operation.id, "imported", { through: 7 });
  const result = { through: 7, digest: "abc" };
  first.record(operation.id, "done", result);
  const second = openJournal(file);
  expect(second.begin(operation)).toMatchObject({ kind: "done", result });
  expect(second.read(operation.id)).toEqual([
    { action: "imported", result: { through: 7 } },
    { action: "done", result: { through: 7, digest: "abc" } },
  ]);
});

it("starts a release only against a completed export on the same machine", () => {
  const { file } = fixture(), journal = openJournal(file), exportId = syncId(700);
  const exported: Operation = { id: exportId, machineId: operation.machineId, expectedEpoch: null, kind: "export", args: {} };
  const release: Operation = { id: `release-${exportId}`, machineId: operation.machineId, expectedEpoch: null, kind: "release-export", args: { exportId } };
  expect(() => journal.beginRelease({ ...release, kind: "import" })).toThrow();
  expect(() => journal.beginRelease({ ...release, args: { exportId: 7 } })).toThrow();
  expect(journal.beginRelease(release)).toBeNull();
  expect(journal.lookupOperation(release.id)).toBeNull();
  journal.begin(exported);
  expect(() => journal.beginRelease(release)).toThrow();
  expect(journal.lookupOperation(release.id)).toBeNull();
  journal.record(exportId, "done", {});
  expect(() => journal.beginRelease({ ...release, machineId: syncId(701) })).toThrow();
  expect(journal.lookupOperation(release.id)).toBeNull();
  expect(journal.beginRelease(release)?.kind).toBe("new");
  expect(journal.beginRelease(release)?.kind).toBe("pending");
  journal.record(release.id, "done", { value: { released: exportId } });
  expect(journal.beginRelease(release)).toEqual({ kind: "done", result: { value: { released: exportId } } });
});

it("stores the operation identity and expected epoch without raw arguments", () => {
  const { file } = fixture();
  const journal = openJournal(file);
  journal.begin(operation);
  journal.begin({ ...operation, id: "without-epoch", expectedEpoch: null });
  const db = openDb(file);
  try {
    const row = db.prepare("SELECT * FROM roam_operations WHERE operation_id = ?").get(operation.id) as Record<string, unknown>;
    expect(row).toMatchObject({ operation_id: operation.id, machine_id: operation.machineId, expected_epoch: 4, kind: "import" });
    expect(row.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain("artifact-1");
    expect(db.prepare("SELECT expected_epoch FROM roam_operations WHERE operation_id = ?").get("without-epoch")).toEqual({ expected_epoch: null });
  } finally { db.close(); }
});

function seedLegacyProvision(journal: ReturnType<typeof openJournal>, options: {
  outerKind?: string; childKind?: string; childMachine?: string; childResult?: Record<string, string | number>; marker?: Record<string, string>;
  secondMarker?: Record<string, string>; consent?: Record<string, string>; omitConsent?: boolean;
} = {}) {
  const id = "trial", installOperationId = "trial-install", releaseHash = "a".repeat(64), contextDigest = "b".repeat(64);
  const started = { id, machineId: operation.machineId, expectedEpoch: null, kind: options.outerKind ?? "provision-cli", args: {} };
  journal.begin(started);
  journal.begin({ ...started, id: installOperationId, machineId: options.childMachine ?? operation.machineId, kind: options.childKind ?? "provision" });
  if (!options.omitConsent) journal.record(id, "human-consent", {
    actor: "fixture-user", at: 123, operationId: id, machineId: operation.machineId, target: "build-box",
    consent: "destination-auth", providers: [], files: [], releaseHash, settingsFingerprint: null, settingsKeys: [], ...options.consent,
  });
  journal.record(installOperationId, "done", {
    code: 0, reason: "installed-hosting-disabled", operationId: installOperationId,
    home: null, epoch: null, repairCommand: null, value: { hostingReady: false }, ...options.childResult,
  });
  const marker = { installOperationId, releaseHash, contextDigest, ...options.marker };
  journal.record(id, "provision-completed", marker);
  if (options.secondMarker) journal.record(id, "provision-completed", { ...marker, ...options.secondMarker });
  return { started, marker };
}

it("repairs an old provision only once and keeps its original completion markers", () => {
  const { file } = fixture(), journal = openJournal(file);
  const { started, marker } = seedLegacyProvision(journal, { secondMarker: {} });
  expect(journal.lookupOperation("trial")?.state).toBe("pending");
  const child = journal.read("trial-install"), before = journal.read("trial");
  openJournal(file);
  const reopened = openJournal(file);
  const result = { code: 0, reason: "installed-hosting-disabled", operationId: "trial", ...marker };
  expect(reopened.begin(started)).toEqual({ kind: "done", result });
  expect(reopened.read("trial")).toEqual([...before, { action: "done", result }]);
  expect(reopened.read("trial-install")).toEqual(child);
  const db = openDb(file);
  try {
    const row = db.prepare("SELECT result_json, completed_at FROM roam_operations WHERE operation_id = 'trial'").get() as
      { result_json: string; completed_at: number };
    expect(JSON.parse(row.result_json)).toEqual(result);
    expect(row.completed_at).toBeGreaterThan(0);
  } finally { db.close(); }
});

it.each<[string, NonNullable<Parameters<typeof seedLegacyProvision>[1]>]>([
  ["another child machine", { childMachine: "00000000-0000-4000-8000-000000000002" }],
  ["another child ID in the receipt", { childResult: { operationId: "other-install" } }],
  ["a failed child", { childResult: { code: 1, reason: "npm-install-failed" } }],
  ["an unrecognized child success reason", { childResult: { reason: "ok" } }],
  ["an invalid child result value", { childResult: { value: "not a provision result" } }],
  ["an invalid marker release hash", { marker: { releaseHash: "bad" }, consent: { releaseHash: "bad" } }],
  ["an invalid marker context digest", { marker: { contextDigest: "bad" } }],
  ["conflicting markers", { secondMarker: { contextDigest: "c".repeat(64) } }],
  ["another outer kind", { outerKind: "sync" }],
  ["another child kind", { childKind: "sync" }],
  ["a different consent hash", { consent: { releaseHash: "c".repeat(64) } }],
  ["consent for another machine", { consent: { machineId: "00000000-0000-4000-8000-000000000002" } }],
  ["missing consent", { omitConsent: true }],
])("does not repair historical provision with %s", (_name, options) => {
  const { file } = fixture(), journal = openJournal(file);
  seedLegacyProvision(journal, options);
  const before = journal.read("trial");
  const reopened = openJournal(file);
  expect(reopened.lookupOperation("trial")?.state).toBe("pending");
  expect(reopened.read("trial")).toEqual(before);
});

it("keeps an install receipt while the matching outer provision is still open", async () => {
  const { file } = fixture(), journal = openJournal(file);
  const outer = { id: "trial", machineId: operation.machineId, expectedEpoch: null, kind: "provision-cli", args: {} };
  journal.begin(outer);
  journal.begin({ ...outer, id: "trial-install", kind: "provision" });
  journal.record("trial-install", "done", { code: 0, reason: "installed", operationId: "trial-install",
    value: { hostingReady: true }, home: null, epoch: null, repairCommand: null });
  expect(await pruneJournal(file, Date.now() + 1_000, "hub", new Set(), () => false)).toBe(0);
  expect(journal.lookupOperation("trial-install")?.state).toBe("done");
});

it("does not repair a historical child when its stored result and done action disagree", () => {
  const { file } = fixture(), journal = openJournal(file);
  seedLegacyProvision(journal);
  const db = openDb(file);
  try {
    db.prepare("UPDATE roam_operation_actions SET result_json = '{}' WHERE operation_id = 'trial-install' AND action = 'done'").run();
  } finally { db.close(); }
  expect(openJournal(file).lookupOperation("trial")?.state).toBe("pending");
});

it("artifact reference checks retain exact pending work and recorded evidence", () => {
  const { file } = fixture();
  const journal = openJournal(file);
  expect(journal.hasArtifactReference("unrelated")).toBe(false);
  journal.begin(operation);
  expect(journal.hasArtifactReference("unrelated")).toBe(false);
  expect(journal.hasArtifactReference("artifact-1")).toBe(true);
  journal.record(operation.id, "staged", { file: "/fixture/private-snapshot.ndjson", artifactId: "artifact-1" });
  journal.record(operation.id, "done", { committed: true });
  expect(journal.hasArtifactReference("artifact-1")).toBe(true);
  expect(journal.hasArtifactReference("/fixture/private-snapshot.ndjson")).toBe(true);
  expect(journal.hasArtifactReference("unrelated")).toBe(false);
});

it("releases exact references while decoding an identical result once", () => {
  const { file } = fixture(), journal = openJournal(file);
  const large = { artifactId: "result-only", payload: "x".repeat(8192) };
  journal.begin({ ...operation, id: "mixed", args: {} });
  journal.record("mixed", "staged", { file: "/fixture/action-only.ndjson" });
  journal.record("mixed", "done", large);
  journal.begin({ ...operation, id: "other", args: {} });
  journal.record("other", "done", { artifactId: "extra-target" });
  journal.begin({ ...operation, id: "result", args: {} });
  journal.record("result", "done", { artifactId: "result-only" });
  journal.begin({ ...operation, id: "pending", args: { artifactId: "pending-only" } });
  expect(journal.referenceCheck()("action-only")).toBe(true);
  expect(journal.referenceCheck()("pending-only")).toBe(true);
  const encoded = JSON.stringify(large), parse = JSON.parse;
  let decodes = 0;
  const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (text === encoded) decodes++;
    return parse(text, reviver);
  });
  try { journal.releaseArtifact("missing.ndjson"); } finally { spy.mockRestore(); }
  expect(decodes).toBe(1);
  const released = () => {
    const db = openDb(file);
    try { return (db.prepare("SELECT operation_id FROM roam_operations WHERE released=1 ORDER BY operation_id").all() as { operation_id: string }[]).map(row => row.operation_id); }
    finally { db.close(); }
  };
  expect(released()).toEqual([]);
  journal.releaseArtifact("target");
  expect(released()).toEqual([]);
  journal.releaseArtifact("action-only");
  expect(released()).toEqual(["mixed"]);
  expect(journal.referenceCheck()("result-only")).toBe(true);
  journal.releaseArtifact("result-only");
  expect(released()).toEqual(["mixed", "result"]);
  journal.releaseArtifact("pending-only");
  expect(released()).toEqual(["mixed", "result"]);
  expect(journal.referenceCheck()("pending-only")).toBe(true);
  journal.releaseArtifact("extra-target");
  expect(released()).toEqual(["mixed", "other", "result"]);
});

it("releases only the matching transfer without decoding unrelated ledger proofs", () => {
  const { file } = fixture(), journal = openJournal(file);
  for (const [id, artifactId] of [["target-transfer", "target"], ["other-transfer", "other"]]) {
    journal.begin({ ...operation, id, kind: "artifact-transfer", args: { artifactId } });
    journal.record(id, "done", { artifactId });
  }
  const db = openDb(file);
  try {
    const insert = db.prepare(`INSERT INTO roam_operations
      (operation_id,machine_id,kind,digest,result_json,references_json,completed_at)
      VALUES (?,?,'ledger-proof','digest',?,'[]',1)`);
    db.raw.transaction(() => {
      for (let i = 0; i < 64; i++) insert.run(`proof-${i}`, operation.machineId,
        JSON.stringify({ artifactId: "target", payload: "x".repeat(8192) }));
      insert.run("proof-broken", operation.machineId, "{");
      db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES ('proof-0','done','{')").run();
    })();
  } finally { db.close(); }
  expect(journal.referenceCheck()("target")).toBe(true);
  expect(journal.referenceCheck()("unrelated")).toBe(false);
  journal.releaseArtifact("target");
  expect(journal.referenceCheck()("target")).toBe(false);
  expect(journal.referenceCheck()("other")).toBe(true);
  const check = openDb(file);
  try {
    expect(check.prepare("SELECT operation_id FROM roam_operations WHERE released=1 ORDER BY operation_id").all())
      .toEqual([{ operation_id: "target-transfer" }]);
  } finally { check.close(); }
});

it("checks artifact references without reading unrelated overflow pages", () => {
  const { file } = fixture(), journal = openJournal(file);
  journal.begin({ ...operation, id: "held", args: { artifactId: "held-file" } });
  journal.record("held", "done", { artifactId: "held-file" });
  const db = openDb(file);
  let page = 0, pageSize = 0;
  try {
    db.prepare(`INSERT INTO roam_operations(operation_id,machine_id,kind,digest,result_json,references_json,completed_at)
      VALUES ('proof',?,'ledger-proof','digest',?,'[]',1)`)
      .run(operation.machineId, JSON.stringify({ payload: "x".repeat(32768) }));
    page = (db.prepare("SELECT pageno FROM dbstat WHERE name='roam_operations' AND pagetype='overflow' ORDER BY pageno LIMIT 1").get() as { pageno: number }).pageno;
    pageSize = db.raw.pragma("page_size", { simple: true }) as number;
    db.raw.pragma("wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  // Damage only the unrelated receipt's overflow chain, not its row header.
  const fd = openSync(file, "r+");
  try { const invalidPage = Buffer.alloc(4); invalidPage.writeUInt32BE(0x7fffffff); writeSync(fd, invalidPage, 0, 4, (page - 1) * pageSize); }
  finally { closeSync(fd); }
  const check = openDb(file);
  try { expect(() => check.prepare("SELECT result_json FROM roam_operations WHERE operation_id='proof'").get()).toThrow(); }
  finally { check.close(); }
  expect(journal.referenceCheck()("held-file")).toBe(true);
  expect(journal.referenceCheck()("unrelated")).toBe(false);
});

it.each(["export", "artifact-transfer", "artifact-pull", "sync-accept", "import", "move", "session-start"])(
  "%s protects and releases references from arguments, actions and results", async kind => {
    const { file } = fixture(), journal = openJournal(file);
    for (const [id, args, action, result] of [
      ["args", { artifactId: "args-file" }, {}, {}],
      ["action", {}, { file: "/fixture/action-file.ndjson" }, {}],
      ["result", {}, {}, { artifactId: "result-file" }],
    ] as const) {
      journal.begin({ ...operation, id, kind, args });
      journal.record(id, "staged", action);
      journal.record(id, "done", result);
    }
    journal.begin({ ...operation, id: "pending", kind, args: { artifactId: "pending-file" } });
    for (const value of ["args-file", "action-file", "result-file", "pending-file"]) expect(journal.referenceCheck()(value)).toBe(true);
    expect(await pruneJournal(file, Date.now() + 1000, "hub", new Set(), () => false)).toBe(0);
    journal.releaseArtifact("pending-file");
    expect(journal.referenceCheck()("pending-file")).toBe(true);
    journal.releaseArtifact("args-file");
    expect(journal.referenceCheck()("args-file")).toBe(false);
    expect(journal.referenceCheck()("action-file")).toBe(true);
    expect(journal.referenceCheck()("result-file")).toBe(true);
    journal.releaseArtifact("action-file");
    expect(journal.referenceCheck()("action-file")).toBe(false);
    expect(journal.referenceCheck()("result-file")).toBe(true);
    journal.releaseArtifact("result-file");
    expect(journal.referenceCheck()("result-file")).toBe(false);
    expect(await pruneJournal(file, Date.now() + 1000, "hub", new Set(), () => false)).toBe(0);
    for (const id of ["action", "args", "result"]) expect(journal.lookupOperation(id)?.state).toBe("done");
    expect(journal.referenceCheck()("pending-file")).toBe(true);
  },
);

it("keeps everything for legacy unfinished artifact operations without references", () => {
  const { file } = fixture(), journal = openJournal(file);
  journal.begin({ ...operation, id: "old-pending", args: {} });
  const db = openDb(file);
  try { db.prepare("UPDATE roam_operations SET references_json=NULL WHERE operation_id='old-pending'").run(); }
  finally { db.close(); }
  expect(journal.referenceCheck()("anything")).toBe(true);
  journal.releaseArtifact("anything");
  expect(journal.referenceCheck()("anything")).toBe(true);
  journal.cancel("old-pending");
  expect(journal.referenceCheck()("anything")).toBe(false);
});

it("keeps everything while a freeze is unfinished", () => {
  const { file } = fixture(), journal = openFreezeJournal(file);
  journal.beginFreeze("session", "move", 1);
  expect(journal.referenceCheck()("anything")).toBe(true);
  journal.advanceFreeze("session", "move", 1, "frozen");
  expect(journal.referenceCheck()("anything")).toBe(true);
  journal.advanceFreeze("session", "move", 1, "complete");
  expect(journal.referenceCheck()("anything")).toBe(false);
});

it.each(["result", "action", "references"])("keeps all releases rolled back on malformed %s evidence", field => {
  const { file } = fixture(), journal = openJournal(file);
  for (const id of ["matching", "broken"]) {
    journal.begin({ ...operation, id, args: {} });
    journal.record(id, "staged", { artifactId: "target" });
    journal.record(id, "done", { artifactId: "target" });
  }
  const db = openDb(file);
  try {
    if (field === "action") db.prepare("UPDATE roam_operation_actions SET result_json='{' WHERE operation_id='broken' AND action='staged'").run();
    else if (field === "result") db.prepare("UPDATE roam_operations SET result_json='{' WHERE operation_id='broken'").run();
    else db.prepare("UPDATE roam_operations SET references_json='{' WHERE operation_id='broken'").run();
  } finally { db.close(); }
  expect(() => journal.releaseArtifact("target")).toThrow();
  expect(() => journal.referenceCheck()).toThrow();
  const check = openDb(file);
  try { expect(check.prepare("SELECT count(*) AS count FROM roam_operations WHERE released=1").get()).toEqual({ count: 0 }); }
  finally { check.close(); }
});

it("failed read-only calls cannot retain unrelated artifacts", () => {
  const { file } = fixture(), journal = openJournal(file);
  for (const kind of ["stores", "inventory", "cursor"]) journal.begin({ ...operation, id: kind, kind, args: {} });
  expect(journal.hasArtifactReference("orphan")).toBe(false);
});
it("artifact references match exact parsed identifiers rather than substrings", () => {
  const { file } = fixture(), journal = openJournal(file);
  journal.begin({ ...operation, id: "pull-artifact-extra", args: { artifactId: "artifact-extra" } });
  journal.record("pull-artifact-extra", "staged", { artifactId: "artifact-extra", file: "/fixture/artifact-extra.ndjson" });
  expect(journal.hasArtifactReference("artifact")).toBe(false);
  expect(journal.hasArtifactReference("artifact-extra")).toBe(true);
  expect(journal.hasArtifactReference("/fixture/artifact-extra.ndjson")).toBe(true);
});
it("retention prunes released sync operations and actions but preserves pending recovery", async () => {
  const { file } = fixture(), journal = openJournal(file);
  const completed = { ...operation, id: "accept-00000000-0000-4000-8000-000000000099", kind: "sync-accept", expectedEpoch: null };
  journal.begin(completed); journal.record(completed.id, "staged", { artifactId: "artifact-1" });
  journal.record(completed.id, "done", { artifactId: "artifact-1" });
  journal.begin({ ...operation, id: "pending", args: { artifactId: "pending-artifact" } });
  expect(await pruneJournal(file, Date.now() + 1000, "hub", new Set(), () => false)).toBe(0);
  journal.releaseArtifact("artifact-1");
  expect(journal.hasArtifactReference("artifact-1")).toBe(false);
  expect(await pruneJournal(file, Date.now() + 1000, "hub", new Set(), () => false)).toBe(1);
  expect(journal.read(completed.id)).toEqual([]);
  expect(journal.begin({ ...operation, id: "pending", args: { artifactId: "pending-artifact" } }).kind).toBe("pending");
});
it("cancelling a superseded operation releases pending evidence but never replaces a committed result", () => {
  const { file } = fixture(), journal = openJournal(file);
  journal.begin(operation); journal.record(operation.id, "staged", { artifactId: "artifact-1" });
  journal.cancel(operation.id);
  expect(journal.begin(operation)).toMatchObject({ kind: "done", result: { cancelled: true } });
  expect(journal.hasArtifactReference("artifact-1")).toBe(false);
  const committed = { ...operation, id: "committed" };
  journal.begin(committed); journal.record(committed.id, "done", { through: 4 }); journal.cancel(committed.id);
  expect(journal.begin(committed)).toMatchObject({ kind: "done", result: { through: 4 } });
});
function copyCompletedOperations(file: string, template: string, ids: readonly string[]): void {
  // Copy a real completed operation in one transaction; this test targets pruning,
  // not the cost of hundreds of individually durable journal writes.
  const db = openDb(file);
  try {
    const copyOperation = db.prepare(`INSERT INTO roam_operations
      (operation_id, machine_id, expected_epoch, kind, digest, result_json, references_json, released, completed_at)
      SELECT ?, machine_id, expected_epoch, kind, digest, result_json, references_json, released, completed_at
      FROM roam_operations WHERE operation_id = ?`);
    const copyAction = db.prepare(`INSERT INTO roam_operation_actions (operation_id, action, result_json)
      SELECT ?, action, result_json FROM roam_operation_actions WHERE operation_id = ?`);
    db.raw.transaction(() => {
      for (const id of ids) { copyOperation.run(id, template); copyAction.run(id, template); }
    }).immediate();
  } finally { db.close(); }
}

const syncId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function completedSync(journal: ReturnType<typeof openJournal>, id: string, kind = "sync-accept", actions: string[] = []) {
  journal.begin({ id, machineId: operation.machineId, expectedEpoch: null, kind, args: {} });
  for (const action of actions) journal.record(id, action, {});
  journal.record(id, "done", {});
}
function ageAndRelease(file: string, ids: readonly string[], completedAt = 2) {
  const db = openDb(file);
  try { const update = db.prepare("UPDATE roam_operations SET completed_at=?,released=1 WHERE operation_id=?");
    db.raw.transaction(() => { for (const id of ids) update.run(completedAt, id); }).immediate();
  } finally { db.close(); }
}

it("retains pending, pinned and inconsistent sync evidence and one proof across repeated sweeps", async () => {
  const { file } = fixture(), journal = openJournal(file);
  const good = `accept-${syncId(1)}`, pinned = `accept-${syncId(2)}`, mismatch = `accept-${syncId(3)}`;
  const unknown = `accept-${syncId(4)}`, unreleased = `accept-${syncId(5)}`, proofs = [syncId(6), syncId(7)];
  for (const id of [good, pinned, mismatch, unknown, unreleased]) completedSync(journal, id, "sync-accept", [id === unknown ? "workspace" : "staged"]);
  for (const id of proofs) completedSync(journal, id, "ledger-proof");
  const badProof = syncId(99);
  completedSync(journal, badProof, "ledger-proof"); ageAndRelease(file, [badProof]);
  const corrupt = openDb(file);
  try { corrupt.prepare("UPDATE roam_operations SET released=2 WHERE operation_id=?").run(badProof); } finally { corrupt.close(); }
  const pending = syncId(8);
  journal.begin({ id: pending, machineId: operation.machineId, expectedEpoch: null, kind: "ledger-proof", args: {} });
  ageAndRelease(file, [good, pinned, mismatch, unknown, ...proofs]);
  const db = openDb(file);
  try { db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run('{"mismatch":true}', mismatch); }
  finally { db.close(); }
  expect(await pruneJournal(file, 1000, "hub", new Set([syncId(2)]), () => false)).toBe(2);
  expect(journal.lookupOperation(good)).toBeNull();
  for (const id of [pinned, mismatch, unknown, unreleased]) expect(journal.lookupOperation(id)?.state).toBe("done");
  expect(proofs.filter(id => journal.lookupOperation(id)?.state === "done")).toHaveLength(1);
  expect(journal.lookupOperation(pending)?.state).toBe("pending");
  expect(journal.lookupOperation(badProof)?.state).toBe("done");
  await pruneJournal(file, 1000, "hub", new Set([syncId(2)]), () => false);
  expect(proofs.filter(id => journal.lookupOperation(id)?.state === "done")).toHaveLength(1);
});

it.each(["id", "machine", "epoch", "digest", "released", "pending", "missing-done", "duplicate-done", "wrong-done", "invalid-result", "invalid-action", "invalid-refs", "invalid-ref-values"] as const)(
  "keeps an expired sync receipt with %s evidence", async fault => {
    const { file } = fixture(), journal = openJournal(file), id = fault === "id" ? "accept-not-a-uuid" : `accept-${syncId(100)}`;
    completedSync(journal, id, "sync-accept", ["staged"]); ageAndRelease(file, [id]);
    const db = openDb(file);
    try {
      if (fault === "machine") db.prepare("UPDATE roam_operations SET machine_id='invalid' WHERE operation_id=?").run(id);
      if (fault === "epoch") db.prepare("UPDATE roam_operations SET expected_epoch=1 WHERE operation_id=?").run(id);
      if (fault === "digest") db.prepare("UPDATE roam_operations SET digest='invalid' WHERE operation_id=?").run(id);
      if (fault === "released") db.prepare("UPDATE roam_operations SET released=0 WHERE operation_id=?").run(id);
      if (fault === "pending") db.prepare("UPDATE roam_operations SET result_json=NULL WHERE operation_id=?").run(id);
      if (fault === "missing-done") db.prepare("DELETE FROM roam_operation_actions WHERE operation_id=? AND action='done'").run(id);
      if (fault === "duplicate-done") db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,'done','{}')").run(id);
      if (fault === "wrong-done") db.prepare("UPDATE roam_operation_actions SET result_json='{\"other\":1}' WHERE operation_id=? AND action='done'").run(id);
      if (fault === "invalid-result") {
        db.prepare("UPDATE roam_operations SET result_json='{{' WHERE operation_id=?").run(id);
        db.prepare("UPDATE roam_operation_actions SET result_json='{{' WHERE operation_id=? AND action='done'").run(id);
      }
      if (fault === "invalid-action") db.prepare("UPDATE roam_operation_actions SET result_json='{{' WHERE operation_id=? AND action='staged'").run(id);
      if (fault === "invalid-refs") db.prepare("UPDATE roam_operations SET references_json='[' WHERE operation_id=?").run(id);
      if (fault === "invalid-ref-values") db.prepare("UPDATE roam_operations SET references_json='[1]' WHERE operation_id=?").run(id);
    } finally { db.close(); }
    expect(await pruneJournal(file, 1000, "hub", new Set(), () => false)).toBe(0);
    const check = openDb(file);
    try { expect(check.prepare("SELECT count(*) FROM roam_operations WHERE operation_id=?").pluck().get(id)).toBe(1); }
    finally { check.close(); }
  },
);

it("ages out stop diagnostics even when no journal operations exist", async () => {
  const { file } = fixture(), journal = openJournal(file);
  journal.record("move", relocateStopCheckFailed, { reason: "fixture" });
  const db = openDb(file);
  try { db.prepare("UPDATE roam_relocate_stop_checks SET recorded_at=1").run(); } finally { db.close(); }
  await pruneJournal(file, 1000, "hub", new Set(), () => false);
  const check = openDb(file);
  try { expect(check.prepare("SELECT count(*) FROM roam_relocate_stop_checks").pluck().get()).toBe(0); }
  finally { check.close(); }
});

it("expires equally timed sync receipts across multiple pages without skipping any", async () => {
  const { file } = fixture(), journal = openJournal(file), first = `accept-${syncId(200)}`;
  completedSync(journal, first); ageAndRelease(file, [first]);
  const ids = Array.from({ length: 259 }, (_, i) => `accept-${syncId(201 + i)}`);
  copyCompletedOperations(file, first, ids);
  expect(await pruneJournal(file, 1000, "hub", new Set([syncId(250)]), () => false)).toBe(259);
  expect(journal.lookupOperation(`accept-${syncId(250)}`)?.state).toBe("done");
  for (const id of [first, ...ids].filter(id => id !== `accept-${syncId(250)}`)) expect(journal.lookupOperation(id)).toBeNull();
});

it("resumes after a protected page and a shutdown without wrapping", async () => {
  const { file } = fixture(), journal = openJournal(file), template = "protected-000";
  completedSync(journal, template, "enable-capture");
  copyCompletedOperations(file, template, Array.from({ length: 129 }, (_, i) => `protected-${String(i + 1).padStart(3, "0")}`));
  const eligible = `accept-${syncId(9)}`;
  completedSync(journal, eligible);
  ageAndRelease(file, [eligible], 2);
  const db = openDb(file);
  try { db.prepare("UPDATE roam_operations SET completed_at=1 WHERE kind='enable-capture'").run(); } finally { db.close(); }
  let stopped = false;
  setImmediate(() => { stopped = true; });
  expect(await pruneJournal(file, 1000, "hub", new Set(), () => stopped)).toBe(0);
  expect(journal.lookupOperation(eligible)?.state).toBe("done");
  expect(await pruneJournal(file, 1000, "hub", new Set(), () => false)).toBe(1);
  expect(journal.lookupOperation(eligible)).toBeNull();
  expect(journal.lookupOperation(template)?.state).toBe("done");
});

it.each(["time", "bytes"] as const)("yields the journal transaction when its %s budget is spent", async limit => {
  const { file } = fixture(), journal = openJournal(file), first = `accept-${syncId(500)}`;
  journal.begin({ id: first, machineId: operation.machineId, expectedEpoch: null, kind: "sync-accept", args: {} });
  journal.record(first, "done", limit === "bytes" ? { value: "x".repeat(700 * 1024) } : {});
  ageAndRelease(file, [first]);
  const others = [syncId(501), syncId(502)].map(id => `accept-${id}`);
  copyCompletedOperations(file, first, others);
  let stopped = false, calls = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => limit === "time" ? ++calls * 9 : 0);
  setImmediate(() => { stopped = true; });
  let removed = -1;
  try { removed = await pruneJournal(file, 1000, "hub", new Set(), () => stopped); }
  finally { clock.mockRestore(); }
  expect(removed).toBe(1);
  expect(others.map(id => journal.lookupOperation(id)?.state)).toEqual(["done", "done"]);
  expect(await pruneJournal(file, 1000, "hub", new Set(), () => false)).toBe(2);
});

it("ends a pass when the WAL grows past 64 MiB and resumes later", async () => {
  const { file } = fixture(), journal = openJournal(file), first = `accept-${syncId(601)}`, seen = `accept-${syncId(600)}`;
  completedSync(journal, first); ageAndRelease(file, [first]);
  const others = [602, 603].map(n => `accept-${syncId(n)}`);
  copyCompletedOperations(file, first, others);
  completedSync(journal, seen); ageAndRelease(file, [seen], 1);
  const reader = openDb(file, { checkpointOnClose: false });
  reader.prepare("UPDATE roam_operations SET released=0 WHERE operation_id=?").run(seen);
  reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM roam_operations").get();
  let large = false, calls = 0;
  const original = nodeFs.lstatSync;
  const stat = vi.spyOn(nodeFs, "lstatSync").mockImplementation(((path, options) => {
    const result = Reflect.apply(original, nodeFs, [path, options]);
    if (large && path === `${file}-wal` && result) return Object.assign(Object.create(Object.getPrototypeOf(result)), result, { size: 64 * 1024 * 1024 + 1 });
    return result;
  }) as typeof nodeFs.lstatSync);
  const time = vi.spyOn(performance, "now").mockImplementation(() => ++calls <= 2 ? 0 : 9);
  syncBuiltinESMExports();
  let count: number;
  try { setImmediate(() => { large = true; }); count = await pruneJournal(file, 1000, "hub", new Set(), () => false); }
  finally { stat.mockRestore(); syncBuiltinESMExports(); time.mockRestore(); reader.exec("ROLLBACK"); reader.close(); }
  expect(count).toBe(1);
  expect(others.map(id => journal.lookupOperation(id)?.state)).toEqual(["done", "done"]);
  ageAndRelease(file, [seen], 1);
  expect(await pruneJournal(file, 1000, "hub", new Set(), () => false)).toBe(2);
  expect(journal.lookupOperation(seen)?.state).toBe("done");
  expect(await pruneJournal(file, 1000, "hub", new Set(), () => false)).toBe(1);
});

it("shrinks a large idle WAL file instead of skipping every pass", async () => {
  const { file } = fixture(), journal = openJournal(file), id = `accept-${syncId(610)}`;
  completedSync(journal, id); ageAndRelease(file, [id]);
  // The hub keeps a connection open, so SQLite never shrinks the file by itself.
  const idle = openDb(file, { checkpointOnClose: false });
  try {
    idle.pragma("wal_autocheckpoint = 0");
    idle.exec("CREATE TABLE filler(value BLOB)"); idle.prepare("INSERT INTO filler VALUES (zeroblob(?))").run(65 * 1024 * 1024);
    expect(lstatSync(`${file}-wal`).size).toBeGreaterThan(64 * 1024 * 1024);
    expect(await pruneJournal(file, 1000, "hub", new Set(), () => false)).toBe(1);
    expect(lstatSync(`${file}-wal`).size).toBeLessThan(1024 * 1024);
  } finally { idle.close(); }
  expect(journal.lookupOperation(id)).toBeNull();
});

it("never sweeps a journal through a symlinked parent", async () => {
  const { root, file } = fixture(), journal = openJournal(file), id = `accept-${syncId(30)}`;
  completedSync(journal, id); ageAndRelease(file, [id]);
  const link = join(root, "redirect");
  symlinkSync(dirname(file), link);
  await expect(pruneJournal(join(link, "journal.db"), 1000, "hub", new Set(), () => false)).rejects.toThrow();
  expect(journal.lookupOperation(id)?.state).toBe("done");
});

it.each(["transaction", "open"] as const)("retries a busy %s and finishes the same cleanup pass", async where => {
  const { file } = fixture(), journal = openJournal(file), eligible = `accept-${syncId(10)}`;
  completedSync(journal, eligible); ageAndRelease(file, [eligible]);
  const writer = openDb(file, { busyTimeoutMs: 0, checkpointOnClose: false });
  const original = core.openDb;
  const opening = where === "open" ? vi.spyOn(core, "openDb").mockImplementation((path, options) => {
    if (path === file && options?.busyTimeoutMs === 0) {
      opening!.mockRestore();
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    }
    return original(path, options);
  }) : undefined;
  if (where === "transaction") writer.exec("BEGIN IMMEDIATE");
  vi.useFakeTimers();
  try {
    let finished = false;
    const pass = pruneJournal(file, 1000, "hub", new Set(), () => false).then(count => { finished = true; return count; });
    await Promise.resolve();
    expect(finished).toBe(false);
    if (where === "transaction") writer.exec("ROLLBACK");
    await vi.runAllTimersAsync();
    expect(await pass).toBe(1);
    expect(journal.lookupOperation(eligible)).toBeNull();
  } finally { opening?.mockRestore(); if (writer.raw.inTransaction) writer.exec("ROLLBACK"); writer.close(); vi.useRealTimers(); }
});

it("resumes from its committed position when a writer interrupts a later page", async () => {
  const { file } = fixture(), journal = openJournal(file), template = "protected-000";
  completedSync(journal, template, "enable-capture");
  copyCompletedOperations(file, template, Array.from({ length: 129 }, (_, i) => `protected-${String(i + 1).padStart(3, "0")}`));
  const eligible = `accept-${syncId(19)}`;
  completedSync(journal, eligible); ageAndRelease(file, [eligible], 2);
  const writer = openDb(file, { busyTimeoutMs: 0, checkpointOnClose: false });
  writer.prepare("UPDATE roam_operations SET completed_at=1 WHERE kind='enable-capture'").run();
  vi.useFakeTimers();
  try {
    setImmediate(() => writer.exec("BEGIN IMMEDIATE"));
    const pass = pruneJournal(file, 1000, "hub", new Set(), () => false);
    await vi.advanceTimersByTimeAsync(10);
    expect(writer.raw.inTransaction).toBe(true);
    expect(writer.prepare("SELECT completed_at FROM roam_journal_sweep WHERE id=1").get()).toEqual({ completed_at: 1 });
    writer.exec("ROLLBACK");
    await vi.runAllTimersAsync();
    expect(await pass).toBe(1);
    expect(journal.lookupOperation(eligible)).toBeNull();
    expect(journal.lookupOperation(template)?.state).toBe("done");
  } finally { if (writer.raw.inTransaction) writer.exec("ROLLBACK"); writer.close(); vi.useRealTimers(); }
});

it("stops retrying a busy journal after a bounded pass and reports it", async () => {
  const { file } = fixture(); openJournal(file);
  const writer = openDb(file, { busyTimeoutMs: 0, checkpointOnClose: false });
  writer.exec("BEGIN IMMEDIATE");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    const started = Date.now();
    const pass = pruneJournal(file, 1000, "hub", new Set(), () => false);
    await vi.runAllTimersAsync();
    expect(await pass).toBe(0);
    expect(Date.now() - started).toBe(59_000);
    expect(log.mock.calls.flat().join(" ")).toMatch(/busy.*next/i);
  } finally { writer.exec("ROLLBACK"); writer.close(); vi.useRealTimers(); log.mockRestore(); }
});

it("interrupts a busy retry immediately on shutdown", async () => {
  const { file } = fixture(); openJournal(file);
  const writer = openDb(file, { busyTimeoutMs: 0, checkpointOnClose: false });
  writer.exec("BEGIN IMMEDIATE");
  const controller = new AbortController();
  vi.useFakeTimers();
  try {
    let finished = false;
    const pass = pruneJournal(file, 1000, "hub", new Set(), () => controller.signal.aborted, controller.signal).then(count => { finished = true; return count; });
    await Promise.resolve(); expect(finished).toBe(false);
    controller.abort();
    expect(await pass).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { writer.exec("ROLLBACK"); writer.close(); vi.useRealTimers(); }
});

it("keeps oversized or excessively long action histories and reservation-linked operations", async () => {
  const { file } = fixture(), journal = openJournal(file), many = `accept-${syncId(11)}`, big = `accept-${syncId(12)}`, reserved = `accept-${syncId(13)}`, bigAction = `accept-${syncId(14)}`, aggregate = `accept-${syncId(15)}`;
  completedSync(journal, many, "sync-accept", Array.from({ length: 256 }, () => "staged"));
  journal.begin({ id: big, machineId: operation.machineId, expectedEpoch: null, kind: "sync-accept", args: {} });
  journal.record(big, "done", { value: "x".repeat(1024 * 1024) });
  journal.begin({ id: bigAction, machineId: operation.machineId, expectedEpoch: null, kind: "sync-accept", args: {} });
  journal.record(bigAction, "staged", { value: "x".repeat(1024 * 1024) }); journal.record(bigAction, "done", {});
  journal.begin({ id: aggregate, machineId: operation.machineId, expectedEpoch: null, kind: "sync-accept", args: {} });
  for (let i = 0; i < 3; i++) journal.record(aggregate, "staged", { value: "x".repeat(800 * 1024) });
  journal.record(aggregate, "done", {});
  completedSync(journal, reserved); ageAndRelease(file, [many, big, bigAction, aggregate, reserved]);
  const db = openDb(file);
  try {
    migratePeerReservationTables(db);
    db.prepare("INSERT INTO roam_peer_reservations(alias_key,machine_id,operation_id,reservation_json) VALUES ('fixture',?,?, '{}')")
      .run(operation.machineId, `${reserved}-install`);
  } finally { db.close(); }
  expect(await pruneJournal(file, 1000, "hub", new Set(), () => false)).toBe(0);
  for (const id of [many, big, bigAction, aggregate, reserved]) expect(journal.lookupOperation(id)?.state).toBe("done");
});

it("keeps unknown completed operations across multiple retention pages", async () => {
  const { file } = fixture(), journal = openJournal(file);
  journal.begin({ ...operation, id: "read-0", kind: "cursor", args: {} });
  journal.record("read-0", "done", { value: { lastSeq: 0 } });
  copyCompletedOperations(file, "read-0", Array.from({ length: 259 }, (_, i) => `read-${i + 1}`));
  expect(await pruneJournal(file, Date.now() + 1000, "hub", new Set(), () => false)).toBe(0);
  for (let i = 0; i < 260; i++) expect(journal.lookupOperation(`read-${i}`)?.state).toBe("done");
});
it("changed arguments under one ID refuse before effect", () => {
  const { file } = fixture();
  const journal = openJournal(file);
  journal.begin(operation);
  const changed: Operation = { ...operation, args: { ...operation.args, artifact: "artifact-2" } };
  expect(() => journal.begin(changed)).toThrow(/arguments/i);
  expect(journal.read(operation.id)).toEqual([]);
  expect(journal.begin(operation)).toEqual({ kind: "pending", result: null });
});

it("canonical arguments ignore object key order but preserve array order and epoch", () => {
  const { file } = fixture();
  const journal = openJournal(file);
  journal.begin(operation);
  const reordered: Operation = {
    ...operation,
    args: { chunks: ["a", "b"], options: { alpha: 1, beta: 2 }, artifact: "artifact-1" },
  };
  expect(journal.begin(reordered)).toEqual({ kind: "pending", result: null });
  expect(() => journal.begin({ ...reordered, args: { ...reordered.args, chunks: ["b", "a"] } })).toThrow(/arguments/i);
  expect(() => journal.begin({ ...operation, expectedEpoch: 5 })).toThrow(/arguments/i);
  expect(() => journal.begin({ ...operation, kind: "export" })).toThrow(/arguments/i);
  expect(() => journal.begin({ ...operation, machineId: "00000000-0000-4000-8000-000000000002" })).toThrow(/arguments/i);
});

it("restart preserves pending actions", () => {
  const { file } = fixture();
  const first = openJournal(file);
  first.begin(operation);
  first.record(operation.id, "received", { chunk: 0 });
  first.record(operation.id, "received", { chunk: 1 });
  const restarted = openJournal(file);
  expect(restarted.begin(operation)).toEqual({ kind: "pending", result: null });
  expect(restarted.read(operation.id)).toEqual([
    { action: "received", result: { chunk: 0 } },
    { action: "received", result: { chunk: 1 } },
  ]);
  restarted.record(operation.id, "done", { installed: true });
  expect(openJournal(file).begin(operation)).toEqual({ kind: "done", result: { installed: true } });
});

async function compileJournal(root: string): Promise<void> {
  await build({
    configFile: false, logLevel: "silent", ssr: { target: "node", noExternal: true },
    build: {
      ssr: resolve("packages/roam/src/journal.ts"), target: "node22", outDir: join(root, "bundle"),
      rollupOptions: {
        external: id => id.startsWith("node:") || id === "better-sqlite3" || id === "sqlite-vec",
        output: { format: "es", entryFileNames: "journal.mjs", codeSplitting: false },
      },
    },
  });
}

it("a fresh process recovers pending actions after the writer exits", async () => {
  const { root, file } = fixture();
  await compileJournal(root);
  const runner = join(root, "runner.mjs");
  writeFileSync(runner, `import { openJournal } from './bundle/journal.mjs';
const op = ${JSON.stringify(operation)};
const journal = openJournal(process.argv[2]);
if (process.argv[3] === 'write') { journal.begin(op); journal.record(op.id, 'received', {chunk: 7}); process.exit(0); }
console.log(JSON.stringify({state: journal.begin(op), actions: journal.read(op.id)}));\n`);
  const run = (action: string) => spawnSync(process.execPath, [runner, file, action], { encoding: "utf8", timeout: 2000 });
  expect(run("write").status).toBe(0);
  const recovered = run("read");
  expect(recovered.status).toBe(0);
  expect(JSON.parse(recovered.stdout)).toEqual({
    state: { kind: "pending", result: null }, actions: [{ action: "received", result: { chunk: 7 } }],
  });
  openJournal(file).record(operation.id, "done", { installed: true });
  expect(JSON.parse(run("read").stdout).state).toEqual({ kind: "done", result: { installed: true } });
});

it("concurrent processes reserve the operation ID once", async () => {
  const { root, file } = fixture();
  await compileJournal(root);
  const runner = join(root, "race.mjs");
  writeFileSync(runner, `import { openJournal } from './bundle/journal.mjs';
await new Promise(resolve => process.stdin.once('data', resolve));
console.log(JSON.stringify(openJournal(process.argv[2]).begin(${JSON.stringify(operation)})));\n`);
  function start(): { send(): void; result: Promise<{ code: number | null; stdout: string; stderr: string }> } {
    const child = spawn(process.execPath, [runner, file], { stdio: ["pipe", "pipe", "pipe"], timeout: 3000 });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    const result = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
      child.once("error", reject);
      child.once("close", code => resolveResult({ code, stdout, stderr }));
    });
    return { send: () => child.stdin.end("go"), result };
  }
  const first = start(), second = start();
  first.send(); second.send();
  const results = await Promise.all([first.result, second.result]);
  expect(results.map(result => result.code), results.map(result => result.stderr).join("\n")).toEqual([0, 0]);
  expect(results.map(result => JSON.parse(result.stdout).kind).sort()).toEqual(["new", "pending"]);
  expect(openJournal(file).read(operation.id)).toEqual([]);
});

it("terminal results cannot be replaced by a later retry", () => {
  const { file } = fixture();
  const journal = openJournal(file);
  journal.begin(operation);
  journal.record(operation.id, "done", { result: "committed" });
  journal.record(operation.id, "done", { result: "committed" });
  expect(() => journal.record(operation.id, "done", { result: "different" })).toThrow();
  expect(() => journal.record(operation.id, "more-work", {})).toThrow();
  expect(journal.read(operation.id)).toEqual([{ action: "done", result: { result: "committed" } }]);
  expect(openJournal(file).begin(operation)).toEqual({ kind: "done", result: { result: "committed" } });
});

it("rejects malformed operation data and records without a preceding begin", () => {
  const { file } = fixture();
  const journal = openJournal(file);
  expect(() => journal.record("missing", "done", {})).toThrow();
  expect(() => journal.begin({ ...operation, args: { count: Number.NaN } })).toThrow();
  expect(() => journal.begin({ ...operation, args: { count: Number.MAX_SAFE_INTEGER + 1 } })).toThrow();
  expect(() => journal.begin({ ...operation, args: { value: undefined } } as unknown as Operation)).toThrow();
  expect(() => journal.begin({ ...operation, machineId: "box-1.invalid" })).toThrow();
  expect(() => journal.begin({ ...operation, expectedEpoch: 0 })).toThrow();
  expect(journal.begin(operation)).toEqual({ kind: "new", result: null });
});

it("uses private files and leaves the separate freeze journal untouched", () => {
  const { file } = fixture();
  const journal = openJournal(file);
  journal.begin(operation);
  const db = openDb(file);
  try {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'freeze_journal'").get()).toBeUndefined();
    db.exec("CREATE TABLE freeze_journal(session_id TEXT, state TEXT); INSERT INTO freeze_journal VALUES ('session-1', 'freezing')");
    journal.record(operation.id, "done", { ok: true });
    expect(db.prepare("SELECT session_id, state FROM freeze_journal").all()).toEqual([{ session_id: "session-1", state: "freezing" }]);
  } finally { db.close(); }
  if (process.platform !== "win32") {
    expect(lstatSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  }
});

it("repairs an owned existing journal directory and file to private modes", () => {
  const { file } = fixture();
  mkdirSync(dirname(file), { mode: 0o755 });
  const db = openDb(file); db.close();
  if (process.platform !== "win32") {
    chmodSync(dirname(file), 0o755);
    chmodSync(file, 0o644);
  }
  openJournal(file).begin(operation);
  if (process.platform !== "win32") {
    expect(lstatSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  }
});

it.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("refuses a foreign-owned destination directory without changing it", () => {
  const { file } = fixture();
  mkdirSync(dirname(file), { mode: 0o755 });
  chmodSync(dirname(file), 0o755);
  const uid = process.getuid!();
  const identity = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
  try { expect(() => openJournal(file)).toThrow(/unsafe/i); }
  finally { identity.mockRestore(); }
  expect(lstatSync(dirname(file)).mode & 0o777).toBe(0o755);
  expect(existsSync(file)).toBe(false);
});

it.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("refuses a foreign-owned journal file without changing it", () => {
  const { file } = fixture();
  mkdirSync(dirname(file), { mode: 0o700 });
  writeFileSync(file, "", { mode: 0o644 });
  chmodSync(file, 0o644);
  const uid = process.getuid!();
  let checks = 0;
  const identity = vi.spyOn(process, "getuid").mockImplementation(() => ++checks === 2 ? uid + 1 : uid);
  try { expect(() => openJournal(file)).toThrow(/unsafe/i); }
  finally { identity.mockRestore(); }
  expect(lstatSync(file).mode & 0o777).toBe(0o644);
});

it.each(["-wal", "-shm"])("refuses a symlink SQLite %s sidecar without touching its target", suffix => {
  const { root, file } = fixture();
  mkdirSync(dirname(file), { mode: 0o700 });
  const target = join(root, "sidecar-target");
  writeFileSync(target, "unchanged");
  symlinkSync(target, file + suffix);
  expect(() => openJournal(file)).toThrow(/symlink|unsafe/i);
  expect(readFileSync(target, "utf8")).toBe("unchanged");
});

it("refuses symlink journal files and directories", () => {
  const { root, file } = fixture();
  const outside = join(root, "other.db");
  const target = openDb(outside);
  target.exec("CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES ('unchanged')");
  target.close();
  mkdirSync(dirname(file), { mode: 0o700 });
  symlinkSync(outside, file);
  expect(() => openJournal(file)).toThrow(/symlink|unsafe/i);
  const check = openDb(outside);
  try {
    expect(check.prepare("SELECT value FROM sentinel").get()).toEqual({ value: "unchanged" });
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'roam_operations'").get()).toBeUndefined();
  } finally { check.close(); }
  rmSync(file);
  rmSync(dirname(file), { recursive: true });
  const otherDir = join(root, "other-dir");
  mkdirSync(otherDir, { mode: 0o700 });
  chmodSync(otherDir, 0o700);
  symlinkSync(otherDir, dirname(file));
  expect(() => openJournal(file)).toThrow(/symlink|unsafe/i);
});
