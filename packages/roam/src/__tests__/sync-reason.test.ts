import { expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Db } from "@spider/db-core";
import { putPlan, readUpgrade, saveBinding } from "@spider/db-core/roam/upgrade-state";
import { canonicalScopedJson, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import type { Pin, Sha } from "@spider/db-core/roam/upgrade-contracts";
import { createSync } from "../sync";
import { fixedSyncReasons, isSyncReason, syncReason } from "../sync-reason";
import { safeControlOutcome } from "../commands";
import type { Outcome } from "../contracts";
import { network, HUB, BOX, BOX2 } from "./sync-fixture";
import { deferred } from "./relocate-fakes";
function fixture(machines = [BOX]) {
  const f = network(machines);
  onTestFinished(() => { vi.restoreAllMocks(); f.close(); });
  const service = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root });
  return { f, service };
}
function result(reason: string): Outcome<unknown> { return { code: 1, reason, operationId: "op-1", home: null, epoch: null, repairCommand: null, value: null }; }
function bothReasons(reason: string): string[] {
  const nested = safeControlOutcome({ ...result("Synchronization needs attention"), value: { outcomes: [result(reason)] } });
  return [safeControlOutcome(result(reason)).reason, (nested.value as { outcomes: Outcome<unknown>[] }).outcomes[0].reason];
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
  for (const reason of ["repo:/a/b", "sync pull global TypeError\n/private/example", "sync pull global TypeError/private/example",
    "Ledger holder unavailable (repo:/private/example)", "Ledger holder unavailable (worktree:a:b)\nprivate",
    "sync pull worktree:a:b TypeError (worktree:x:y)"]) {
    expect(bothReasons(reason)).toEqual(["control-failed", "control-failed"]);
  }
});
it.each(["Ledger admission plan unavailable", "Peer is not admitted", "Ledger holder unavailable",
  "Global synchronization did not complete", "Global stream changed during synchronization", "Ledger holder unavailable (repo:my project (team))"])("keeps the fixed sync reason %s at both CLI levels", reason => {
  expect(bothReasons(reason)).toEqual([reason, reason]);
});
it("round-trips the entire fixed table through both sanitizers", () => {
  expect(fixedSyncReasons.length).toBeGreaterThan(30);
  for (const reason of fixedSyncReasons) {
    expect(bothReasons(reason)).toEqual([reason, reason]);
  }
});
it("keeps safe store keys and hashes paths, never exposing the path", () => {
  const uuid = "01234567-89ab-4cde-8abc-0123456789ab";
  const cases = [
    [undefined, "sync gather unknown Error"], ["global", "sync gather global Error"],
    [`repo:${uuid}`, `sync gather repo:${uuid} Error`], [`worktree:${uuid}:${uuid}`, `sync gather worktree:${uuid}:${uuid} Error`],
    ["repo:/private/example", "sync gather repo#ed5e8575e4c57b6e Error"], ["repo:foo\nbar", "sync gather repo#f0a7fa4a878c4d21 Error"],
    ["repo:fixture-repo", "sync gather repo:fixture-repo Error"], ["repo:研究 (team)", "sync gather repo:研究 (team) Error"],
    [`repo:${"a".repeat(220)}`, `sync gather repo:${"a".repeat(183)} [truncated] Error`],
    [`worktree:${"a".repeat(220)}:tree`, `sync gather worktree:${"a".repeat(179)} [truncated] Error`],
    [`repo:${"🙂".repeat(210)}`, `sync gather repo:${"🙂".repeat(183)} [truncated] Error`], [`repo:${"b".repeat(195)}`, `sync gather repo:${"b".repeat(195)} Error`],
    ["worktree:fixture-repo:workspace-0", "sync gather worktree:fixture-repo:workspace-0 Error"], ["repo:", "sync gather unknown Error"],
  ] as const;
  for (const [key, expected] of cases) {
    const reason = syncReason(new Error("/private/example"), "gather", key as never);
    expect(reason).toBe(expected); expect(isSyncReason(reason)).toBe(true);
    expect(bothReasons(reason)).toEqual([reason, reason]);
  }
  const withSuffix = "sync pull repo:研究 (team) TypeError (repo:研究 (team))"; expect(safeControlOutcome(result(withSuffix)).reason).toBe(withSuffix);
  const clipped = `repo:${"a".repeat(183)} [truncated]`, longSuffix = `sync pull ${clipped} TypeError (${clipped})`;
  expect([...clipped]).toHaveLength(200); expect(safeControlOutcome(result(longSuffix)).reason).toBe(longSuffix);
  const worktree = `worktree:${"a".repeat(179)} [truncated]`, refusal = `Ledger holder unavailable (${worktree})`; expect(safeControlOutcome(result(refusal)).reason).toBe(refusal);
  for (const tail of ["/private", "\nprivate"]) expect(syncReason(new Error(), "pull", `repo:${"a".repeat(220)}${tail}`)).toMatch(/^sync pull repo#[a-f0-9]{16} Error$/);
  expect(syncReason({ name: "TypeError", message: "/private" }, "pull")).toBe("sync pull unknown Unknown");
  expect(syncReason(Object.assign(new Error(), { name: "TypeError" }), "pull")).toBe("sync pull unknown Error");
});
it("rejects malformed or forged diagnostic suffixes", () => {
  for (const reason of ["sync pull global TypeError\n", "sync pull global TypeError /private", "sync pull repo:/a/b Error",
    "sync pull repo#ed5e8575e4c57b6E Error", "sync push global TypeError\u0000", "sync gather global SqliteError extra",
    `sync pull repo:${"b".repeat(196)} Error`, `Ledger holder unavailable (repo:${"b".repeat(196)})`]) {
    expect(isSyncReason(reason)).toBe(false);
    expect(safeControlOutcome(result(reason)).reason).toBe("control-failed");
  }
});
it.each([["SQLITE_BUSY", "SqliteError", "SQLITE_BUSY"], ["SQLITE_CORRUPT", "SqliteError", "SQLITE_CORRUPT"],
  ["ENOSPC", "Error", "ENOSPC"], ["SQLITE_INVENTED", "Error", undefined]] as const)("keeps only safe native code %s", async (code, kind, expected) => {
  const { f, service } = fixture();
  vi.spyOn(f.stores, "cursor").mockImplementation(() => { throw Object.assign(new Error("/private/example"), { code }); });
  const row = (await service.sync(BOX)).find(item => item.code !== 0)!;
  expect(row.reason).toBe(`sync pull global ${kind}`);
  expect(row.causeCode).toBe(expected);
  expect(safeControlOutcome(row).causeCode).toBe(expected);
});
it("keeps independent peer contexts when sync rounds overlap", async () => {
  const { f, service } = fixture([BOX, BOX2]);
  vi.spyOn(f.stores, "cursor").mockImplementation((_key, machine) => {
    if (machine === BOX) throw new TypeError("/private/one");
    throw new RangeError("/private/two");
  });
  const [one, two] = await Promise.all([service.sync(BOX), service.sync(BOX2)]);
  expect(one.find(row => row.code)?.reason).toBe("sync pull global TypeError");
  expect(two.find(row => row.code)?.reason).toBe("sync pull global RangeError");
});
it("attributes a failure in a joined global flush to its push", async () => {
  const { f } = fixture(), reached = deferred(), release = deferred();
  const local = f.global.db;
  f.replyHook((_peer, op, bytes) => { if (op.kind !== "stores") return bytes; const reply = JSON.parse(bytes.toString()); reply.value.stores = ["global"]; return Buffer.from(JSON.stringify(reply)); });
  let fail = false, newerHead = false;
  const original = f.stores.head.bind(f.stores);
  vi.spyOn(f.stores, "head").mockImplementation(key => {
    if (fail && key === "global") throw new TypeError("/private/example");
    const head = original(key);
    return newerHead && key === "global" ? { ...head, through: head.through + 1 } : head;
  });
  const service = createSync({ ...f, globalDb: local, stagingRoot: f.root, onPeerSync() { reached.resolve(); return release.promise; } });
  const running = service.sync(BOX);
  try {
    await Promise.race([reached.promise, running.then(() => { throw new Error("Callback not reached"); })]);
    newerHead = true;
    const joined = service.sync(BOX);
    fail = true; release.resolve();
    expect((await joined).find(row => row.code)?.reason).toBe("sync push global TypeError");
  } finally { release.resolve(); await running; await service.drain(); }
});
function plannedFixture() {
  const { f, service } = fixture(), global = f.global.db, box = f.remotes.get(BOX)!, key = box.worktree.storeKey;
  const project = f.stores.openStore(key).db;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex") as Sha;
  const pin = (db: Db): Pin => { const { store, instance } = readScopedStoreIdentity(db); return { machine: store.machineId, key: store.storeKey, stream: store.stream, instance }; };
  const cut = (p: Pin) => ({ ...p, through: 0, digest: sha(p.stream) });
  const generation = sha("generation"), hub = pin(global);
  const install = (db: Db, source: Pin) => {
    const local = pin(db);
    const value = { ...readUpgrade(db), ...local, kind: "upgrade", manifest: sha("manifest"), release: sha("release"), inventory: sha("inventory"),
      backup: sha("backup"), dispositions: [], roots: sha("[]"), cut: cut(local) };
    db.prepare("INSERT OR REPLACE INTO roam_ledger_upgrade VALUES (?,?)").run(canonicalScopedJson(["store"]), canonicalScopedJson(value));
    db.raw.transaction(() => saveBinding(db, { generation, hub: HUB, ...(local.machine !== HUB && { hubCut: cut(source) }) })).immediate();
  };
  install(global, hub); install(box.global.db, hub); install(project, pin(project)); install(box.worktree.db, pin(project));
  global.raw.transaction(() => putPlan(global, { hub: HUB, digest: generation, holders: [hub, pin(box.global.db), pin(project), pin(box.worktree.db)] })).immediate();
  return { f, service, key };
}
it.each(["pull", "push"] as const)("keeps %s direction inside a planned holder transfer", async direction => {
  const { f, service, key } = plannedFixture();
  if (direction === "pull") {
    const original = f.stores.cursor.bind(f.stores);
    vi.spyOn(f.stores, "cursor").mockImplementation((k, ...args) => { if (k === key) throw Object.assign(new TypeError("/private/example"), { code: "SQLITE_BUSY" }); return original(k, ...args); });
  } else {
    const original = f.stores.head.bind(f.stores);
    vi.spyOn(f.stores, "head").mockImplementation(k => { if (k === key) throw new RangeError("/private/example"); return original(k); });
  }
  const rows = await service.sync();
  const expected = `sync ${direction} worktree:fixture-repo:workspace-0 ${direction === "pull" ? "TypeError" : "RangeError"} (worktree:fixture-repo:workspace-0)`;
  expect(rows.filter(row => row.code).map(row => row.reason)).toEqual([expected]);
  const causeCode = direction === "pull" ? "SQLITE_BUSY" : undefined;
  expect(rows.find(row => row.code)?.causeCode).toBe(causeCode);
  expect(safeControlOutcome({ ...result("Synchronization needs attention"), value: { outcomes: rows } }).value).toMatchObject({ outcomes: [expect.objectContaining({ reason: expected, ...(causeCode && { causeCode }) })] });
});
it("keeps the existing store suffix on a planned holder refusal", async () => {
  const { f, service } = plannedFixture();
  f.replyHook((_peer, op, bytes) => { if (op.kind !== "stores") return bytes; const reply = JSON.parse(bytes.toString()); reply.value.stores = ["global"]; return Buffer.from(JSON.stringify(reply)); });
  const rows = await service.sync(), reason = "Ledger holder unavailable (worktree:fixture-repo:workspace-0)";
  expect(rows.filter(row => row.code).map(row => row.reason)).toEqual([reason]);
  expect(safeControlOutcome(result(reason)).reason).toBe(reason);
  expect(safeControlOutcome({ ...result("Synchronization needs attention"), value: { outcomes: rows } }).value).toMatchObject({ outcomes: [expect.objectContaining({ reason })] });
});
