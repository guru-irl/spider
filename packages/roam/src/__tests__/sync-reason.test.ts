import { expect, it, onTestFinished, vi } from "vitest";
import { createSync } from "../sync";
import { safeControlOutcome } from "../commands";
import type { Outcome } from "../contracts";
import { network, BOX } from "./sync-fixture";

function fixture() {
  const f = network();
  onTestFinished(() => { vi.restoreAllMocks(); f.close(); });
  const service = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root });
  return { f, service };
}
function result(reason: string): Outcome<unknown> {
  return { code: 1, reason, operationId: "op-1", home: null, epoch: null, repairCommand: null, value: null };
}

it("reports the direction and store for an unexpected pull error without its message", async () => {
  const { f, service } = fixture();
  vi.spyOn(f.stores, "cursor").mockImplementation(() => { throw new TypeError("/private/example"); });
  const rows = await service.sync(BOX);
  expect(rows.find(row => row.code !== 0)).toMatchObject({ code: 1, reason: "sync pull global TypeError", operationId: BOX });
});

it("reports push errors and preserves retryable exit status", async () => {
  const { f, service } = fixture();
  vi.spyOn(f.stores, "head").mockImplementation(() => { throw Object.assign(new RangeError("/private/example"), { retryable: true }); });
  const rows = await service.sync(BOX);
  expect(rows.find(row => row.code !== 0)).toMatchObject({ code: 3, reason: "sync push global RangeError", operationId: BOX });
});

it("reports discovery failures without inventing a store", async () => {
  const { f, service } = fixture();
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "stores") return bytes;
    const reply = JSON.parse(bytes.toString());
    reply.value.stores = ["not-a-store"];
    return Buffer.from(JSON.stringify(reply));
  });
  const rows = await service.sync(BOX);
  expect(rows.find(row => row.code !== 0)).toMatchObject({ reason: "sync gather unknown Error", operationId: BOX });
});

it("rejects path-bearing or forged multiline reasons at both CLI levels", () => {
  for (const reason of ["repo:/a/b", "sync pull global TypeError\n/private/example", "sync pull global TypeError/private/example"]) {
    expect(safeControlOutcome(result(reason)).reason).toBe("control-failed");
    const safe = safeControlOutcome({ ...result("Synchronization needs attention"), value: { outcomes: [result(reason)] } });
    expect((safe.value as { outcomes: Outcome<unknown>[] }).outcomes[0].reason).toBe("control-failed");
  }
});

it.each(["Ledger admission plan unavailable", "Peer is not admitted", "Ledger holder unavailable",
  "Global synchronization did not complete", "Global stream changed during synchronization"])("keeps the fixed sync reason %s at both CLI levels", reason => {
  expect(safeControlOutcome(result(reason)).reason).toBe(reason);
  const safe = safeControlOutcome({ ...result("Synchronization needs attention"), value: { outcomes: [result(reason)] } });
  expect((safe.value as { outcomes: Outcome<unknown>[] }).outcomes[0].reason).toBe(reason);
});
