import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import * as registry from "@spider/herdr/sessions/registry";
import { expect, it, vi } from "vitest";
import { main } from "../cli";
import type { Peer } from "../contracts";
import { openJournal, pruneJournal } from "../journal";
import { withProvisionConfiguration } from "../provision-config";
import { readV0Routes } from "../relocate/intercom-routes";
import { handleRelocateAgent } from "../relocate/remote";
import { createV0Runtime } from "../relocate/runtime";
import { readPeerRevocation } from "../revocation";
import { readLocalIdentity } from "../runtime";
import { enrollmentFixture, HUB } from "./fixtures/enrollment";

const OTHER = "00000000-0000-4000-8000-000000000003";
const MOVE = "v0-00000000-0000-4000-8000-000000000004";
const REMOVE = "remove-box";
type Fixture = ReturnType<typeof enrollmentFixture>;
type Confirmation = (prompt: string) => Promise<string | null>;

async function command(...args: string[]) {
  return invoke(args);
}
async function invoke(args: readonly string[], confirmation?: Confirmation) {
  const out: string[] = [], err: string[] = [];
  const code = await main(["roam", ...args, "--json"], { out: chunk => out.push(chunk), err: chunk => err.push(chunk) },
    confirmation && { v0: { confirmation } });
  expect(out).toHaveLength(1);
  return { code, result: JSON.parse(out[0]), stderr: err.join("") };
}
function remove(peer: Pick<Peer, "alias" | "machineId">, { id = REMOVE, yes = true, confirmation }: {
  id?: string | null; yes?: boolean; confirmation?: Confirmation;
} = {}) {
  return invoke(["remove", peer.alias, "--from", peer.machineId, ...(id ? ["--operation-id", id] : []), ...(yes ? ["--yes"] : [])], confirmation);
}
async function removeText(peer: Pick<Peer, "alias" | "machineId">) {
  const err: string[] = [];
  const code = await main(["roam", "remove", peer.alias, "--from", peer.machineId, "--yes"],
    { out: () => {}, err: chunk => err.push(chunk) });
  return { code, stderr: err.join("") };
}
async function forget(peer: Peer) {
  expect((await command("forget", peer.alias, "--confirm", `destroyed ${peer.machineId}`)).result)
    .toMatchObject({ code: 0, reason: "machine-forgotten" });
}
async function enrolled({ forgotten = true } = {}) {
  const f = enrollmentFixture();
  const install = await f.enroll(f.remote);
  expect(install.code, install.errors).toBe(0);
  const [peer] = readLocalIdentity(f.root).peers;
  expect(peer).toMatchObject({ alias: f.remote.alias, machineId: f.remote.claimed });
  if (forgotten) await forget(peer);
  return { f, peer };
}
function journalPath(f: Fixture): string { return join(f.root, "roam", "journal.db"); }
function journalRead<T>(f: Fixture, read: (db: Db) => T): T {
  const db = openDbReadOnly(journalPath(f));
  if (!db) throw new Error("Missing fixture journal");
  try { return read(db); } finally { db.close(); }
}
function journalWrite(f: Fixture, sql: string): void {
  const db = openDb(journalPath(f), { fileMustExist: true, checkpointOnClose: false });
  try { db.exec(sql); } finally { db.close(); }
}
function projection(f: Fixture) {
  const config = readFileSync(f.configFile, "utf8"), routes = readFileSync(f.routeFile, "utf8");
  return { config, routes };
}
function rowBytes(f: Fixture, alias: string) {
  const { config, routes } = projection(f);
  const find = (rows: readonly Peer[]) => rows.find(peer => peer.alias === alias);
  const reservation = journalRead(f, db => db.prepare("SELECT reservation_json FROM roam_peer_reservations WHERE alias_key=?")
    .pluck().get(alias.toLowerCase()));
  return [JSON.stringify(find(JSON.parse(config).peers)), JSON.stringify(find(JSON.parse(routes).sendTo)), reservation];
}
function state(f: Fixture) {
  return { ...projection(f), homes: f.db.prepare("SELECT * FROM session_homes ORDER BY session_id").all(),
    journal: journalRead(f, db => ["roam_operations", "roam_operation_actions", "roam_machine_revocations", "roam_peer_reservations",
      "roam_peer_reservation_import", "roam_provision_attempts"].map(table =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table) ? db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all() : null)),
    remote: [...f.remote.actions] };
}
function addHome(f: Fixture, machineId: string, homeState: "running" | "stopped" | "moving" | null, destination: string | null = null) {
  f.db.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state,destination,move_id) VALUES(?,?,1,100,?,?,?)`)
    .run(`demo-${homeState}`, machineId, homeState, destination, homeState === "moving" ? MOVE : null);
}
function expectRemoved(reply: Awaited<ReturnType<typeof remove>>, peer: Peer, id = REMOVE) {
  expect(reply.code, reply.stderr).toBe(0);
  expect(reply.result).toEqual({ code: 0, reason: "peer-removed", operationId: id, value: { alias: peer.alias, machineId: peer.machineId },
    home: null, epoch: null, repairCommand: null });
}

it("lists the forgotten-peer removal syntax in help", async () => {
  const help: string[] = [];
  expect(await main(["--help"], { out: text => help.push(text), err: () => {} })).toBe(0);
  expect(help.join("")).toContain("spider roam remove <alias> --from <uuid> [--operation-id <id>] [--yes] [--json]");
});

it("removes only the forgotten peer on a disabled hub and can enroll the alias again", async () => {
  const f = enrollmentFixture(), b = f.addTarget("box-b", "core-b");
  for (const box of [f.remote, b]) {
    const enrolled = await f.enroll(box, `enroll-${box.alias}`);
    expect(enrolled.code, enrolled.errors).toBe(0);
  }
  const [a, old] = readLocalIdentity(f.root).peers;
  const actions = [f.remote.actions.length, b.actions.length];
  const before = rowBytes(f, a.alias);
  await forget(old);
  const setEnabled = (enabled: boolean) => writeFileSync(f.configFile, JSON.stringify({ ...JSON.parse(projection(f).config), enabled }));
  setEnabled(false);
  const done = await remove(old);
  expectRemoved(done, old);
  expect(rowBytes(f, old.alias)).toEqual([undefined, undefined, undefined]);
  expect(rowBytes(f, a.alias)).toEqual(before);
  expect([f.remote.actions.length, b.actions.length]).toEqual(actions);
  expect(readLocalIdentity(f.root).enabled).toBe(false);
  expect(readPeerRevocation(f.root, old.machineId)).toBe(true);
  expect((await remove(old)).result).toEqual(done.result);

  setEnabled(true);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([a]);
  const replacement = f.addTarget(b.alias, b.coreId, { ...b.paths, globalRoot: "/home/demo/new-spider", npmPrefix: "/home/demo/new-runtime",
    agentDir: "/home/demo/new-agent" });
  const enrolled = await f.enroll(replacement);
  expect(enrolled.code, enrolled.errors).toBe(0);
  expect(replacement.claimed).not.toBe(old.machineId);
  expect(readLocalIdentity(f.root).peers).toMatchObject([a, { alias: old.alias, machineId: replacement.claimed }]);
  const installed = rowBytes(f, old.alias);
  expect((await remove(old)).result).toEqual(done.result);
  expect(rowBytes(f, old.alias)).toEqual(installed);
  expect(readPeerRevocation(f.root, old.machineId)).toBe(true);
  expect(readPeerRevocation(f.root, replacement.claimed!)).toBe(false);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo.map(peer => peer.machineId)).toEqual([a.machineId, replacement.claimed]);
});

it("refuses an alias confirmation after the alias is enrolled again", async () => {
  const { f, peer } = await enrolled();
  expectRemoved(await remove(peer), peer);
  const replacement = f.addTarget(peer.alias, f.remote.coreId, { ...f.remote.paths,
    globalRoot: "/home/demo/new-spider", npmPrefix: "/home/demo/new-runtime", agentDir: "/home/demo/new-agent" });
  const install = await f.enroll(replacement);
  expect(install.code, install.errors).toBe(0);
  expect(replacement.claimed).not.toBe(peer.machineId);
  const before = state(f);

  const refused = await command("forget", peer.alias, "--confirm", `destroyed ${peer.alias}`);
  expect(refused.code).toBe(2);
  expect(refused.result.reason).toBe("destroyed-machine-confirmation-required");
  expect(refused.stderr).toContain(`--confirm "destroyed ${replacement.claimed}"`);
  expect(readLocalIdentity(f.root).peers).toMatchObject([{ alias: peer.alias, machineId: replacement.claimed }]);
  expect(readPeerRevocation(f.root, replacement.claimed!)).toBe(false);
  expect(state(f)).toEqual(before);
});

it("replays a removal without an explicit ID after journal pruning", async () => {
  const { f, peer } = await enrolled();
  const done = await remove(peer, { id: null });
  expectRemoved(done, peer, `remove-peer-${peer.machineId}`);
  await pruneJournal(journalPath(f), Date.now() + 60_000, "hub", new Set(), () => false);
  expect((await remove(peer, { id: null })).result).toEqual(done.result);
});

it("refuses a different request that uses an existing removal ID", async () => {
  const { f, peer } = await enrolled();
  expectRemoved(await remove(peer), peer);
  const before = state(f);
  expect((await remove({ ...peer, alias: "different" })).result).toMatchObject({ code: 1, reason: "peer-mismatch" });
  expect((await remove({ ...peer, machineId: OTHER })).result).toMatchObject({ code: 1, reason: "peer-mismatch" });
  expect(state(f)).toEqual(before);
});

it("does not borrow a provision attempt's ID", async () => {
  const { f, peer } = await enrolled();
  const before = state(f), id = f.reservations.get(peer.alias)!.operationId;
  for (const collision of [id, `${id}-install`]) {
    expect((await remove(peer, { id: collision })).result).toMatchObject({ code: 1, reason: "peer-mismatch" });
  }
  expect(state(f)).toEqual(before);
});

it("does not borrow an ID reserved before a provision actually begins", async () => {
  const { f, peer } = await enrolled();
  const reservation = await withProvisionConfiguration(f.root, () => f.reservations.reserve({ alias: "pending-box", paths: f.paths,
    core: { local: "local-core", remote: "pending-core" }, operationId: "reserved-only" }));
  expect(f.journal.lookupOperation(reservation.operationId)).toBeNull();
  const before = state(f);
  expect((await remove(peer, { id: "reserved-only-install" })).result).toMatchObject({ code: 1, reason: "peer-mismatch" });
  expect(state(f)).toEqual(before);
});

it.each([
  { name: "a malformed UUID", flags: ["--from", "not-a-uuid", "--yes"] },
  { name: "missing --from", flags: ["--yes"] },
  { name: "missing --from value", flags: ["--from"] },
  { name: "duplicate --from", flags: ["--from", OTHER, "--from", OTHER] },
  { name: "duplicate --operation-id", flags: ["--from", OTHER, "--operation-id", REMOVE, "--operation-id", REMOVE] },
  { name: "duplicate --yes", flags: ["--from", OTHER, "--yes", "--yes"] },
  { name: "an unknown flag", flags: ["--from", OTHER, "--not-a-flag"] },
])("rejects $name without touching the hub", async ({ flags }) => {
  const f = enrollmentFixture(true);
  const before = state(f);
  expect(await command("remove", f.peer.alias, ...flags)).toMatchObject({ code: 2, result: { code: 2, reason: "invalid-arguments" } });
  expect(state(f)).toEqual(before);
});

it("checks the exact case and from UUID before reading revocation", async () => {
  const { f, peer } = await enrolled({ forgotten: false });
  const before = state(f);
  for (const request of [{ ...peer, alias: peer.alias.toUpperCase() }, { ...peer, machineId: OTHER }]) {
    expect((await remove(request)).result).toMatchObject({ code: 1, reason: "peer-mismatch" });
  }
  expect(await removeText({ ...peer, machineId: OTHER })).toMatchObject({ code: 1,
    stderr: expect.stringMatching(/^peer-mismatch\. .*spider roam status.*alias and UUID[^\n]*\n$/) });
  expect(state(f)).toEqual(before);
});

it("refuses peer-not-revoked when forget was skipped", async () => {
  const { f, peer } = await enrolled({ forgotten: false });
  const before = state(f);
  expect((await remove(peer)).result).toMatchObject({ code: 1, reason: "peer-not-revoked" });
  expect(await removeText(peer)).toMatchObject({ code: 1, stderr: expect.stringContaining(
    `spider roam forget ${peer.machineId} --confirm "destroyed ${peer.machineId}"\n`) });
  expect(readPeerRevocation(f.root, peer.machineId)).toBe(false);
  expect(state(f)).toEqual(before);
});

it.each(["running", "stopped", null] as const)("refuses peer-has-homes for a raw %s home", async homeState => {
  const { f, peer } = await enrolled();
  addHome(f, peer.machineId, homeState);
  const before = state(f);
  expect((await remove(peer)).result).toMatchObject({ code: 1, reason: "peer-has-homes" });
  expect(await removeText(peer)).toMatchObject({ code: 1,
    stderr: expect.stringMatching(/^peer-has-homes\. .*spider roam status.*homes[^\n]*\n$/) });
  expect(state(f)).toEqual(before);
});

it("checks homes and peer work before an unrelated move", async () => {
  const { f, peer } = await enrolled();
  addHome(f, HUB, "moving", OTHER);
  f.journal.begin({ id: "pending-install", kind: "provision", machineId: peer.machineId, expectedEpoch: null, args: {} });
  const withWork = state(f);
  expect((await remove(peer)).result).toMatchObject({ code: 1, reason: "peer-operation-incomplete" });
  expect(state(f)).toEqual(withWork);
  addHome(f, peer.machineId, "stopped");
  const withHome = state(f);
  expect((await remove(peer)).result).toMatchObject({ code: 1, reason: "peer-has-homes" });
  expect(state(f)).toEqual(withHome);
});

it("treats a readable but unattributed operation as involving the peer", async () => {
  const { f, peer } = await enrolled();
  f.journal.begin({ id: "pending-import", kind: "artifact-transfer", machineId: HUB, expectedEpoch: null, args: {} });
  const before = state(f);
  expect((await remove(peer)).result).toMatchObject({ code: 1, reason: "peer-operation-incomplete" });
  expect(await removeText(peer)).toMatchObject({ code: 1,
    stderr: expect.stringMatching(/^peer-operation-incomplete\. .*spider roam status.*unfinished work[^\n]*\n$/) });
  expect(state(f)).toEqual(before);
});

it("refuses peer-move-in-flight for a hub move before the home changes", async () => {
  const { f, peer } = await enrolled();
  f.journal.begin({ id: MOVE, kind: "relocate-v0", machineId: HUB, expectedEpoch: 1, args: {} });
  const before = state(f);
  expect((await remove(peer)).result).toMatchObject({ code: 1, reason: "peer-move-in-flight" });
  expect(await removeText(peer)).toMatchObject({ code: 1,
    stderr: expect.stringMatching(/^peer-move-in-flight\. .*move.*finish[^\n]*\n$/) });
  expect(state(f)).toEqual(before);
});

it("refuses removal when the local roaming config is unavailable", async () => {
  const f = enrollmentFixture(true);
  unlinkSync(f.configFile);
  expect(await remove(f.peer)).toMatchObject({ code: 1, result: { code: 1, reason: "roaming-config-unavailable" } });
  expect(existsSync(f.configFile)).toBe(false);
});

it("refuses removal on a box with the Mac hub requirement", async () => {
  const f = enrollmentFixture();
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: OTHER }));
  writeFileSync(f.configFile, JSON.stringify({ enabled: false, role: "box", machineId: OTHER, hubMachineId: HUB,
    peers: [], coreUnit: "herdr-core.service" }));
  const before = state(f);
  expect(await remove(f.peer)).toMatchObject({ code: 1, result: { code: 1, reason: "mac-hub-required" } });
  expect(state(f)).toEqual(before);
});

it("refuses removal with a version 2 route file without suggesting a retry", async () => {
  const { f, peer } = await enrolled();
  f.writeRoutes({ version: 2, sendTo: [peer], acceptFrom: [] });
  const before = state(f);
  expect(await remove(peer)).toMatchObject({ code: 1, result: { code: 1, reason: "peer-route-unsupported" }, stderr: "" });
  expect(state(f)).toEqual(before);
});

it("refuses a conflicting legacy reservation instead of declaring removal pending", async () => {
  const f = enrollmentFixture();
  f.seedLegacyPeer();
  await forget(f.peer);
  f.writeRoutes({ version: 1, sendTo: [{ ...f.peer, node: "/home/demo/bin/other-node" }], acceptFrom: [] });
  const before = state(f);
  expect(await remove(f.peer)).toMatchObject({ code: 1, result: { code: 1, reason: "peer-mismatch" } });
  expect(state(f)).toEqual(before);
});

it("refuses removal when the imported legacy reservation has changed", async () => {
  const f = enrollmentFixture();
  const legacy = f.seedLegacyPeer();
  await withProvisionConfiguration(f.root, async () => { f.reservations.importLegacy(); });
  f.writeLegacy({ ...legacy, operationId: "changed-legacy-op" });
  await forget(f.peer);
  const before = state(f);
  const raw = readFileSync(f.reservationFile);

  expect(await remove(f.peer)).toMatchObject({ code: 1, result: { code: 1, reason: "peer-mismatch" }, stderr: "" });
  expect(state(f)).toEqual(before);
  expect(readFileSync(f.reservationFile)).toEqual(raw);
});

it("returns remove-pending for unreadable evidence and for a busy configuration lock", async () => {
  const { f, peer } = await enrolled();
  const before = state(f);
  f.db.pragma("user_version = 13");
  expect((await remove(peer)).result).toMatchObject({ code: 3, reason: "remove-pending", operationId: REMOVE });
  expect(state(f)).toEqual(before);
  f.db.pragma("user_version = 15");
  await withProvisionConfiguration(f.root, async () => {
    expect((await remove(peer)).result).toMatchObject({ code: 3, reason: "remove-pending", operationId: REMOVE });
  });
  expect(state(f)).toEqual(before);
});

it("does not add consent to a retry command before intent", async () => {
  const { f, peer } = await enrolled();
  const before = state(f), confirmation = vi.fn(async () => "yes");
  f.db.pragma("user_version = 13");
  const retry = `remove-pending. Retry the same request: spider roam remove ${peer.alias} --from ${peer.machineId} --operation-id ${REMOVE}`;
  const interactive = await remove(peer, { yes: false, confirmation });
  expect(interactive.result).toMatchObject({ code: 3, reason: "remove-pending", operationId: REMOVE });
  expect(interactive.stderr).toBe(`${retry} --json\n`);
  expect(confirmation).not.toHaveBeenCalled();
  expect((await remove(peer)).stderr).toBe(`${retry} --yes --json\n`);
  expect(state(f)).toEqual(before);
});

it("refuses to remove an alias whose managed route no longer matches", async () => {
  const { f, peer } = await enrolled();
  f.writeRoutes({ version: 1, sendTo: [{ ...peer, machineId: OTHER }], acceptFrom: [] });
  const before = state(f);
  expect((await remove(peer)).result).toMatchObject({ code: 1, reason: "peer-mismatch" });
  expect(state(f)).toEqual(before);
});

it.each([false, true])("removes a first box with an older managed route release (interrupted=%s)", async interrupted => {
  const f = enrollmentFixture();
  f.seedLegacyPeer();
  const olderRoute = { ...f.peer, cli: f.peer.cli.replace(/[a-f0-9]{64}/, "0".repeat(64)) };
  expect(olderRoute.cli).not.toBe(f.peer.cli);
  f.writeRoutes({ version: 1, sendTo: [olderRoute], acceptFrom: [] });
  await forget(f.peer);

  if (interrupted) {
    const write = registry.writePrivateJson;
    const stop = vi.spyOn(registry, "writePrivateJson").mockImplementation(async (file, value, ...options) => {
      await write(file, value, ...options);
      if (file === f.routeFile) throw new Error("Interrupted after route rename");
    });
    try {
      expect(await remove(f.peer)).toMatchObject({ code: 3, result: { code: 3, reason: "remove-pending" } });
    } finally { stop.mockRestore(); }
    expect(rowBytes(f, f.peer.alias)).toEqual([JSON.stringify(f.peer), undefined, expect.any(String)]);
  }
  expectRemoved(await remove(f.peer, { yes: !interrupted }), f.peer);
  expect(rowBytes(f, f.peer.alias)).toEqual([undefined, undefined, undefined]);
  expect(readPeerRevocation(f.root, f.peer.machineId)).toBe(true);
});

it("does not remove a hand-configured peer without a managed reservation", async () => {
  const f = enrollmentFixture(true);
  await forget(f.peer);
  f.writeRoutes({ version: 1, sendTo: [f.peer], acceptFrom: [] });
  const before = state(f);
  expect((await remove(f.peer)).result).toMatchObject({ code: 1, reason: "peer-mismatch" });
  expect(state(f)).toEqual(before);
});

it("declines without journaling and allows a later confirmation of the same ID", async () => {
  const { f, peer } = await enrolled();
  const before = state(f), confirmation = vi.fn(async () => "no");
  expect((await remove(peer, { yes: false, confirmation })).result).toMatchObject({ code: 1, reason: "consent-refused" });
  expect(confirmation).toHaveBeenCalledOnce();
  expect(state(f)).toEqual(before);
  expectRemoved(await remove(peer, { yes: false, confirmation: async () => "yes" }), peer);
});

it("uses a removal-specific reason for missing consent without a TTY or --yes", async () => {
  const { f, peer } = await enrolled();
  const before = state(f);
  expect((await remove(peer, { yes: false })).result).toMatchObject({ code: 1, reason: "remove-consent-required" });
  expect(state(f)).toEqual(before);
});

it("checks preconditions before prompting and again under the lock after consent", async () => {
  const { f, peer } = await enrolled({ forgotten: false });
  const confirmation = vi.fn(async (prompt: string) => {
    expect(prompt).toContain(peer.alias);
    expect(prompt).toContain(peer.machineId);
    expect(prompt).toMatch(/config entry.*route.*reservation.*revocation.*permanent/i);
    await withProvisionConfiguration(f.root, () => addHome(f, peer.machineId, "stopped"));
    return "yes";
  });
  expect((await remove(peer, { yes: false, confirmation })).result).toMatchObject({ code: 1, reason: "peer-not-revoked" });
  expect(confirmation).not.toHaveBeenCalled();
  await forget(peer);
  const before = state(f);
  expect((await remove(peer, { yes: false, confirmation })).result).toMatchObject({ code: 1, reason: "peer-has-homes" });
  expect(confirmation).toHaveBeenCalledOnce();
  const { homes, ...after } = state(f);
  expect(homes).toMatchObject([{ machine_id: peer.machineId, state: "stopped" }]);
  expect({ ...after, homes: before.homes }).toEqual(before);
});

it.each(["intent", "route", "config"] as const)("resumes only the exact removal after interruption at %s", async boundary => {
  const { f, peer } = await enrolled();
  const actualWrite = registry.writePrivateJson;
  const stop = vi.spyOn(registry, "writePrivateJson").mockImplementation(async (file, value, ...options) => {
    if (boundary === "intent" && file === f.routeFile) throw new Error("Interrupted after intent");
    await actualWrite(file, value, ...options);
    if (file === (boundary === "route" ? f.routeFile : f.configFile)) throw new Error("Interrupted after rename");
  });
  try {
    expect((await remove(peer)).result).toMatchObject({ code: 3, reason: "remove-pending", operationId: REMOVE });
  } finally { stop.mockRestore(); }
  expect(f.journal.read(REMOVE).map(row => row.action)).toEqual(["peer-publish-intent"]);
  const [configured, routed, reserved] = rowBytes(f, peer.alias);
  expect(configured !== undefined).toBe(boundary !== "config");
  expect(routed !== undefined).toBe(boundary === "intent");
  expect(reserved).toEqual(expect.any(String));
  if (boundary === "intent") {
    const snapshot = state(f);
    expect((await remove(peer, { id: "other-removal" })).result).toMatchObject({ code: 1, reason: "peer-operation-incomplete" });
    expect(state(f)).toEqual(snapshot);
  }
  expectRemoved(await remove(peer, { yes: false }), peer);
  expect(f.journal.read(REMOVE).map(row => row.action)).toEqual(["peer-publish-intent", "done"]);
  expect(rowBytes(f, peer.alias)).toEqual([undefined, undefined, undefined]);
});

it("replays a begun removal interrupted before the publication intent", async () => {
  const { f, peer } = await enrolled();
  journalWrite(f, `CREATE TRIGGER interrupt_remove_intent BEFORE INSERT ON roam_operation_actions
    WHEN NEW.operation_id='remove-box' AND NEW.action='peer-publish-intent' BEGIN SELECT RAISE(ABORT,'fixture interrupted intent'); END`);
  const before = rowBytes(f, peer.alias);
  expect((await remove(peer)).result).toMatchObject({ code: 3, reason: "remove-pending" });
  expect(f.journal.lookupOperation(REMOVE)?.state).toBe("pending");
  expect(f.journal.read(REMOVE)).toEqual([]);
  expect(rowBytes(f, peer.alias)).toEqual(before);
  journalWrite(f, "DROP TRIGGER interrupt_remove_intent");
  expectRemoved(await remove(peer, { yes: false }), peer);
});

it("keeps the reservation if the final receipt fails to commit", async () => {
  const { f, peer } = await enrolled();
  journalWrite(f, `CREATE TRIGGER interrupt_remove_done BEFORE INSERT ON roam_operation_actions
    WHEN NEW.operation_id='remove-box' AND NEW.action='done' BEGIN SELECT RAISE(ABORT,'fixture interrupted done'); END`);
  expect((await remove(peer)).result).toMatchObject({ code: 3, reason: "remove-pending" });
  expect(rowBytes(f, peer.alias)).toEqual([undefined, undefined, expect.any(String)]);
  journalWrite(f, "DROP TRIGGER interrupt_remove_done");
  expectRemoved(await remove(peer), peer);
  expect(rowBytes(f, peer.alias)).toEqual([undefined, undefined, undefined]);
});

it("fences new selections and stale handles in an already running hub transport", async () => {
  const { f, peer } = await enrolled({ forgotten: false });
  const live = createV0Runtime(f.root, { liveHub: true });
  try {
    const { transport } = live.options;
    const handle = await transport.resolve(peer);
    expect(handle.machineId).toBe(peer.machineId);
    await forget(peer);
    expect(live.options.config.peers).toEqual([]); // The config still names the peer; its fence takes effect immediately.
    expect(readLocalIdentity(f.root).peers).toEqual([peer]);
    expectRemoved(await remove(peer), peer);
    await expect(transport.resolve(peer)).rejects.toThrow("V0 peer was forgotten");
    await expect(transport.exec(handle, ["roam", "agent", "--v0"], { timeoutMs: 200, maxBytes: 1024 }))
      .rejects.toThrow("V0 peer was forgotten");
  } finally { await live.close(); }
});

it("refuses v0 ingress from the old UUID even when the hub retains its pre-removal roster", async () => {
  const { f, peer } = await enrolled({ forgotten: false });
  const roster = readLocalIdentity(f.root);
  const live = createV0Runtime(f.root, { liveHub: true, readConfig: () => roster });
  try {
    const input = { version: 1, kind: "data", operation: { id: "fixture-cursor", machineId: HUB, kind: "cursor", expectedEpoch: null,
      args: { storeKey: "global", sourceMachine: peer.machineId, stream: OTHER } } };
    expect(await handleRelocateAgent(input, live.options)).toMatchObject({ ok: true, value: { outcome: { code: 0, value: { lastSeq: 0 } } } });
    await forget(peer);
    expectRemoved(await remove(peer), peer);
    expect(roster.peers).toEqual([peer]);
    expect(await handleRelocateAgent(input, live.options)).toMatchObject({ ok: true, value: { outcome: { code: 2, reason: "Invalid agent operation" } } });
    const artifact = { version: 1, kind: "artifact", sourceMachine: peer.machineId,
      input: { action: "status", operation: { id: "fixture-artifact", machineId: HUB, kind: "artifact-transfer", expectedEpoch: null, args: {} } }, bytes: null };
    expect(await handleRelocateAgent(artifact, live.options)).toMatchObject({ ok: false,
      refusal: { message: "The artifact sender is not an enrolled v0 peer." } });
  } finally { await live.close(); }
});

it("excludes a forgotten UUID even when the direct Intercom reader sees its stale route", async () => {
  const { f, peer } = await enrolled({ forgotten: false });
  const original = readFileSync(f.routeFile);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([peer]);
  await forget(peer);
  expectRemoved(await remove(peer), peer);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([]);
  // Model a stale copy of the direct route file. No stale route can undo a UUID fence.
  writeFileSync(f.routeFile, original);
  expect(readV0Routes(f.root, readLocalIdentity(f.root)).sendTo).toEqual([]);
});

it("blocks an old first-box provision until writable repair completes its outer receipt", async () => {
  const f = enrollmentFixture(), legacy = f.seedLegacyPeer();
  const original = readFileSync(f.reservationFile);
  await forget(f.peer);
  const id = legacy.operationId, installOperationId = `${id}-install`;
  const releaseHash = f.installedCli.split("/spider-releases/")[1].split("/")[0], contextDigest = "b".repeat(64);
  f.journal.begin({ id, machineId: legacy.machineId, kind: "provision-cli", expectedEpoch: null, args: { firstBoxContext: { ...legacy, paths: { ...legacy.paths }, core: { ...legacy.core } } } });
  f.journal.begin({ id: installOperationId, machineId: legacy.machineId, kind: "provision", expectedEpoch: null, args: { releaseHash } });
  f.journal.record(id, "human-consent", { operationId: id, machineId: legacy.machineId, target: legacy.alias, consent: "destination-auth", releaseHash });
  f.journal.record(installOperationId, "done", { code: 0, reason: "installed-hosting-disabled", operationId: installOperationId,
    home: null, epoch: null, repairCommand: null, value: { hostingReady: false } });
  f.journal.record(id, "provision-completed", { releaseHash, contextDigest, installOperationId });
  const before = state(f);
  expect((await remove(f.peer)).result).toMatchObject({ code: 1, reason: "peer-operation-incomplete" });
  expect(state(f)).toEqual(before);
  expect(openJournal(journalPath(f)).lookupOperation(id)?.state).toBe("done");
  expectRemoved(await remove(f.peer), f.peer);
  expect(rowBytes(f, f.peer.alias)).toEqual([undefined, undefined, undefined]);
  expect(readFileSync(f.reservationFile)).toEqual(original);
  await withProvisionConfiguration(f.root, () => f.reservations.importLegacy());
  expect(f.reservations.get(legacy.alias)).toBeNull();
  expect(readPeerRevocation(f.root, legacy.machineId)).toBe(true);
});
