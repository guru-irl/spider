import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { roamingInput, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { collectOffline, inspectBundleFile } from "../ledger-upgrade-inventory";
import { checkedPlan, type RetiredCopy } from "../ledger-upgrade-replay";
import type { InventoryBundle } from "../ledger-upgrade-contracts";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import type { CheckedFile, HomeCut } from "@spider/db-core/roam/upgrade-contracts";
import type { Manifest } from "../ledger-upgrade-contracts";
import { orderLedger } from "../deploy-ledger-order";

const seam = vi.hoisted(() => ({ files: null as CheckedFile[] | null, context: [] as RetiredCopy[] }));
vi.mock("../ledger-upgrade-check", async importOriginal => {
  const real = await importOriginal<typeof import("../ledger-upgrade-check")>();
  return { ...real, confirmUpgrade: (...args: Parameters<typeof real.confirmUpgrade>) =>
    seam.files === null ? real.confirmUpgrade(...args) : { files: seam.files, context: seam.context } };
});
afterEach(() => { seam.files = null; seam.context = []; });

const HUB = "11111111-1111-4111-8111-111111111111";
const BOX = "22222222-2222-4222-8222-222222222222";
const KEY = "worktree:fixture:main";
const manifest = { cohort: "cut", evidence: { plan: { hub: HUB } } } as unknown as Manifest;
const repoInstance = "b".repeat(64), homeInstance = "a".repeat(64);
const row = { id: 7, session_id: "child", uuid: "c".repeat(32), seq: 1, text: "original", done: 0, created_at: 10, updated_at: null };
const selected = { instance: repoInstance, id: 7, session: "child", uuid: row.uuid, seq: 1, text: "original", created: 10, updated: null };
const home: HomeCut = { kind: "home", project: KEY, root: "root", input: evidenceDigest("input"), epoch: 1,
  history: { count: 1, sha256: evidenceDigest("history") },
  home: { machine: HUB, key: KEY, instance: homeInstance, stream: "33333333-3333-4333-8333-333333333333", through: 0, digest: evidenceDigest("cut") },
  rows: [{ ...selected, digest: evidenceDigest(selected) }] };

function file(scope: "global" | "worktree" | "repo", path: string, instance: string, roots: HomeCut[] = [], machine = HUB): CheckedFile {
  const key = scope === "worktree" ? KEY : scope === "repo" ? "repo:fixture" : "global";
  return { machine, globalRoot: "/fixture", roots, childRoots: [{ session: "child", root: "root" }],
    dispositions: scope === "repo" ? [{ instance, id: "7", digest: evidenceDigest(row), kind: "convert", reason: "proved" }] : [],
    inventory: { scope, machine, storeKey: key, stream: scope === "worktree" && home.kind === "home" ? home.home.stream : "44444444-4444-4444-8444-444444444444",
      file: { path, instance }, tables: { todos: { rows: scope === "repo" ? [row] : [] } } } } as unknown as CheckedFile;
}

it("same-host repo waits for home export", () => {
  seam.files = [file("repo", "/repo.db", repoInstance), file("worktree", "/work.db", homeInstance, [home])];
  const order = orderLedger(manifest, "confirmation");
  expect(order.map(unit => unit.pass)).toEqual(["base", "repo"]);
  expect(order[1].requires).toContain(order[0].id);
  expect(order[0].exports).toHaveLength(1);
  expect(order[1].proofs).toEqual(order[0].exports);
});

it("missing repo todo evidence cannot be treated as an empty repo", () => {
  const repo = file("repo", "/repo.db", repoInstance);
  delete repo.inventory.tables.todos;
  seam.files = [file("worktree", "/work.db", homeInstance), repo];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/repo.*inventory/i);
});

function waiting(cut: Extract<HomeCut, { kind: "home" }>): HomeCut {
  const { kind: _kind, rows: _rows, ...binding } = cut;
  return { ...binding, kind: "waiting" };
}

