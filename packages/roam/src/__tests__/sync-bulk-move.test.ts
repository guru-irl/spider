import { expect, it } from "vitest";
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
    expect(project.prepare("SELECT text FROM todos WHERE session_id=?").pluck().all(id)).toEqual(["hub todo"]);
    expect(repo.prepare("SELECT uuid FROM memory ORDER BY uuid").pluck().all()).toEqual(["bulk-a", "bulk-b", "bulk-c", "hub-memory"]);
    expect(repo.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=?").pluck().get(mac)).toBe(1);
  });
  expect(f.launches).toEqual([]);
});
