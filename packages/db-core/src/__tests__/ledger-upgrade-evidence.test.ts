import { confirmedFiles, resolveManifest } from "../../../roam/src/ledger-upgrade-check";
import type { Manifest, Resolution } from "../../../roam/src/ledger-upgrade-contracts";

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { inspectLegacyFile, type LegacyInventory } from "../roam/upgrade-input";
import { createReplica } from "./roam-v14-replica";
import { openDb } from "../db";
import * as eventEvidence from "../roam/upgrade-event-evidence";
import { compareInputs, evidenceDigest, explainInputs, inspectNativeStart, routeRepoRows, type CollectedFile, type ReplayedCut } from "../roam/upgrade-evidence";



const hub = "11111111-1111-4111-8111-111111111111";
const key = "worktree:r:w";
const todo = { id: 1, uuid: "a".repeat(32), session_id: "child", seq: 1, text: "original", created_at: 1, updated_at: null, done: 0 };
const owner = { session: "child", root: "parent", project: key, instance: "worktree", machine: hub };
function file(scope: LegacyInventory["scope"], rows: Record<string, unknown>[], version = 14): LegacyInventory {
  return { scope, version, machine: hub, storeKey: scope === "repo" ? "repo:r" : key, stream: hub, head: 0,
    nativeProject: null, schema: [], digest: "a".repeat(64),
    file: { instance: scope, path: `/${scope}`, dev: "1", ino: "1", birthtimeNs: null, sha256: "b".repeat(64) },
    tables: { todos: { columns: Object.keys(rows[0] ?? todo), rows: structuredClone(rows) },
      sessions: { columns: ["id"], rows: [{ id: "child" }, { id: "parent" }] } } };
}

it("disables isolation for a peer-only conflicting event or an incomplete owner index", () => {
  const apply = eventEvidence.applyEventOwnerEvidence;
  const columns = ["id", "uuid", "run_id", "session_id", "type", "payload"];
  const full = { columns, rows: [{ id: 1, uuid: "peer-only", run_id: null, session_id: "other", type: "message", payload: "value" }] };
  const compact = { columns, rows: [], projection: { kind: "locators-v1", total: 1,
    allRowsSha256: "a".repeat(64), owners: [["peer-only", "other"]] } };
  const empty = { columns, rows: [] };
  for (const peer of [full, compact]) {
    const identity = { session: "held", safe: true, seen: false };
    apply(new Map([["peer-only", identity]]), [empty, peer]);
    expect(identity).toEqual({ session: "held", safe: false, seen: true });
  }
  const matched = { session: "held", safe: true, seen: false };
  const noIndex = { ...compact, projection: { ...compact.projection, owners: null } };
  const matching = { ...full, rows: [{ ...full.rows[0], session_id: "held" }] };
  apply(new Map([["peer-only", matched]]), [matching, noIndex]);
  expect(matched).toEqual({ session: "held", safe: false, seen: true });
  const absent = { session: "held", safe: true, seen: false };
  apply(new Map([["peer-only", absent]]), [empty]);
  expect(absent.seen).toBe(false);
});

it("rejects malformed compact event tables before their rows can prove ownership", () => {
  const row = { id: 1, uuid: "child", run_id: "run", session_id: "parent", type: "child_transcript", payload: "{}", ts: 1 };
  const table = { columns: Object.keys(row), rows: [row], projection: { kind: "locators-v1", total: 1,
    allRowsSha256: "a".repeat(64), owners: [] } };
  expect(eventEvidence.isEventTable(table)).toBe(true);
  expect(eventEvidence.isEventTable({ ...table, rows: [{ ...row, ts: { arbitrary: "value" } }] })).toBe(false);
  expect(eventEvidence.isEventTable({ ...table, rows: [{ ...row, payload: { blobBase64: "not base64" } }] })).toBe(false);
  expect(eventEvidence.isEventTable({ ...table, projection: { ...table.projection, total: 2 } })).toBe(false);
  expect(eventEvidence.isEventTable({ ...table, projection: { ...table.projection, extra: true } })).toBe(false);
  expect(eventEvidence.isEventTable({ ...table, rows: [{ ...row, type: "message" }] })).toBe(false);
});