it("Mac home precedes box waiting copy and repo even when boxes win ties", () => {
  if (home.kind !== "home") throw new Error("fixture");
  const peer = file("worktree", "/peer.db", "d".repeat(64), [waiting(home)], BOX);
  const repo = file("repo", "/repo.db", repoInstance, [], BOX);
  const owner = file("worktree", "/home.db", homeInstance, [home]);
  const independent = file("global", "/box-global.db", "e".repeat(64), [], BOX);
  seam.files = [peer, repo, owner, independent];
  const order = orderLedger(manifest, "confirmation");
  const unit = (path: string) => order.find(item => item.files.includes(path))!;
  expect(order[0].files).toEqual(["/box-global.db"]);
  expect(order.indexOf(unit("/home.db"))).toBeLessThan(order.indexOf(unit("/peer.db")));
  expect(order.indexOf(unit("/home.db"))).toBeLessThan(order.indexOf(unit("/repo.db")));
  expect(unit("/peer.db").requires).toContain(unit("/home.db").id);
  expect(unit("/repo.db").requires).toContain(unit("/home.db").id);
  expect(orderLedger(manifest, "confirmation")).toEqual(order);
  seam.files = [independent, owner, repo, peer];
  expect(orderLedger(manifest, "confirmation")).toEqual(order);
});

it("two homes and a cycle", () => {
  if (home.kind !== "home") throw new Error("fixture");
  const first = { ...home, rows: [] };
  const second: Extract<HomeCut, { kind: "home" }> = { ...home, root: "other", rows: [],
    home: { ...home.home, machine: BOX, instance: "d".repeat(64) } };
  const firstFile = file("worktree", "/first.db", homeInstance, [first, waiting(second)]);
  const secondFile = file("worktree", "/second.db", "d".repeat(64), [second, waiting(first)], BOX);
  seam.files = [firstFile, secondFile];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/cyclic/i);
  firstFile.roots = [first];
  const order = orderLedger(manifest, "confirmation");
  expect(order.map(unit => unit.files[0])).toEqual(["/first.db", "/second.db"]);
  expect(order[1].requires).toContain(order[0].id);
  expect(order.flatMap(unit => unit.exports)).toHaveLength(2);
});

it("a repo-only peer needs the remote home without a checkout", () => {
  const owner = file("worktree", "/home.db", homeInstance, [home]);
  const repo = file("repo", "/peer-repo.db", repoInstance, [], BOX);
  seam.files = [repo, owner];
  const order = orderLedger(manifest, "confirmation");
  expect(order.map(unit => unit.files[0])).toEqual(["/home.db", "/peer-repo.db"]);
  expect(order[1].requires).toEqual([order[0].id]);
});

it("one repo with two homes waits for both distinct exports", () => {
  if (home.kind !== "home") throw new Error("fixture");
  const row2 = { ...row, id: 8, session_id: "other", uuid: "d".repeat(32), text: "second" };
  const fields = { instance: repoInstance, id: 8, session: "other", uuid: row2.uuid, seq: 1,
    text: "second", created: 10, updated: null };
  const other: Extract<HomeCut, { kind: "home" }> = { ...home, root: "other", rows: [{ ...fields, digest: evidenceDigest(fields) }],
    home: { ...home.home, machine: BOX, instance: "e".repeat(64) } };
  const repo = file("repo", "/repo.db", repoInstance);
  repo.inventory.tables.todos!.rows.push(row2);
  repo.dispositions = [...repo.dispositions, { instance: repoInstance, id: "8", digest: evidenceDigest(row2), kind: "convert", reason: "proved" }];
  seam.files = [repo, file("worktree", "/home.db", homeInstance, [home]), file("worktree", "/other.db", "e".repeat(64), [other], BOX)];
  const order = orderLedger(manifest, "confirmation"), consumer = order.find(unit => unit.pass === "repo")!;
  const producers = order.filter(unit => unit.exports.length);
  expect(producers).toHaveLength(2);
  expect([...consumer.requires].sort()).toEqual(producers.map(unit => unit.id).sort());
  expect(producers.every(unit => order.indexOf(unit) < order.indexOf(consumer))).toBe(true);
});

