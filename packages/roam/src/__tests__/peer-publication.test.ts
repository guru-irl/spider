import { afterEach, expect, it, vi } from "vitest";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReplica } from "@spider/db-core/testutil";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import type { Peer } from "../contracts";
import { openJournal } from "../journal";
import { preflightDirectPeerLocked, publishDirectPeerLocked, readPublishedDirectPeers, type PeerPublicationIntent } from "../peer-publication";
import { openPeerReservations } from "../peer-reservations";
import { parseV0RouteFile } from "../relocate/intercom-routes";
import { readLocalIdentity } from "../runtime";

const disk = vi.hoisted(() => ({ fail: null as { file: string; when: "before" | "after" } | null }));
vi.mock("node:fs/promises", async load => {
  const real = await load<typeof import("node:fs/promises")>();
  return { ...real, rename: async (...args: Parameters<typeof real.rename>) => {
    const fault = disk.fail?.file === args[1] ? disk.fail : null;
    if (fault?.when === "before") throw new Error("interrupted rename");
    const result = await real.rename(...args);
    if (fault?.when === "after") throw new Error("interrupted rename");
    return result;
  } };
});

const hubId = "10000000-0000-4000-8000-000000000001";
const paths = { node: "/bin/node", core: "/bin/hc", globalRoot: "/demo/root", npmPrefix: "/demo/npm", agentDir: "/demo/agent" };
const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => {
  disk.fail = null;
  for (const f of fixtures.splice(0)) f.close();
});
function peer(alias: string, machineId: string): Peer {
  return { alias, machineId, node: paths.node, core: paths.core, globalRoot: paths.globalRoot,
    agentDir: paths.agentDir, pi: "/demo/npm/bin/pi", cli: "/demo/npm/cli.mjs" };
}
const manual = peer("manual", "10000000-0000-4000-8000-000000000004");
const slots = (p: Peer | null) => ({ peer: p, route: p });
function fixture() {
  const f = createReplica("global", hubId); fixtures.push(f);
  const roam = join(f.root, "roam"), config = join(roam, "config.json"), route = join(roam, "intercom-v0.json");
  const journal = openJournal(join(roam, "journal.db")), store = openPeerReservations(f.root);
  const configBase = { enabled: true, role: "hub", machineId: hubId, hubMachineId: hubId, coreUnit: "launchd", limits: { peerConcurrency: 1 } };
  const write = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const configure = (peers: Peer[]) => write(config, { ...configBase, peers });
  const routes = (sendTo: Peer[], version = 1) => write(route, { version, sendTo, acceptFrom: [] });
  configure([]); routes([]); write(join(roam, "machine.json"), { machineId: hubId });
  const locked = <T>(work: () => T | Promise<T>) => withProcessLock(roam, "roam-configuration", async () => work());
  const reserve = (alias: string) => locked(() => {
    const saved = store.reserve({ alias, paths, core: { local: "hub-core", remote: alias }, operationId: `${alias}-provision` });
    return peer(saved.alias, saved.machineId);
  });
  const intent = (operationId: string, before: Peer | null, after: Peer | null): PeerPublicationIntent => {
    const target = before ?? after;
    if (!target) throw new Error("fixture needs a target");
    journal.begin({ id: operationId, kind: "provision-cli", machineId: target.machineId, expectedEpoch: null, args: {} });
    return { operationId, alias: target.alias, before: slots(before), after: slots(after) };
  };
  const publish = (change: PeerPublicationIntent) => locked(() => publishDirectPeerLocked(f.root, change));
  const live = () => {
    const parsed = readLocalIdentity(f.root);
    return readPublishedDirectPeers(f.root, parsed, parseV0RouteFile(read(route), parsed));
  };
  const bytes = () => [readFileSync(config), readFileSync(route)];
  return { ...f, config, route, journal, store, configBase, read, configure, routes, locked, reserve, intent, publish, live, bytes };
}

it("publishes a second alias without changing the existing peer, manual route, reservation, or settings", async () => {
  const f = fixture(), a = await f.reserve("box-a"), b = await f.reserve("box-b");
  f.configure([a]); f.routes([manual, a]);
  const savedA = JSON.stringify(f.store.get(a.alias));
  const change = f.intent("box-b-provision", null, b);
  await expect(f.publish(change)).resolves.toBeUndefined();
  expect(f.read(f.config)).toEqual({ ...f.configBase, peers: [a, b] });
  expect(f.read(f.route)).toEqual({ version: 1, sendTo: [manual, a, b], acceptFrom: [] });
  expect(JSON.stringify(f.store.get(a.alias))).toBe(savedA);
  expect(statSync(f.config).mode & 0o777).toBe(0o600);
  expect(statSync(f.route).mode & 0o777).toBe(0o600);
  const published = f.bytes();
  await f.publish(change);
  expect(f.bytes()).toEqual(published);
});

it("withholds a route-only managed peer and a managed route whose full config entry differs", async () => {
  const f = fixture(), a = await f.reserve("box-a"), b = await f.reserve("box-b");
  f.configure([a]); f.routes([manual, a, b]);
  expect(f.live()).toEqual([manual, a]);
  f.configure([a, { ...b, cli: "/previous/cli.mjs" }]);
  expect(f.live()).toEqual([manual, a]);
  f.configure([a, b]);
  expect(f.live()).toEqual([manual, a, b]);
});

