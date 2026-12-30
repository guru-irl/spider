import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { openDb } from "@spider/db-core";
import { stageArtifact } from "../artifacts";
import { openOutgoingStaging } from "../staging";
import { expect, it, onTestFinished, vi } from "vitest";
import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";

it("accepts one bulk artifact for the authorized move store", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  f.config.limits.bulkCutoffBytes = 1800;
  f.config.limits.bulkApplyRows = 2;
  const insert = f.repo.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES (?,'fixture',?,1)");
  for (const uuid of ["bulk-a", "bulk-b", "bulk-c"]) insert.run(uuid, uuid.repeat(180));
  const refused: unknown[] = [], storeBegins: unknown[] = [];
  let hello: unknown;
  f.hooks(async (request, run) => {
    if (request.kind === "hello") return hello = await run();
    if (request.kind === "artifact" && request.move?.storeKey) {
      const input = request.input as { action: string; operation: { args: { kind: string } } };
      if (input.action === "begin") {
        const { storeKey, ...sessionScope } = request.move;
        storeBegins.push({ storeKey, kind: input.operation.args.kind });
        if (input.operation.args.kind === "bulk-batch") {
          refused.push(await f.boxCall({ ...request, move: sessionScope }));
          refused.push(await f.boxCall({ ...request, move: { ...request.move, movingEpoch: request.move.movingEpoch + 1 } }));
        }
      }
    }
    return run();
  });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped" } } });
  expect(hello).toMatchObject({ ok: true, value: { bulkStoreV1: f.config.limits.bulkMaxBytes } });
  expect(storeBegins.filter(begin => (begin as { kind: string }).kind === "bulk-batch")).toEqual([
    { storeKey: "repo:fixture-repo", kind: "bulk-batch" },
  ]);
  expect(refused).toEqual([
    expect.objectContaining({ ok: false, refusal: expect.objectContaining({ code: "home-conflict" }) }),
    expect.objectContaining({ ok: false, refusal: expect.objectContaining({ code: "home-conflict" }) }),
  ]);
  f.withPiStores(true, (project, repo) => {
    expect(project.prepare("SELECT task FROM runs WHERE session_id=? AND id='hub-run'").pluck().all(id)).toEqual(["hub task"]);
    expect(repo.prepare("SELECT uuid FROM memory ORDER BY uuid").pluck().all()).toEqual(["bulk-a", "bulk-b", "bulk-c", "hub-memory"]);
    expect(repo.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=?").pluck().get(mac)).toBe(1);
  });
  expect(f.launches).toEqual([]);
});

it("answers repeated scoped releases when cleanup wins between lookup and begin", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  expect(await f.relocate()).toMatchObject({ ok: true });
  f.writeBoxMemory();
  let first: unknown, second: unknown, missingAtomic: unknown, removed = 0;
  f.hooks(async (request, run) => {
    if (removed || request.kind !== "data" || !request.move || request.operation.kind !== "release-export") return run();
    const journal = f.target.options.journal;
    const capability = Object.getOwnPropertyDescriptor(journal, "beginRelease")!;
    Reflect.deleteProperty(journal, "beginRelease");
    try { missingAtomic = await f.boxCall(request); } finally { Object.defineProperty(journal, "beginRelease", capability); }
    expect(await run()).toMatchObject({ ok: true, value: { outcome: { code: 0 } } });
    const exportId = request.operation.args.exportId as string;
    const lookup = journal.lookupOperation!.bind(journal);
    const spy = vi.spyOn(journal, "lookupOperation").mockImplementation(id => {
      const result = lookup(id);
      if (id === exportId && !removed) {
        expect(result?.state).toBe("done");
        const db = openDb(join(f.box.root, "roam", "journal.db"), { fileMustExist: true });
        try {
          db.raw.transaction(() => {
            for (const id of [exportId, request.operation.id]) {
              db.prepare("DELETE FROM roam_operation_actions WHERE operation_id=?").run(id);
              removed += db.prepare("DELETE FROM roam_operations WHERE operation_id=?").run(id).changes;
            }
          }).immediate();
        } finally { db.close(); }
      }
      return result;
    });
    try { first = await f.boxCall(request); } finally { spy.mockRestore(); }
    second = await f.boxCall(request);
    expect(journal.lookupOperation!(exportId)).toBeNull();
    expect(journal.lookupOperation!(request.operation.id)).toBeNull();
    return second;
  });
  const result = await f.relocate(mac);
  expect(removed).toBe(2);
  expect(missingAtomic).toMatchObject({ ok: true, value: { outcome: { code: 1 } } });
  for (const reply of [first, second]) expect(reply).toMatchObject({ ok: true, value: { outcome: { code: 0, value: { released: null } } } });
  expect(result).toMatchObject({ ok: true });
});

