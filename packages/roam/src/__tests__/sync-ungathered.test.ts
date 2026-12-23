import { expect, it, onTestFinished, vi } from "vitest";
import { join } from "node:path";
import { SCHEMA_VERSION } from "@spider/db-core";
import { seedSession } from "@spider/db-core/roam/seed";
import * as staging from "../staging";
import { loadPeerState } from "../peer-state";
import { createSync } from "../sync";
import { BOX, BOX2, network } from "./sync-fixture";

it.each(["schema mismatch", "offline"] as const)("syncs a shared store when a peer with an ungathered cache is %s", async failure => {
  const f = network([BOX, BOX2]);
  let sync: ReturnType<typeof createSync> | undefined;
  onTestFinished(async () => {
    try { await sync?.drain(); }
    finally { vi.restoreAllMocks(); f.close(); }
  });
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  const first = f.remotes.get(BOX)!, second = f.remotes.get(BOX2)!;
  const key = second.worktree.storeKey;
  const missing = join(first.global.root, "missing-checkout");
  first.global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','workspace-1',?)").run(missing);
  f.seed(BOX2, "from-box", "from-box");
  const hubStore = f.stores.openStore(key).db;
  hubStore.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('from-hub','from-hub',1)").run();
  seedSession(hubStore, "from-hub", 1, key, 4096);
  sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport,
    journal: f.journal, clock: f.clock, stores: f.stores });

  // A current inventory protects the key across peers, in both directions.
  const initial = await sync.sync();
  expect(initial.every(result => result.code === 0)).toBe(true);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).ungathered)
    .toContainEqual(expect.objectContaining({ key, scope: "worktree", code: "missing" }));
  expect(hubStore.prepare("SELECT id FROM sessions WHERE id='from-box'").get()).toBeUndefined();
  expect(second.worktree.db.prepare("SELECT id FROM sessions WHERE id='from-hub'").get()).toBeUndefined();

  if (failure === "offline") f.unavailable.add(BOX);
  else f.replyHook((peer, op, bytes) => {
    if (peer.machineId !== BOX || op.kind !== "stores") return bytes;
    const reply = JSON.parse(bytes.toString());
    reply.value.schema = SCHEMA_VERSION - 1;
    return Buffer.from(JSON.stringify(reply));
  });
  const results = await sync.sync();
  expect(results).toContainEqual(expect.objectContaining({ code: failure === "offline" ? 3 : 1 }));
  expect(hubStore.prepare("SELECT id,name FROM sessions WHERE id='from-box'").get()).toEqual({ id: "from-box", name: "from-box" });
  expect(second.worktree.db.prepare("SELECT id,name FROM sessions WHERE id='from-hub'").get()).toEqual({ id: "from-hub", name: "from-hub" });
  expect(results).toContainEqual(expect.objectContaining({ code: 0, reason: "pulled" }));
  expect(results).toContainEqual(expect.objectContaining({ code: 0, reason: "pushed" }));
  expect(f.global.db.prepare("SELECT session_id FROM session_homes WHERE session_id='from-box'").get()).toBeUndefined();

  // The same peer's next successful inventory restores the protection.
  f.unavailable.delete(BOX);
  f.replyHook(null);
  f.seed(BOX2, "later-box", "later-box");
  await sync.sync();
  expect(hubStore.prepare("SELECT id FROM sessions WHERE id='later-box'").get()).toBeUndefined();
});


it("reports unreadable stores without failing a sync", async () => {
  const f = network([BOX]);
  onTestFinished(() => { vi.restoreAllMocks(); f.close(); });
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  const key = f.remotes.get(BOX)!.worktree.storeKey;
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "stores") return bytes;
    const reply = JSON.parse(bytes.toString());
    reply.value.stores = reply.value.stores.filter((item: string) => item !== key);
    reply.value.ungathered = [{ key, scope: "worktree", path: "/private/store.db", code: "uninspectable", check: "sqlite-busy" }];
    return Buffer.from(JSON.stringify(reply));
  });
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root });
  let timing: any;
  const result = await sync.sync(undefined, value => { timing = value; });
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(timing.skipped).toContainEqual({ machineId: BOX, stores: [{ key, reason: "unreadable" }] });
  expect(JSON.stringify(timing.skipped)).not.toContain('/private/');
});