it.each(["publish", "upgrade", "remove"] as const)("resumes %s at each rename boundary even after another alias publishes", async mode => {
  for (const boundary of ["route", "config", "after-config"] as const) {
    const f = fixture(), a = await f.reserve("box-a"), b = await f.reserve("box-b"), c = await f.reserve("box-c");
    const before = mode === "publish" ? null : b;
    const after = mode === "remove" ? null : mode === "upgrade" ? { ...b, cli: "/demo/npm/new/cli.mjs" } : b;
    f.configure(before ? [a, before] : [a]); f.routes(before ? [a, before, manual] : [a, manual]);
    const originalA = f.store.get(a.alias), change = f.intent(`box-b-${mode}`, before, after);
    disk.fail = { file: boundary === "route" ? f.route : f.config, when: boundary === "after-config" ? "after" : "before" };
    await expect(f.publish(change)).rejects.toThrow("provision-peer-publication-unconfirmed");
    disk.fail = null;
    expect(f.journal.read(change.operationId)).toEqual([{ action: "peer-publish-intent", result: change }]);
    const liveB = boundary === "route" ? before : boundary === "after-config" ? after : null;
    expect(f.live()).toEqual(boundary === "route" || mode === "upgrade" ? [a, ...(liveB ? [liveB] : []), manual] : [a, manual, ...(liveB ? [liveB] : [])]);
    await f.publish(f.intent("box-c-provision", null, c));
    await f.publish(change);
    const expectedConfig = mode === "publish" && boundary !== "after-config" ? [a, c, b] : [a, ...(after ? [after] : []), c];
    const expectedRoutes = mode === "upgrade" ? [a, after, manual, c]
      : mode === "remove" ? [a, manual, c] : boundary === "route" ? [a, manual, c, b] : [a, manual, b, c];
    expect(f.read(f.config).peers).toEqual(expectedConfig);
    expect(f.read(f.route).sendTo).toEqual(expectedRoutes);
    expect(f.live()).toEqual(expectedRoutes);
    expect(f.store.get(a.alias)).toEqual(originalA);
    expect(f.journal.read(change.operationId)).toHaveLength(1);
  }
});

it.each(["publish", "remove"] as const)("refuses a third target value during %s without overwriting another alias", async mode => {
  const f = fixture(), a = await f.reserve("box-a"), b = await f.reserve("box-b"), c = await f.reserve("box-c");
  const before = mode === "remove" ? b : null, after = mode === "publish" ? b : null;
  f.configure(before ? [a, before] : [a]); f.routes(before ? [a, before] : [a]);
  const change = f.intent(`box-b-${mode}`, before, after);
  disk.fail = { file: f.config, when: "before" };
  await expect(f.publish(change)).rejects.toThrow("provision-peer-publication-unconfirmed");
  disk.fail = null;
  await f.publish(f.intent("box-c-provision", null, c));
  f.configure([a, c, { ...b, cli: "/third/cli.mjs" }]);
  const conflict = f.bytes();
  await expect(f.publish(change)).rejects.toThrow("provision-peer-publication-unconfirmed");
  expect(f.bytes()).toEqual(conflict);
  expect(f.journal.read(change.operationId)).toHaveLength(1);
});

it("rejects a matching UUID under another spelling before recording an intent", async () => {
  const f = fixture(), b = await f.reserve("box-b");
  f.routes([{ ...b, alias: "BOX-B" }]);
  const original = f.bytes(), change = f.intent("box-b-provision", null, b);
  await expect(f.publish(change)).rejects.toThrow("provision-peer-state-conflict");
  expect(f.bytes()).toEqual(original);
  expect(f.journal.read(change.operationId)).toEqual([]);
});

it("does not mutate a v2 route file or record an intent to replace it", async () => {
  const f = fixture(), b = await f.reserve("box-b");
  f.routes([], 2);
  const original = f.bytes(), change = f.intent("box-b-provision", null, b);
  await expect(f.publish(change)).rejects.toThrow("provision-route-version-unsupported");
  expect(f.bytes()).toEqual(original);
  expect(f.journal.read(change.operationId)).toEqual([]);
});

it("counts the UTF-8 bytes of projected concurrent peers before any publication", async () => {
  const f = fixture(), b = await f.reserve("box-b"), change = f.intent("box-b-provision", null, b);
  const projected = Array.from({ length: 8 }, (_, i) => ({
    ...peer(`pending-${i}`, `10000000-0000-4000-8000-00000000001${i}`), agentDir: `/${"é".repeat(4090)}`,
  }));
  const original = f.bytes();
  await expect(f.locked(() => preflightDirectPeerLocked(f.root, change))).resolves.toBeUndefined();
  await expect(f.locked(() => preflightDirectPeerLocked(f.root, change, projected))).rejects.toThrow("provision-roster-too-large");
  expect(f.bytes()).toEqual(original);
  expect(f.journal.read(change.operationId)).toEqual([]);
});