it("retries a scoped release after both box records have expired", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  expect(await f.relocate()).toMatchObject({ ok: true });
  f.writeBoxMemory();
  let retried = 0;
  let retryResult: unknown, ordinaryResult: unknown, splitResult: unknown, wrongMoveResult: unknown, unreadableResult: unknown;
  let afterRetry: unknown;
  const refused: unknown[] = [];
  let bytesSurvived = false;
  f.hooks(async (request, run) => {
    if (retried || request.kind !== "data" || !request.move || request.operation.kind !== "release-export") return run();
    const savedRead = f.target.options.journal.read.bind(f.target.options.journal);
    const unreadable = vi.spyOn(f.target.options.journal, "read").mockImplementation(id => {
      if (id === request.operation.args.exportId) throw new Error("Unavailable journal");
      return savedRead(id);
    });
    try { const { move: _move, ...ordinary } = request; unreadableResult = await f.boxCall(ordinary); }
    finally { unreadable.mockRestore(); }
    const committed = await run();
    expect(committed).toMatchObject({ ok: true, value: { outcome: { code: 0 } } });
    const exportId = request.operation.args.exportId as string;
    const journal = openDb(join(f.box.root, "roam", "journal.db"), { fileMustExist: true });
    try {
      journal.raw.transaction(() => {
        for (const id of [exportId, request.operation.id]) {
          journal.prepare("DELETE FROM roam_operation_actions WHERE operation_id=?").run(id);
          expect(journal.prepare("DELETE FROM roam_operations WHERE operation_id=?").run(id).changes).toBe(1);
        }
      }).immediate();
    } finally { journal.close(); }
    retried++;
    refused.push(await f.boxCall({ ...request, operation: { ...request.operation, id: `other-${exportId}` } }));
    refused.push(await f.boxCall({ ...request, operation: { ...request.operation, expectedEpoch: 1 } }));
    refused.push(await f.boxCall({ ...request, operation: { ...request.operation, args: { ...request.operation.args, sha256: "bad" } } }));
    const lookup = vi.spyOn(f.target.options.journal, "lookupOperation").mockImplementation(() => { throw new Error("Unavailable journal"); });
    try { refused.push(await f.boxCall(request)); } finally { lookup.mockRestore(); }
    const journalPort = f.target.options.journal;
    const descriptor = Object.getOwnPropertyDescriptor(journalPort, "lookupOperation")!;
    Reflect.deleteProperty(journalPort, "lookupOperation");
    try { refused.push(await f.boxCall(request)); } finally { Object.defineProperty(journalPort, "lookupOperation", descriptor); }
    const realLookup = journalPort.lookupOperation!.bind(journalPort);
    let exportReads = 0;
    const reappeared = vi.spyOn(journalPort, "lookupOperation").mockImplementation(id =>
      id === exportId && ++exportReads === 2 ? { machineId: destination, state: "done" } : realLookup(id));
    try { refused.push(await f.boxCall(request)); } finally { reappeared.mockRestore(); }
    wrongMoveResult = await f.boxCall({ ...request, move: { ...request.move, movingEpoch: request.move.movingEpoch + 1 } });
    splitResult = await f.boxCall({ ...request, operation: { ...request.operation, id: `${exportId}-page-0`, kind: "split",
      args: { artifactId: exportId, manifestDigest: "a".repeat(64), head: "b".repeat(64), pageBytes: 100, index: 0 } } });
    const stage = join(f.box.root, "roam", "staging");
    await stageArtifact(f.file, "batch", f.config.limits, { root: stage, artifactId: exportId });
    try { refused.push(await f.boxCall(request)); }
    finally { const staging = openOutgoingStaging(stage, f.config.limits, false); try { staging.remove(exportId); } finally { staging.close(); } }
    const artifact = join(f.box.root, "roam", "staging", "outgoing", exportId);
    fs.mkdirSync(artifact);
    fs.writeFileSync(join(artifact, "remaining"), "keep");
    try {
      refused.push(await f.boxCall(request));
      bytesSurvived = fs.readFileSync(join(artifact, "remaining"), "utf8") === "keep";
    } finally { fs.rmSync(artifact, { recursive: true }); }
    const quota = openDb(join(f.box.root, "roam", "staging", "outgoing", "quota.db"), { fileMustExist: true });
    try {
      quota.prepare("INSERT INTO outgoing_artifacts(id,kind,current,pending,updated) VALUES (?,'batch',NULL,NULL,0)").run(exportId);
      refused.push(await f.boxCall(request));
      quota.prepare("DELETE FROM outgoing_artifacts WHERE id=?").run(exportId);
      quota.prepare("INSERT INTO outgoing_versions(artifact,version,manifest,committed) VALUES (?,'orphan','{}',0)").run(exportId);
      refused.push(await f.boxCall(request));
      quota.prepare("DELETE FROM outgoing_versions WHERE artifact=?").run(exportId);
      quota.prepare("INSERT INTO outgoing_allocations(path,artifact,bytes) VALUES (?,?,?)").run("orphan", exportId, 1);
      refused.push(await f.boxCall(request));
      quota.prepare("DELETE FROM outgoing_allocations WHERE path='orphan'").run();
    } finally { quota.close(); }
    f.target.options.journal.begin(request.operation);
    refused.push(await f.boxCall(request));
    const journalAgain = openDb(join(f.box.root, "roam", "journal.db"), { fileMustExist: true });
    try { journalAgain.prepare("DELETE FROM roam_operations WHERE operation_id=?").run(request.operation.id); }
    finally { journalAgain.close(); }
    // Neither an ordinary retry nor a scoped retry recreates a journal operation.
    const { move: _move, ...ordinary } = request;
    ordinaryResult = await f.boxCall(ordinary);
    // The first reply was lost. Retry the identical authorized request.
    retryResult = await f.boxCall(request);
    afterRetry = [journalPort.lookupOperation!(exportId), journalPort.lookupOperation!(request.operation.id)];
    return retryResult;
  });
  const result = await f.relocate(mac);
  expect(retryResult).toMatchObject({ ok: true, value: { outcome: { code: 0, value: { released: null } } } });
  expect(result).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "stopped" } } });
  expect(retried).toBe(1);
  expect(afterRetry).toEqual([null, null]);
  expect(unreadableResult).toMatchObject({ ok: true, value: { outcome: { code: 1, reason: "Release evidence is unavailable" } } });
  expect((unreadableResult as { value: { outcome: { causeCode?: string } } }).value.outcome.causeCode).toBeUndefined();
  expect(ordinaryResult).toMatchObject({ ok: true, value: { outcome: { code: 0, value: { released: null } } } });
  expect(splitResult).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
  expect(wrongMoveResult).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
  expect(refused).toEqual([
    expect.objectContaining({ ok: true, value: expect.objectContaining({ outcome: expect.objectContaining({ code: 1 }) }) }),
    expect.objectContaining({ ok: false, refusal: expect.objectContaining({ code: "invalid-arguments" }) }),
    expect.objectContaining({ ok: true, value: expect.objectContaining({ outcome: expect.objectContaining({ code: 2 }) }) }),
    ...Array.from({ length: 9 }, () => expect.objectContaining({ ok: true, value: expect.objectContaining({ outcome: expect.objectContaining({ code: 1 }) }) })),
  ]);
  expect(bytesSurvived).toBe(true);
  expect(f.repo.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=?").pluck().get(destination)).toBe(1);
});

it("reserves bulk export space above the free-space floor on a move source", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped" } } });
  f.writeBoxMemory();
  f.config.limits.bulkMaxBytes = 64 * 1024 * 1024;
  let checkingExport = false;
  const MiB = 1024n ** 2n;
  const statfs = fs.statfsSync;
  const spy = vi.spyOn(fs, "statfsSync").mockImplementation(((path, options) => {
    if (checkingExport && path === f.box.root && options?.bigint) return { bavail: (2048n + 64n) * MiB, bsize: 1n };
    return statfs(path, options);
  }) as typeof fs.statfsSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const exports: unknown[] = [];
  f.hooks(async (request, run) => {
    if (request.kind !== "data" || !request.move || request.operation.kind !== "export" || !request.operation.args.bulkStoreV1) return run();
    checkingExport = true;
    try { const reply = await run(); exports.push(reply); return reply; }
    finally { checkingExport = false; }
  });
  const returned = await f.relocate(mac);
  expect(exports).toEqual([expect.objectContaining({ ok: false, refusal: expect.objectContaining({ code: "source-space-low" }) })]);
  expect(returned).toMatchObject({ ok: false, step: "pull-source", refusal: { code: "source-space-low" } });
});
