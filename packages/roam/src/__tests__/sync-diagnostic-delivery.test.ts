import { expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { testTmpDir } from "@spider/intercom/test-support";
import { main } from "../cli";
import { requestHubControl } from "../control-socket";
import { runHub, type HubRuntimePorts } from "../hub";
import { startV0Hub } from "../relocate/runtime";
import { createSync } from "../sync";
import * as revocation from "../revocation";
import * as upgrade from "../ledger-upgrade-sync";
import { requestV0Services } from "../relocate/service";
import * as inventory from "../store-inventory";
import { writeEnabledConfig } from "./fixtures/enabled-config";
import { network, BOX, BOX2, HUB } from "./sync-fixture";

function fixture() {
  const f = network(), root = mkdtempSync(join(testTmpDir(), "sd-"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); f.close(); rmSync(root, { recursive: true, force: true }); });
  return { f, root };
}

it("returns a safe inventory failure from the legacy hub socket", async () => {
  const { f, root } = fixture(), socketPath = join(root, "hub.sock");
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root });
  const hub = await runHub({ config: f.config, globalDb: f.global.db, journal: f.journal, clock: f.clock, sync,
    runtimeRoot: root, socketPath, identity: { pid: 12345, startIdentity: "fixture-process" },
    async probe() { return { kind: "live", startIdentity: "fixture-process" }; },
    async observe() { return { reachability: "unknown", readiness: null, suspensions: null }; },
    notices: { async publish() {}, async clear() {} }, placement: { async reconcile() { return { pending: [] }; } },
    async homeChangeInProgress() { return false; }, async prepare() {}, async drain() { await sync.drain(); }, closeStores() {},
  } as HubRuntimePorts);
  try {
    vi.spyOn(inventory, "listStoreKeys").mockImplementation(() => { throw new RangeError("/private/example"); });
    const result = await requestHubControl(socketPath, { op: "sync", machine: BOX });
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ outcomes: [{ reason: "sync gather unknown RangeError" }] });
    expect(JSON.stringify(result)).not.toContain("/private/");
  } finally { await hub.stop(); }
});

it("delivers an inventory failure through the v0 socket and CLI in text and JSON", async () => {
  const { f, root } = fixture();
  writeEnabledConfig(root, { peers: f.config.peers });
  const hub = await startV0Hub(root, { openCore: () => ({ root, config: f.config, db: f.global.db, close() {} }),
    transport: f.transport, clock: f.clock });
  try {
    vi.spyOn(inventory, "listStoreKeys").mockImplementation(() => { throw new RangeError("/private/example"); });
    for (const json of [false, true]) {
      const out: string[] = [], err: string[] = [];
      const code = await main(["roam", "sync", ...(json ? ["--json"] : [])], { out: text => out.push(text), err: text => err.push(text) });
      expect(code).toBe(1);
      const text = out.join("") + err.join("");
      expect(text).toContain("sync gather unknown RangeError");
      expect(text).not.toContain("/private/");
      if (json) expect(JSON.parse(out.join("")).value.outcomes[0].reason).toBe("sync gather unknown RangeError");
    }
  } finally { await hub.stop(); }
});


it.each([["SQLITE_BUSY", "SqliteError"], ["SQLITE_CORRUPT", "SqliteError"], ["ENOSPC", "Error"]] as const)(
  "keeps %s in v0 JSON and text diagnostics", async (causeCode, kind) => {
    const { f, root } = fixture();
    writeEnabledConfig(root, { peers: f.config.peers });
    const hub = await startV0Hub(root, { openCore: () => ({ root, config: f.config, db: f.global.db, close() {} }),
      transport: f.transport, clock: f.clock });
    try {
      vi.spyOn(inventory, "listStoreKeys").mockImplementation(() => { throw Object.assign(new Error("/private/example"), { code: causeCode }); });
      for (const json of [false, true]) {
        const out: string[] = [], err: string[] = [];
        expect(await main(["roam", "sync", ...(json ? ["--json"] : [])], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
        const text = out.join("") + err.join("");
        expect(text).toContain(causeCode); expect(text).toContain(`sync gather unknown ${kind}`);
        expect(text).not.toContain("/private/");
        if (json) expect(JSON.parse(out.join("")).value.outcomes[0]).toMatchObject({ causeCode, operationId: BOX });
      }
    } finally { await hub.stop(); }
  });

it("reports synchronous discovery failure to the periodic peer observer", async () => {
  const { f } = fixture();
  let observed!: (rows: readonly { reason: string; operationId: string }[]) => void;
  const seen = new Promise<readonly { reason: string; operationId: string }[]>(resolve => { observed = resolve; });
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root, onPeerSync(_peer, rows) { observed(rows); } });
  vi.spyOn(inventory, "listStoreKeys").mockImplementation(() => { throw new RangeError("/private/example"); });
  sync.start();
  try {
    const timer = f.timers.find(row => row.ms === 0 && !row.cancelled)!;
    timer.fn();
    expect(await seen).toMatchObject([{ reason: "sync gather unknown RangeError", operationId: BOX }]);
  } finally { sync.stop(); await sync.drain(); }
});