it("never infers a peer event owner from incomplete compact coverage", () => {
  const locator = { id: 1, uuid: "child", run_id: "run", session_id: "parent", type: "child_transcript", payload: "{}" };
  const ordinary = { id: 2, uuid: "peer-only", run_id: null, session_id: "conflicting-owner", type: "message", payload: "secret" };
  const columns = Object.keys(locator);
  const full = { columns, rows: [locator, ordinary] };
  const compact = { columns, rows: [locator], projection: { kind: "locators-v1", total: 2,
    allRowsSha256: "a".repeat(64), owners: [["peer-only", "conflicting-owner"]] } };
  const read = eventEvidence.eventOwnerRows;
  const expected = [{ uuid: "child", session_id: "parent" }, { uuid: "peer-only", session_id: "conflicting-owner" }];
  expect(read(full)).toEqual(expected);
  expect(read(compact)).toEqual(expected);
  expect(read({ ...compact, projection: { ...compact.projection, owners: null } })).toBeNull();
  expect(read({ ...compact, projection: { ...compact.projection, total: 3 } })).toBeNull();
});

it("older repo and null child: route only to the proved worktree and coalesce exact originals", () => {
  const repo = file("repo", [todo, { ...todo, seq: 2, id: 2, uuid: "b".repeat(32), done: 1 }]);
  repo.schema.push({ name: "todos_fts", type: "table" });
  const work = file("worktree", [{ ...todo, id: 7 }]);
  const cut = routeRepoRows([repo, work], [owner]);
  expect(cut.impacts).toEqual([]);
  expect(cut.groups).toMatchObject([{ root: "parent", rows: [{ id: 7, instance: "worktree" }], sources: [{}, {}, {}] }]);
  expect(routeRepoRows([repo, work], []).impacts.length).toBeGreaterThan(0);
  expect(routeRepoRows([repo, work], [owner, { ...owner, project: "worktree:r:other" }]).impacts.length).toBeGreaterThan(0);
  work.tables.todos!.rows[0].text = "not original";
  expect(routeRepoRows([repo, work], [owner]).impacts).toMatchObject([{ reason: "conflicting UUID" }, { reason: "conflicting UUID" }]);
});

it("keeps repo only originals and checks ancestry even for done rows", () => {
  const repo = file("repo", [todo]);
  const work = file("worktree", []);
  expect(routeRepoRows([repo, work], [owner]).groups).toMatchObject([{ rows: [{ instance: "repo", text: "original" }] }]);
  repo.tables.todos!.rows[0].done = 1;
  expect(routeRepoRows([repo, work], []).impacts).toMatchObject([{ reason: "unproved owner" }]);
  expect(routeRepoRows([repo, work], [owner]).groups).toMatchObject([{ rows: [], sources: [{}] }]);
});

it("identifies a v6 original without UUID or FTS by physical file, key and digest", () => {
  const { uuid: _, ...old } = todo;
  expect(routeRepoRows([file("repo", [old], 6)], []).impacts).toMatchObject([
    { instance: "repo", id: "1", digest: expect.stringMatching(/^[a-f0-9]{64}$/), reason: "missing original UUID" },
  ]);
});

it.each([
  [0, [todo], "unversioned input"], [13, [todo, { ...todo, id: 2, uuid: "b".repeat(32) }], "duplicate sequence"],
  [14, [{ ...todo, done: 2 }], "invalid original"], [13, [todo], "unsupported older input"],
] as const)("holds original version %i: %j", (version, rows, reason) => {
  expect(routeRepoRows([file("worktree", [...rows], version)], [owner]).impacts[0]).toMatchObject({ reason });
});

