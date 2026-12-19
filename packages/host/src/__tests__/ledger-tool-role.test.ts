import { expect, it } from "vitest";
import { getAction } from "../dispatch";
import { fixture, add } from "./ledger-parent-fixture";

it("refuses stale contexts, injected scope, cancellation and lost admission before writes", async () => {
  const f = fixture();
  await f.start();
  expect(getAction("todo")).toBeUndefined();
  expect(await f.execute(add, "stale", undefined, { ...f.ctx, sessionManager: { getSessionId: () => "other" } })).toMatchObject({ isError: true });
  expect(await f.execute({ ...add, cwd: f.ctx.cwd, sessionId: "other" })).toMatchObject({ isError: true });
  expect(await f.execute(add, "cancel", AbortSignal.abort())).toMatchObject({ isError: true });
  f.gate.kind = "blocked";
  await expect(f.execute(add)).rejects.toThrow(/ownership/);
  expect(f.db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
});

it("does not issue parent access or orchestration to a child", async () => {
  const f = fixture(15, true);
  await f.start();
  expect(await f.execute(add)).toMatchObject({ isError: true, details: { rows: [] } });
  expect(await f.execute({ action: "status", op: "refresh" })).toMatchObject({ isError: true, details: { rows: [] } });
  expect(getAction("run")).toBeUndefined();
  expect(f.opened).toHaveLength(0);
});