it("home exports bind the complete source row, not just its selected fields", () => {
  const repo = file("repo", "/repo.db", repoInstance);
  seam.files = [file("worktree", "/work.db", homeInstance, [home]), repo];
  const first = orderLedger(manifest, "confirmation")[0].exports[0];
  const changed = { ...row, extra: "different original value" };
  repo.inventory.tables.todos!.rows[0] = changed;
  repo.dispositions = [{ instance: repoInstance, id: "7", digest: evidenceDigest(changed), kind: "convert", reason: "proved" }];
  expect(orderLedger(manifest, "confirmation")[0].exports[0]).not.toBe(first);
});

it("retired sources remain context and are never targets", () => {
  const active = file("worktree", "/active.db", homeInstance);
  seam.context = [{ machine: HUB, source: { path: "/retired.db" }, target: { path: "/active.db" } } as unknown as RetiredCopy];
  seam.files = [active];
  expect(orderLedger(manifest, "confirmation").flatMap(unit => unit.files)).toEqual(["/active.db"]);
  seam.files = [active, file("worktree", "/retired.db", "e".repeat(64))];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/retired target/i);
});

it("keeps every target in a cohort with 504 registered stubs", () => {
  seam.files = Array.from({ length: 504 }, (_, index) =>
    file("worktree", `/stub-${index}.db`, evidenceDigest(index)));
  const order = orderLedger(manifest, "confirmation");
  expect(order).toHaveLength(504);
  expect(new Set(order.flatMap(unit => unit.files)).size).toBe(504);
  expect(new Set(order.map(unit => unit.id)).size).toBe(504);
  seam.files.reverse();
  expect(orderLedger(manifest, "confirmation")).toEqual(order);
});

it("a waiting root cannot invent an export", () => {
  if (home.kind !== "home") throw new Error("fixture");
  seam.files = [file("worktree", "/peer.db", "d".repeat(64), [waiting(home)], BOX)];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/no exportable home/i);
});

it("a waiting root with a different epoch cannot use the export", () => {
  if (home.kind !== "home") throw new Error("fixture");
  const stale = { ...home, epoch: 2 };
  seam.files = [file("worktree", "/home.db", homeInstance, [home]), file("repo", "/repo.db", repoInstance),
    file("worktree", "/peer.db", "d".repeat(64), [waiting(stale)], BOX)];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/no exportable home/i);
});

it("an extra open repo original without a home mapping blocks ordering", () => {
  const extra = { ...row, id: 8, uuid: "d".repeat(32) };
  const repo = file("repo", "/repo.db", repoInstance);
  repo.inventory.tables.todos!.rows.push(extra);
  repo.dispositions = [...repo.dispositions, { instance: repoInstance, id: "8", digest: evidenceDigest(extra), kind: "convert", reason: "proved" }];
  seam.files = [file("worktree", "/home.db", homeInstance, [home]), repo];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/exact home export/i);
});

it("cannot export a home with a missing original source", () => {
  seam.files = [file("worktree", "/work.db", homeInstance, [home])];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/original source/i);
});

it("requires the original id, child binding, disposition and selected value", () => {
  const owner = file("worktree", "/work.db", homeInstance, [home]);
  const repo = file("repo", "/repo.db", repoInstance);
  seam.files = [owner, repo];
  expect(() => orderLedger(manifest, "confirmation")).not.toThrow();
  owner.childRoots = [];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/child root/i);
  owner.childRoots = [{ session: "child", root: "root" }];
  repo.dispositions = [];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/original source/i);
  repo.dispositions = [{ instance: repoInstance, id: "7", digest: evidenceDigest(row), kind: "convert", reason: "proved" }];
  if (home.kind !== "home") throw new Error("fixture");
  owner.roots = [{ ...home, rows: [{ ...home.rows[0], id: 8 }] }];
  expect(() => orderLedger(manifest, "confirmation")).toThrow(/original source/i);
});