function exchange(delivery: "gap" | "presync") {
  const scratchRoot = process.env.SPIDER_GLOBAL_ROOT!;
  const root = mkdtempSync(join(scratchRoot, "evidence-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL("./fixtures/ledger-v14-process.mjs", import.meta.url));
  const files: { mode: string; file: string }[] = JSON.parse(execFileSync(process.execPath,
    [fixture, process.env.LEDGER_V14_SOURCE!, root, "exchange", delivery], { encoding: "utf8" }));
  return (mode: string) => files.filter(f => f.mode === mode).map(f => {
    const result = inspectLegacyFile(f.file, mode === "global" ? "global" : "worktree", { scratchRoot });
    if (result.kind !== "present") throw new Error("Missing archive");
    return result.inventory;
  });
}

it.each(["gap", "presync"] as const)("explained is not delivered: %s", delivery => {
  const files = exchange(delivery);
  for (const mode of ["first", "last", "sealed", "empty"]) {
    const [home, peer] = files(mode);
    const result = compareInputs(home, peer, "parent", 1);
    expect([result.inputsExplained, result.slotsDelivered]).toEqual([true, delivery === "presync"]);
    expect(result.gaps).toEqual(delivery === "gap" ? [{ sender: hub, seq: 3, reason: "tail" }] : []);
    if (delivery === "gap" && mode === "first") expect(result.dispositions).toContainEqual(expect.objectContaining({ kind: "superseded" }));
    if (delivery === "presync" && mode === "empty") expect(result.dispositions.every(d => d.kind === "done")).toBe(true);
  }
});

it("rejects receipted skips, version substitutions and a worker only original until reconciled", () => {
  const files = exchange("presync");
  const [home, peer] = files("first");
  peer.tables.roam_changes!.rows[1].change_id = "skipped";
  expect(compareInputs(home, peer, "parent", 1).gaps).toContainEqual({ sender: hub, seq: 2, reason: "skip" });
  peer.tables.roam_changes!.rows.splice(1, 1);
  expect(compareInputs(home, peer, "parent", 1).slotsDelivered).toBe(false);
  const [original, copy] = files("last");
  copy.tables.roam_versions!.rows[0].change_id = "wrong";
  expect(compareInputs(original, copy, "parent", 1).inputsExplained).toBe(false);
  const [source, worker] = files("empty");
  const extra = { ...todo, uuid: "d".repeat(32), id: 10, session_id: "parent", seq: 3 };
  worker.tables.todos!.rows.push(extra);
  expect(compareInputs(source, worker, "parent", 1).inputsExplained).toBe(false);
  worker.tables.todos!.rows.pop();
  expect(compareInputs(source, worker, "parent", 1).inputsExplained).toBe(true);
});

// Only the F03/F04 port is supplied by the fixture. The histories, inventories,
// membership, receipts and delivery checks run against the original archives.
const nativeReplay = vi.hoisted(() => vi.fn<() => { files: CollectedFile[]; facts: ReplayedCut }>());
const replay = vi.hoisted(() => vi.fn<() => ReplayedCut>());
vi.mock("../roam/upgrade-native", () => ({ collectNativeEvidence: nativeReplay }));
vi.mock("../../../roam/src/ledger-upgrade-replay", () => ({
  replayUpgradeEvidence: () => ({ facts: replay(), context: [] }),
}));
const box = "22222222-2222-4222-8222-222222222222";
const third = "33333333-3333-4333-8333-333333333333";
const release = evidenceDigest("release");
function refresh(inventory: LegacyInventory) {
  const { digest: _, ...facts } = inventory;
  inventory.digest = evidenceDigest(facts);
}
function cohort(files: LegacyInventory[]) {
  const machines = [...new Set(files.map(f => f.machine!))];
  const manifest: Manifest = { version: 1, cohort: "original", writers: machines, stores: files.map(f => f.file.instance),
    holders: machines, resolutions: [], parts: machines.map(machine => ({ version: 1, machine, cohort: "original",
      sources: { globalRoot: "/catalog" }, files: files.filter(f => f.machine === machine).map(inventory =>
        ({ path: inventory.file.path, kind: "present", scope: inventory.scope, inventory })) })) };
  // These checked-cut tests exercise the legacy direct-confirmation digest;
  // the retained bundle still points at the same mutable source parts.
  manifest.evidence = { bundle: { parts: manifest.parts.map(content => ({ content })) }, plan: undefined } as unknown as Manifest["evidence"];
  const facts: ReplayedCut = { release, generation: evidenceDigest("generation"), hub, writers: machines, observed: machines,
    pins: files.map(f => ({ machine: f.machine!, key: f.storeKey!, instance: f.file.instance, stream: f.stream! })),
    owners: files.filter(f => f.scope === "worktree").map(f => ({ session: "parent", root: "parent", project: f.storeKey!,
      instance: f.file.instance, machine: f.machine! })), missing: [], backup: [], operations: [], limit: 65536,
    placements: files.filter(f => f.scope === "worktree").map(f => ({ machine: f.machine!, root: "parent", project: f.storeKey!,
      epoch: 1, home: hub, generation: evidenceDigest("generation") })) };
  replay.mockReturnValue(facts);
  return { manifest, facts, confirm: () => confirmedFiles(manifest, manifest.cohort, evidenceDigest(manifest), []) };
}

it("confirms the exact cut, global first, refusing omitted writers, stale placements, capture, incomplete seeds and moves", () => {
  const archived = exchange("presync");
  const [home, peer] = archived("first");
  const { manifest, facts, confirm } = cohort([home, peer, ...archived("global")]);
  expect(confirm().map(f => f.inventory.scope)).toEqual(["global", "global", "worktree", "worktree"]);
  const [local, remote] = confirm().slice(2);
  expect(local.roots).toMatchObject([{ kind: "home", rows: [{ text: "B" }] }]);
  const cut = local.roots[0];
  if (cut.kind !== "home") throw new Error("Expected roaming conversion");
  const { digest: selectedDigest, ...fields } = cut.rows[0];
  expect(selectedDigest).toBe(evidenceDigest(fields));
  expect(remote.roots).toMatchObject([{ kind: "waiting" }]);
  const digest = evidenceDigest(manifest);
  expect(() => confirmedFiles(manifest, "other", digest, [])).toThrow(/cohort/i);
  for (const value of ["", release]) expect(() => confirmedFiles(manifest, "original", value, [])).toThrow(/digest/i);
  replay.mockReturnValue({ ...facts, owners: [] });
  expect(confirm).toThrow(/unproved|membership/i);
  replay.mockReturnValue({ ...facts, observed: [hub, box, third] });
  expect(confirm).toThrow(/writer/i);
  replay.mockReturnValue({ ...facts, operations: [{ kind: "relocate-v0", result: null }] });
  expect(confirm).toThrow(/operation/i);
  replay.mockReturnValue({ ...facts, limit: 700 });
  expect(confirm).toThrow(/size/i);
  replay.mockReturnValue({ ...facts, limit: 1 });
  expect(confirm).toThrow(/size/i);
  replay.mockReturnValue({ ...facts, placements: facts.placements.map(p => ({ ...p, epoch: 2 })) });
  expect(confirm).toThrow(/placement/i);
  replay.mockReturnValue(facts);
  peer.tables.roam_sessions!.rows.push({ session_id: "lost", state: "retired", epoch: 1 });
  refresh(peer);
  expect(confirm).toThrow(/membership/i);
  peer.tables.roam_sessions!.rows.pop();
  peer.tables.roam_sessions!.rows[0].state = "active";
  refresh(peer);
  expect(confirm).toThrow(/membership/i);
  peer.tables.roam_sessions!.rows[0].state = "retired";
  peer.tables.roam_meta!.rows[0].capture_enabled = 0;
  refresh(peer);
  expect(confirm).toThrow(/capture/i);
  peer.tables.roam_meta!.rows[0].capture_enabled = 1;
  peer.tables.roam_seed_progress!.rows.push({ session_id: "parent", entity: "todos", complete: 0 });
  refresh(peer);
  expect(confirm).toThrow(/seed/i);
});

it("holds an explained but undelivered cut before conversion", () => {
  const files = exchange("gap");
  const { confirm } = cohort([...files("first"), ...files("global")]);
  expect(confirm).toThrow(/delivery/i);
});

function missingChild() {
  const work = file("worktree", [todo]);
  work.storeKey = null;
  work.nativeProject = key;
  work.tables.sessions!.rows = [{ id: "parent", parent_session_id: null }, { id: "child", parent_session_id: null }];
  refresh(work);
  const { manifest, facts } = cohort([work]);
  const native = { ...facts, hub: null, pins: [], placements: [], owners: [{ ...owner, session: "parent" }],
    missing: [owner], backup: [work.file.sha256 as ReplayedCut["release"]] };
  replay.mockReturnValue(native);
  const convert: Resolution = { store: key, root: "parent", session: "child", disposition: "convert", home: hub };
  const retire: Resolution = { store: key, root: "parent", session: "child", disposition: "backup-only" };
  return { manifest, work, convert, retire, native };
}

it("keeps both alias mappings with conversion digests distinct from original dispositions", () => {
  const work = file("worktree", [{ ...todo, id: 7 }]);
  const repo = file("repo", [todo]);
  work.nativeProject = key;
  for (const store of [work, repo]) { store.storeKey = null; refresh(store); }
  const { confirm, facts } = cohort([work, repo]);
  replay.mockReturnValue({ ...facts, hub: null, pins: [], placements: [], owners: [owner] });
  const files = confirm();
  const cut = files.find(f => f.inventory.scope === "worktree")!.roots[0];
  if (cut.kind !== "native") throw new Error("Expected native conversion");
  expect(cut.rows).toHaveLength(2);
  for (const file of files) {
    const instance = file.inventory.file.instance;
    const row = file.inventory.tables.todos!.rows[0];
    const fields = { instance, id: row.id, session: todo.session_id, uuid: todo.uuid, seq: 1, text: todo.text, created: 1, updated: null };
    expect(cut.rows).toContainEqual({ ...fields, digest: evidenceDigest(fields) });
    expect(file.dispositions).toMatchObject([{ instance, digest: evidenceDigest(row), kind: "convert" }]);
  }
});

it("binds an explicit missing child to its exact original, cohort and independent owner", () => {
  const { manifest, work, convert } = missingChild();
  const old = evidenceDigest(manifest);
  expect(() => confirmedFiles(manifest, manifest.cohort, old, [])).toThrow(/missing transcript/i);
  const revised = resolveManifest(manifest, convert);
  expect(manifest.resolutions).toEqual([]);
  expect(evidenceDigest(revised)).not.toBe(old);
  expect(() => confirmedFiles(revised, manifest.cohort, old, [])).toThrow(/digest/i);
  const confirm = () => confirmedFiles(revised, revised.cohort, evidenceDigest(revised), []);
  expect(confirm()[0].roots).toMatchObject([{ kind: "native", root: "parent", rows: [{ session: "child" }] }]);
  work.tables.todos!.rows[0].text = "changed after review";
  refresh(work);
  expect(confirm).toThrow(/source/i);
});

it("retires only to a verified backup without producing a zero owner", () => {
  const { manifest, retire, native } = missingChild();
  const revised = resolveManifest(manifest, retire);
  const [checked] = confirmedFiles(revised, revised.cohort, evidenceDigest(revised), []);
  expect(checked.dispositions).toMatchObject([{ kind: "retire", id: "1" }]);
  expect(checked.roots).toEqual([]);
  replay.mockReturnValue({ ...native, backup: [] });
  expect(() => resolveManifest(manifest, retire)).toThrow(/backup/i);
});

it("does not override known ancestry or accept an unproved home or a wildcard", () => {
  const { manifest, work, convert } = missingChild();
  expect(() => resolveManifest(manifest, { ...convert, disposition: "convert", home: box })).toThrow(/home/i);
  expect(() => resolveManifest(manifest, { ...convert, session: "*" })).toThrow(/session/i);
  work.tables.sessions!.rows[1].parent_session_id = "other";
  refresh(work);
  expect(() => resolveManifest(manifest, convert)).toThrow(/ancestry/i);
});

it("reuses native replay synchronously and refuses a changed original before backfill", () => {
  const { db, root } = createReplica("worktree", hub);
  db.exec("UPDATE roam_meta SET store_key=NULL");
  db.prepare("INSERT INTO sessions(id, started_at, origin_machine) VALUES ('parent',1,?)").run(hub);
  db.prepare("INSERT INTO todos(session_id,seq,text,done,created_at,uuid) VALUES ('parent',1,'native',0,1,?)").run(todo.uuid);
  const path = db.raw.name;
  db.close();
  const snapshot = inspectLegacyFile(path, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, nativeProject: key });
  if (snapshot.kind !== "present") throw new Error("Missing native fixture");
  const { inventory } = snapshot;
  const { facts } = cohort([inventory]);
  nativeReplay.mockReturnValue({ files: [{ inventory, machine: hub, globalRoot: root }], facts: {
    ...facts, hub: null, pins: [], placements: [], owners: [{ ...owner, instance: inventory.file.instance, session: "parent" }],
  } });
  const current = openDb(path, { fileMustExist: true });
  onTestFinished(() => current.close());
  const inspect = () => inspectNativeStart(current, "worktree", root);
  expect(inspect().roots).toMatchObject([{ kind: "native", rows: [{ text: "native" }] }]);
  current.exec("UPDATE todos SET done=1");
  expect(inspect).toThrow(/changed/i);
  expect(current.pragma("user_version")).toBe(14);
});

it("orders the root before workers and rejects an original outside the proved project", () => {
  const work = file("worktree", [todo, { ...todo, session_id: "parent", uuid: "b".repeat(32), id: 2 }]);
  const owners = [owner, { ...owner, session: "parent" }];
  expect(routeRepoRows([work], owners).groups[0].rows.map(r => r.session)).toEqual(["parent", "child"]);
  const repo = file("repo", [todo]);
  repo.storeKey = "repo:unrelated";
  expect(routeRepoRows([repo, work], owners).impacts).toContainEqual(expect.objectContaining({ reason: "unproved owner" }));
});

it("requires the original put and exact version for a deletion and never calls an orphaned version zero", () => {
  const { db } = createReplica("worktree", hub);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(hub);
  db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active'); UPDATE roam_meta SET capture_enabled=1");
  db.prepare("INSERT INTO todos(session_id,seq,text,done,created_at,uuid) VALUES ('parent',1,'deleted',0,1,?)").run(todo.uuid);
  db.exec("DELETE FROM todos");
  const path = db.raw.name;
  db.close();
  const snapshot = inspectLegacyFile(path, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! });
  if (snapshot.kind !== "present") throw new Error("Missing deletion fixture");
  const { inventory } = snapshot;
  const explain = () => explainInputs(inventory, inventory, "parent", new Map([[1, hub]]));
  expect(explain()).toContainEqual(expect.objectContaining({ kind: "deleted" }));
  inventory.tables.roam_changes!.rows.length = 0;
  inventory.head = 0;
  expect(explain).toThrow(/version/i);
});