it("reports a rejected shared planned inventory round and notifies periodic observers", async () => {
  const { f } = fixture();
  const rowsSeen: Array<readonly { reason: string; operationId: string }[]> = [];
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root, revocationDb: f.global.db,
    onPeerSync(_peer, rows) { rowsSeen.push(rows); } });
  vi.spyOn(revocation, "isRevoked").mockReturnValue(false);
  vi.spyOn(revocation, "syncHandshake").mockImplementation(() => { throw new RangeError("/private/example"); });
  vi.spyOn(upgrade, "upgradePlan").mockReturnValue({ hub: HUB, digest: "a".repeat(64),
    holders: [{ machine: BOX, key: "global", stream: "b", instance: "c" }] } as never);
  const rows = await sync.syncBackground();
  await sync.drain();
  expect(rows).toMatchObject([{ code: 1, reason: "sync gather unknown RangeError" }]);
  expect(rowsSeen).toMatchObject([[{ reason: "sync gather unknown RangeError", operationId: BOX }]]);
});

it("does not start a joined global flush after a planned inventory rejection", async () => {
  const { f } = fixture();
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root, revocationDb: f.global.db });
  vi.spyOn(revocation, "isRevoked").mockReturnValue(false);
  vi.spyOn(revocation, "syncHandshake").mockImplementation(() => { throw new RangeError("/private/example"); });
  vi.spyOn(upgrade, "upgradePlan").mockReturnValue({ hub: HUB, digest: "a".repeat(64),
    holders: [{ machine: BOX, key: "global", stream: "b", instance: "c" }] } as never);
  const original = f.stores.head.bind(f.stores);
  let calls = 0;
  vi.spyOn(f.stores, "head").mockImplementation(key => {
    if (++calls > 1) throw new TypeError("/private/unexpected-flush");
    return original(key);
  });
  const rows = await sync.sync(BOX);
  expect(rows.map(row => row.reason)).toEqual(["sync gather unknown RangeError"]);
});

it("retains successful rows beside a peer failure and preserves its operation ID", async () => {
  const f = network([BOX, BOX2]);
  onTestFinished(() => { vi.restoreAllMocks(); f.close(); });
  f.seed(BOX2);
  const original = f.stores.cursor.bind(f.stores);
  vi.spyOn(f.stores, "cursor").mockImplementation((key, machine, ...args) => {
    if (machine === BOX) throw Object.assign(new RangeError("/private/example"), { code: "ENOSPC" });
    return original(key, machine, ...args);
  });
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root });
  const rows = await sync.syncBackground();
  expect(rows).toContainEqual(expect.objectContaining({ code: 1, reason: "sync pull global RangeError", operationId: BOX, causeCode: "ENOSPC" }));
  expect(rows.some(row => row.code === 0), JSON.stringify(rows)).toBe(true);
});

it("keeps a disabled hub refusal and a disconnected socket distinct from sync failures", async () => {
  const { f, root } = fixture();
  writeEnabledConfig(root, { peers: f.config.peers });
  let enabled = false;
  const hub = await startV0Hub(root, { openCore: () => ({ root, config: f.config, db: f.global.db, close() {} }),
    readConfig: () => ({ ...f.config, enabled }), transport: f.transport, clock: f.clock });
  try {
    expect(await requestV0Services(root).sync({})).toMatchObject({ code: 1, reason: "roaming-disabled", value: null });
    enabled = true;
  } finally { await hub.stop(); }
  const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "sync"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
  expect(out.join("") + err.join("")).toContain("hub is unavailable");
  expect(out.join("") + err.join("")).not.toContain("sync gather");
});