function confirmedFixture(input: ReturnType<typeof roamingInput>) {
  for (const source of input.sources) {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    for (const repoSource of source.repos) {
      const repo = openDb(repoSource.path, { fileMustExist: true });
      try {
        repo.exec(`UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1;
          CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
            uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER);
          INSERT INTO todos VALUES (7,'parent',7,'${"c".repeat(32)}','Repo original',0,10,NULL)`);
      } finally { repo.close(); }
    }
  }
  const parts = input.sources.map(source => {
    const content = collectOffline(source, { cohort: "joined", scratchRoot: input.control, format: 2 });
    const sha256 = createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex");
    return { content, sha256 };
  });
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = [WORK_KEY, "global", "repo:fixture-repo"].map(key => ({ key,
    parts: parts.filter(part => part.content.files.some(file => file.inventory?.storeKey === key)).map(part => part.sha256) }));
  const bundle: InventoryBundle = { version: 1, cohort: "joined", parts, writers: refs, stores: refs, holders, resolutions: [] };
  const path = join(input.control, "bundle.json");
  writeFileSync(path, canonicalScopedJson(bundle), { mode: 0o600, flag: "wx" });
  const inspection = inspectBundleFile(path);
  expect(inspection.impacts.every(impact => impact.status === "candidate" || impact.status === "context")).toBe(true);
  const plan = checkedPlan(bundle, evidenceDigest("release"), 65536, []);
  const confirmed: Manifest = { version: 1, cohort: bundle.cohort, parts: parts.map(part => part.content),
    writers: refs, stores: refs, holders, resolutions: [], evidence: { bundle, plan, verdicts: inspection.verdicts } };
  return { confirmed, parts, digest: evidenceDigest(plan) };
}

it("orders a real confirmed format-2 cut with repo originals on both sites", () => {
  const input = roamingInput("first"), { confirmed, parts, digest } = confirmedFixture(input);
  expect(() => orderLedger(confirmed, "0".repeat(64))).toThrow(/confirmation/i);
  const order = orderLedger(confirmed, digest);
  const owner = order.find(unit => unit.files.includes(input.workFiles[0]))!;
  expect(owner.exports).toHaveLength(1);
  for (const source of input.sources) {
    const repo = order.find(unit => unit.files.includes(source.repos[0].path))!;
    expect(repo.requires).toContain(owner.id);
    expect(order.indexOf(owner)).toBeLessThan(order.indexOf(repo));
  }
  expect(order.flatMap(unit => unit.files).sort()).toEqual(parts.flatMap(part => part.content.files.map(file => file.path)).sort());
});

it("orders a confirmed repo-only peer with no checkout", () => {
  const input = roamingInput("globalOnlySynced"), peer = input.sources[2];
  expect(peer.projects).toEqual([]);
  const replica = createReplica("repo", peer.machine);
  replica.db.prepare("UPDATE roam_meta SET capture_enabled=1").run();
  replica.db.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
    uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER);
    INSERT INTO todos VALUES (7,'parent',7,'${"c".repeat(32)}','Repo original',0,10,NULL)`);
  const streamId = String(replica.db.prepare("SELECT stream_id FROM roam_meta").pluck().get());
  replica.db.close();
  const dir = join(peer.globalRoot, "roam", "stores"), key = "repo:fixture-repo";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${createHash("sha256").update(key).digest("hex")}.db`);
  renameSync(join(replica.root, "store.db"), path);
  peer.additional.push({ scope: "repo", path });
  const { dev, ino } = statSync(path, { bigint: true });
  const global = openDb(join(peer.globalRoot, "spider.db"), { fileMustExist: true });
  try { linkVerifiedStore(global, { key, machineId: peer.machine, file: path, storage: "private", dev: String(dev), ino: String(ino), streamId }); }
  finally { global.close(); }
  openDb(path, { fileMustExist: true }).close();
  const { confirmed, digest } = confirmedFixture(input);
  const order = orderLedger(confirmed, digest);
  const homeUnit = order.find(unit => unit.files.includes(input.workFiles[0]))!;
  const peerUnit = order.find(unit => unit.files.includes(path))!;
  expect(peerUnit.requires).toContain(homeUnit.id);
  expect(order.indexOf(homeUnit)).toBeLessThan(order.indexOf(peerUnit));
});