it("does not accept substitute inventory facts, a missing source or a detached backup decision", () => {
  const { manifest, work, retire } = missingChild();
  const revised = resolveManifest(manifest, retire);
  work.tables.todos!.rows[0].text = "substitute";
  expect(() => confirmedFiles(revised, revised.cohort, evidenceDigest(revised), [])).toThrow(/source|digest/i);
  const absent = { ...revised, parts: [] };
  expect(() => confirmedFiles(absent, absent.cohort, evidenceDigest(absent), [])).toThrow();
});

it("routes a NULL child in another file only with its exact origin binding", () => {
  const child = file("worktree", [todo]);
  child.file.instance = "worker";
  child.storeKey = "worktree:r:worker";
  child.tables.sessions!.rows = [{ id: "child", parent_session_id: null, origin_machine: hub }];
  const dispatch = file("worktree", []);
  dispatch.tables.sessions!.rows = [{ id: "parent", parent_session_id: null, origin_machine: hub }];
  const binding = { ...owner, sourceInstance: child.file.instance };
  expect(routeRepoRows([child, dispatch], [binding]).groups).toMatchObject([
    { instance: "worktree", root: "parent", rows: [{ session: "child", instance: "worker" }] },
  ]);
  expect(routeRepoRows([child, dispatch], [owner]).impacts.length).toBeGreaterThan(0);
  child.tables.sessions!.rows[0].parent_session_id = "contradiction";
  expect(routeRepoRows([child, dispatch], [binding]).impacts.length).toBeGreaterThan(0);
});

