import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