it("requires a worker contribution at the actual home and checks retained operation rows", () => {
  const archive = exchange("presync");
  const [home, worker] = archive("first");
  const { facts, confirm, manifest } = cohort([home, worker, ...archive("global")]);
  const extra = { ...todo, id: 4, uuid: "e".repeat(32) };
  const owners = [...facts.owners];
  for (const inventory of [worker, home]) {
    inventory.tables.sessions!.rows.push({ id: "child", parent_session_id: null, origin_machine: box });
    inventory.tables.todos!.rows.push({ ...extra });
    refresh(inventory);
    owners.push({ ...owner, machine: inventory.machine!, instance: inventory.file.instance, project: inventory.storeKey! });
    replay.mockReturnValue({ ...facts, owners });
    if (inventory === worker) expect(confirm).toThrow(/worker/i);
  }
  expect(confirm()[2].roots).toMatchObject([{ kind: "home", rows: [{ session: "parent" }, { session: "child" }] }]);
  Object.assign(manifest.parts[0], { journal: { tables: { roam_operations: { rows: [
    { kind: "relocate-v0", operation_id: "pending", result_json: null },
  ] } } } });
  expect(confirm).toThrow(/operation/i);
  Object.assign(manifest.parts[0], { journal: { tables: { freeze_journal: { rows: [{ state: "undo" }] } } } });
  expect(confirm).toThrow(/freeze/i);
});
