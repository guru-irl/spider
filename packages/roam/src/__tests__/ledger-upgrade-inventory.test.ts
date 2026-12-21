import { createHash } from "node:crypto";
import fs, { appendFileSync, chmodSync, copyFileSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import net from "node:net";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { ensureStoreLinkSchema } from "@spider/db-core/roam/schema";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { BOX, HUB, WORK_KEY, nativeInput, roamingInput, type FixtureInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { main } from "../cli";
import * as runtime from "../runtime";
import { collectOffline, collectToFile, coldDatabaseDigest, databaseBytes } from "../ledger-upgrade-inventory";

const MACHINE = "11111111-1111-4111-8111-111111111111";

type SourceList = {
  version: 1;
  machine: string;
  globalRoot: string;
  projects: { path: string; project: string }[];
  repos: { path: string; project: string }[];
  transcriptRoots: string[];
  additional: { path: string; scope: "global" | "worktree" | "repo"; project?: string }[];
};

type Entry = { path: string; scope: string; kind: string; origins: string[]; inventory?: { storeKey: string | null; tables: Record<string, { rows: Record<string, unknown>[] } | null> }; errors: { code: string }[];
  changeRefs?: { seq: number; changeId: string; row: number; sha256: string }[] };
type Part = { version: number; cohort: string; machine: string; files: Entry[]; errors: { code: string; path?: string }[];
  catalog: { sha256: string; tables: Record<string, { rows: Record<string, unknown>[] } | null> } | null;
  journal: { tables: Record<string, { rows: Record<string, unknown>[] } | null> } | null;
  headers: { path: string; id: string; sha256: string }[]; childBindings: { child: string; parent: string; run: string }[];
  transcriptDefects?: { path: string; detail: string }[];
  configuration?: { path: string; kind: string; sha256?: string; facts?: unknown }[] };

function files(directory: string): Record<string, string> {
  return Object.fromEntries(readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name)).toString("base64")]));
}

function fixture() {
  const global = createReplica("global", MACHINE);
  const named = createReplica("worktree", MACHINE);
  const discovered = createReplica("worktree", MACHINE);
  named.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  named.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('named',1,?)").run(MACHINE);
  discovered.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  discovered.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('discovered',1,?)").run(MACHINE);
  const namedPath = named.db.raw.name, discoveredPath = discovered.db.raw.name;
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(discovered.root, discovered.root, discoveredPath, 1, 1);
  global.db.close(); named.db.close(); discovered.db.close();
  renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const outside = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "f02-control-"));
  onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
  const source: SourceList = { version: 1, machine: MACHINE, globalRoot: global.root,
    projects: [{ path: namedPath, project: named.root }], repos: [], transcriptRoots: [], additional: [] };
  const sources = join(outside, "sources.json");
  const save = () => writeFileSync(sources, JSON.stringify(source), { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  const run = (output: string, input = sources) => main(["control", "migrate", "collect", "--cohort", "fixture", "--sources", input, "--out", output],
    { out: text => out.push(text), err: text => err.push(text) });
  return { global, named, discovered, namedPath, discoveredPath, outside, source, sources, save, run, out, err };
}

it.each([0o664, 0o666, 0o4644])("checks mode %i on both catalog reads and cold store rechecks", mode => {
  const f = fixture(), path = join(f.global.root, "spider.db");
  chmodSync(f.global.root, 0o755); chmodSync(path, 0o644);
  expect(coldDatabaseDigest(path)).toBe(createHash("sha256").update(databaseBytes(path)).digest("hex"));
  expect(statSync(path).mode & 0o7777).toBe(0o644);
  chmodSync(path, mode);
  expect(() => databaseBytes(path)).toThrow("Unsafe file");
  expect(() => coldDatabaseDigest(path)).toThrow("Unsafe file");
});

it('refuses a source list under a writable parent before collecting',()=>{
  const f=fixture();f.save();chmodSync(f.outside,0o775);
  expect(()=>collectToFile('fixture',f.sources,join(f.outside,'output.json'))).toThrow('Unsafe directory');
});

it('does not attest absence under a writable parent',()=>{
  const f=fixture(),dir=join(f.named.root,'open'),path=join(dir,'missing.db');
  mkdirSync(dir);chmodSync(dir,0o775);f.source.additional.push({path,scope:'worktree',project:f.named.root});
  const part=collectOffline(f.source,{cohort:'fixture',scratchRoot:f.outside});
  expect(part.files.find(row=>row.path===path)?.kind).toBe('refused');
});

it("holds writable store directories even with an intact store", () => {
  const f = fixture(); chmodSync(f.named.root, 0o775);
  expect(() => coldDatabaseDigest(f.namedPath)).toThrow("Unsafe directory");
  expect(() => databaseBytes(f.namedPath)).toThrow("Unsafe directory");
});

it("records unsafe transcript evidence instead of using a writable session or directory", () => {
  const f = fixture(), root = join(f.named.root, "transcripts"), file = join(root, "session.jsonl");
  mkdirSync(root); chmodSync(root, 0o755);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "root", cwd: f.named.root, timestamp: "2026-01-01T00:00:00.000Z" }) + "\n");
  chmodSync(file, 0o644); f.source.transcriptRoots.push(root);
  const read = () => collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside });
  expect(read().headers.map(row => row.path)).toContain(file);
  chmodSync(file, 0o664);
  const changed = read();
  expect(changed.headers.map(row => row.path)).not.toContain(file);
  expect(changed.errors).toContainEqual(expect.objectContaining({ code: "transcript-unreadable", path: file }));
  chmodSync(file, 0o644); chmodSync(root, 0o2755);
  expect(read().errors).toContainEqual(expect.objectContaining({ code: "transcript-root-unreadable", path: root }));
});

it("collects declared and catalog discovered legacy files with stable private evidence", async () => {
  const f = fixture(); f.save();
  const before = [files(f.global.root), files(f.named.root), files(f.discovered.root)];
  const first = join(f.outside, "first.json"), second = join(f.outside, "second.json");
  expect(await f.run(first), f.err.join("")).toBe(0);
  const bytes = readFileSync(first);
  expect(f.out.join("")).toContain(createHash("sha256").update(bytes).digest("hex"));
  const part = JSON.parse(bytes.toString()) as Part;
  expect(part).toMatchObject({ version: 1, cohort: "fixture", machine: MACHINE });
  expect(part.files, JSON.stringify(part.errors)).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: join(f.global.root, "spider.db"), scope: "global", kind: "present" }),
    expect.objectContaining({ path: f.namedPath, scope: "worktree", kind: "present", origins: expect.arrayContaining(["declared"]) }),
    expect.objectContaining({ path: f.discoveredPath, scope: "worktree", kind: "present", origins: expect.arrayContaining(["catalog"]) }),
  ]));
  const named = part.files.find(file => file.path === f.namedPath)!;
  const discovered = part.files.find(file => file.path === f.discoveredPath)!;
  expect(named.inventory?.storeKey).toBeNull();
  expect(named.inventory?.tables.sessions?.rows).toEqual([expect.objectContaining({ id: "named" })]);
  expect(discovered.inventory?.tables.sessions?.rows).toEqual([expect.objectContaining({ id: "discovered" })]);
  expect(discovered.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "not-declared" })]));
  expect(statSync(first).mode & 0o777).toBe(0o600);
  expect(await f.run(second)).toBe(0);
  expect(readFileSync(second)).toEqual(bytes);
  expect([files(f.global.root), files(f.named.root), files(f.discovered.root)]).toEqual(before);
});

it("records a digest of the local roaming directory and route file", () => {
  const f = fixture(), roam = join(f.global.root, "roam");
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: MACHINE }), { mode: 0o600 });
  const options = { cohort: "fixture", scratchRoot: f.outside };
  const pristine = collectOffline(f.source, options);
  expect(pristine).toMatchObject({ machineDirectory: { path: roam, kind: "present", entries: ["machine.json"], sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  const route = join(roam, "intercom-v0.json");
  const bytes = JSON.stringify({ version: 1, sendTo: [], acceptFrom: [] });
  writeFileSync(route, bytes, { mode: 0o600 });
  const changed = collectOffline(f.source, options);
  expect(changed).toMatchObject({ machineDirectory: { path: roam, kind: "present", entries: ["intercom-v0.json", "machine.json"] } });
  expect(changed.configuration).toEqual(expect.arrayContaining([expect.objectContaining({ path: route, kind: "present", sha256: createHash("sha256").update(bytes).digest("hex"),
    facts: expect.objectContaining({ sendTo: [], acceptFrom: [] }) })]));
  expect(changed).not.toEqual(pristine);
});

it("refuses an inventory when the machine directory changes during collection", () => {
  const f = fixture(), roam = join(f.global.root, "roam");
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: MACHINE }), { mode: 0o600 });
  const original = fs.readdirSync;
  let changed = false;
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((path: Parameters<typeof fs.readdirSync>[0], ...args: unknown[]) => {
    const result = (original as (...values: unknown[]) => unknown)(path, ...args);
    if (!changed && path === roam) { changed = true; writeFileSync(join(roam, "new-artifact"), "new"); }
    return result;
  }) as typeof fs.readdirSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  expect(() => collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside })).toThrow(/machine directory changed/i);
  expect(changed).toBe(true);
});

it("retains only machine identifiers from intercom routes", () => {
  const f = fixture(), roam = join(f.global.root, "roam"), config = join(roam, "config.json");
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: MACHINE }), { mode: 0o600 });
  const peer = { alias: "alias-private-marker", machineId: "22222222-2222-4222-8222-222222222222", node: "/bin/node", pi: "/demo/pi", cli: "/demo/cli.mjs",
    core: "/bin/hc", globalRoot: "/demo/root", agentDir: "/demo/agent" };
  writeFileSync(config, JSON.stringify({ role: "hub", enabled: false, machineId: MACHINE, hubMachineId: MACHINE,
    peers: [], coreUnit: "fixture", intercom: { enabled: false, routes: [{ kind: "direct", peer, edgeEpoch: "edge" }] } }), { mode: 0o600 });
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside });
  const observed = part.configuration.find(item => item.path === config);
  expect(observed).toMatchObject({ kind: "present", facts: { role: "hub", intercom: {
    routes: [{ kind: "direct", peer: { machineId: peer.machineId } }] } } });
  expect(JSON.stringify(observed?.facts)).not.toContain("/demo/");
  expect(JSON.stringify(observed?.facts)).not.toContain(peer.alias);
});

it("records a linked route as refused without reading its target", () => {
  const f = fixture(), roam = join(f.global.root, "roam");
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: MACHINE }), { mode: 0o600 });
  const target = join(f.outside, "route.json"), route = join(roam, "intercom-v0.json");
  writeFileSync(target, JSON.stringify({ version: 1, sendTo: [], acceptFrom: [] }), { mode: 0o600 });
  symlinkSync(target, route);
  const part = collectOffline(f.source, { cohort: "fixture", scratchRoot: f.outside });
  expect(part.configuration).toEqual(expect.arrayContaining([expect.objectContaining({ path: route, kind: "refused" })]));
  expect(readFileSync(target, "utf8")).toBe(JSON.stringify({ version: 1, sendTo: [], acceptFrom: [] }));
});

it("produces identical evidence when declared source lists are reordered", async () => {
  const f = fixture();
  f.source.projects.push({ path: f.discoveredPath, project: f.discovered.root });
  f.source.additional.push({ path: join(f.named.root, "a.db"), scope: "repo" }, { path: join(f.named.root, "b.db"), scope: "repo" });
  f.save(); const first = join(f.outside, "first.json"), second = join(f.outside, "second.json");
  expect(await f.run(first), f.err.join("")).toBe(0);
  f.source.projects.reverse(); f.source.additional.reverse(); f.save();
  expect(await f.run(second), f.err.join("")).toBe(0);
  expect(readFileSync(second)).toEqual(readFileSync(first));
});

it("records named missing files and refuses retained SQLite sidecars without hiding either", async () => {
  const f = fixture();
  const missing = join(f.named.root, "missing.db");
  f.source.additional.push({ path: missing, scope: "worktree", project: f.named.root });
  writeFileSync(`${f.namedPath}-wal`, "retained wal");
  f.save();
  const before = [files(f.global.root), files(f.named.root), files(f.discovered.root)];
  const output = join(f.outside, "part.json");
  expect(await f.run(output)).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: missing, kind: "missing", errors: expect.arrayContaining([expect.objectContaining({ code: "missing" })]) }),
    expect.objectContaining({ path: f.namedPath, kind: "refused", errors: expect.arrayContaining([expect.objectContaining({ code: "sqlite-sidecar" })]) }),
  ]));
  expect([files(f.global.root), files(f.named.root), files(f.discovered.root)]).toEqual(before);
});

it("records an unsafe linked roaming directory without reading through it", async () => {
  const f = fixture(), link = join(f.global.root, "roam"); symlinkSync(f.named.root, link);
  f.save(); const original = fs.readdirSync; let followed = false;
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((path: Parameters<typeof fs.readdirSync>[0], ...args: unknown[]) => {
    if (path === link) followed = true;
    return (original as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "private-stores-unreadable" })]));
  expect(followed).toBe(false);
});

it("reports a retained sidecar on an uninspectable discovered private store", async () => {
  const f = fixture(), directory = join(f.global.root, "roam", "stores"); mkdirSync(directory, { recursive: true });
  const file = join(directory, `${"a".repeat(64)}.db`);
  copyFileSync(f.discoveredPath, file); writeFileSync(`${file}-wal`, "retained wal");
  f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: file, kind: "refused",
    origins: expect.arrayContaining(["private"]), errors: expect.arrayContaining([expect.objectContaining({ code: "sqlite-sidecar" })]) })]));
});

it("reports a private store whose file name disagrees with its key", async () => {
  const f = fixture(), directory = join(f.global.root, "roam", "stores"); mkdirSync(directory, { recursive: true });
  const file = join(directory, `${"b".repeat(64)}.db`); copyFileSync(f.discoveredPath, file);
  const db = openDb(file, { fileMustExist: true });
  db.prepare("UPDATE roam_meta SET store_key='repo:claimed'").run(); db.close();
  f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: file, kind: "present", scope: "repo",
    errors: expect.arrayContaining([expect.objectContaining({ code: "private-name-mismatch" })]) })]));
});

it("flags separate paths to the same physical file without opening either", async () => {
  const f = fixture(), alias = join(f.named.root, "hard.db");
  linkSync(f.namedPath, alias);
  f.source.additional.push({ path: alias, scope: "worktree", project: f.named.root }); f.save();
  const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  for (const path of [f.namedPath, alias]) expect(part.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path, kind: "refused", errors: expect.arrayContaining([expect.objectContaining({ code: "duplicate-instance" })]) }),
  ]));
});

it("flags distinct files that claim the same store key", async () => {
  const f = fixture();
  for (const path of [f.namedPath, f.discoveredPath]) {
    const db = openDb(path, { fileMustExist: true });
    db.prepare("UPDATE roam_meta SET store_key='worktree:fixture-repo:fixture-workspace'").run(); db.close();
  }
  f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  for (const path of [f.namedPath, f.discoveredPath]) expect(part.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path, kind: "present", errors: expect.arrayContaining([expect.objectContaining({ code: "alias-different-identity" })]) }),
  ]));
});

it("holds an oversized source without reading or changing it", async () => {
  const f = fixture(), file = join(f.named.root, "large.db");
  writeFileSync(file, ""); truncateSync(file, 4 * 1024 * 1024 * 1024 + 1);
  f.source.additional.push({ path: file, scope: "repo" }); f.save();
  const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: file, kind: "refused",
    errors: expect.arrayContaining([expect.objectContaining({ code: "source-too-large" })]) })]));
  expect(statSync(file).size).toBe(4 * 1024 * 1024 * 1024 + 1);
});

it("does not stat a source file through a linked parent directory", async () => {
  const f = fixture(), directory = join(f.named.root, "linked-parent"); symlinkSync(f.discovered.root, directory);
  const file = join(directory, "store.db"); f.source.additional.push({ path: file, scope: "worktree" }); f.save();
  const original = fs.lstatSync; let followed = false;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((path: Parameters<typeof fs.lstatSync>[0], ...args: unknown[]) => {
    if (path === file) followed = true;
    return (original as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: file, kind: "refused",
    errors: expect.arrayContaining([expect.objectContaining({ code: "unsafe-source" })]) })]));
  expect(followed).toBe(false);
});

it("does not overwrite outputs or follow output, input, and source links", async () => {
  const f = fixture();
  const linkedSource = join(f.named.root, "linked.db"); symlinkSync(f.namedPath, linkedSource);
  f.source.additional.push({ path: linkedSource, scope: "worktree" }); f.save();
  const target = join(f.outside, "target"); writeFileSync(target, "untouched");
  expect(await f.run(target)).not.toBe(0);
  expect(readFileSync(target, "utf8")).toBe("untouched");
  const link = join(f.outside, "output-link"); symlinkSync(target, link);
  expect(await f.run(link)).not.toBe(0);
  expect(readFileSync(target, "utf8")).toBe("untouched");
  const inputLink = join(f.outside, "input-link"); symlinkSync(f.sources, inputLink);
  expect(await f.run(join(f.outside, "bad.json"), inputLink)).not.toBe(0);
  const output = join(f.outside, "good.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: linkedSource, kind: "refused", errors: expect.arrayContaining([expect.objectContaining({ code: "unsafe-source" })]) }),
  ]));
  expect(readFileSync(target, "utf8")).toBe("untouched");
});

it("retains catalog links, pending mapping targets and prior writer journal evidence", async () => {
  const f = fixture();
  const key = "worktree:fixture-repo:fixture-workspace";
  const pending = join(f.named.root, "pending-repo.db");
  const db = openDb(join(f.global.root, "spider.db"), { fileMustExist: true });
  ensureStoreLinkSchema(db);
  db.prepare("INSERT INTO roam_store_links VALUES (?,?, 'native', ?, ?, ?, ?)")
    .run(key, f.namedPath, MACHINE, "wrong-stream", "1", "1");
  db.prepare("INSERT INTO roam_cursors VALUES ('',?,0)").run(`spider-local:mapping-intent:${JSON.stringify(["pending", { kind: "repo-file", store_key: "repo:pending", target_path: pending }])}`);
  db.close();
  const roam = join(f.global.root, "roam"); mkdirSync(roam, { mode: 0o700 });
  const journal = openDb(join(roam, "journal.db"));
  journal.exec("CREATE TABLE roam_machine_revocations(machine_id TEXT PRIMARY KEY); INSERT INTO roam_machine_revocations VALUES ('old-writer')");
  journal.close();
  f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.catalog?.tables.roam_store_links?.rows).toEqual([expect.objectContaining({ store_key: key, file: f.namedPath })]);
  expect(part.journal?.tables.roam_machine_revocations?.rows).toEqual([{ machine_id: "old-writer" }]);
  expect(part.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: f.namedPath, errors: expect.arrayContaining([expect.objectContaining({ code: "link-identity-mismatch" })]) }),
    expect.objectContaining({ path: pending, scope: "repo", kind: "missing", origins: expect.arrayContaining(["pending"]) }),
  ]));
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "pending-mapping" })]));
});

it("collects verified child bindings and headers without transcript bodies", async () => {
  const f = fixture();
  const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const global = openDb(join(f.global.root, "spider.db"), { fileMustExist: true });
  global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(f.named.root, f.named.root, f.namedPath, 1, 1);
  global.close();
  const root = join(f.named.root, "transcripts"), directory = join(root, "subagent-sessions", run);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${run}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: f.named.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n${JSON.stringify({ type: "message", id: "turn", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", text: "private transcript body" })}\n`);
  f.source.transcriptRoots.push(root);
  const db = openDb(f.namedPath, { fileMustExist: true });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('child',1,?)").run(MACHINE);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'named','worker','done',?)").run(run, MACHINE);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'named',1,'child_transcript',?)")
    .run("a".repeat(32), run, JSON.stringify({ version: 1, directory }));
  db.close();
  f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const bytes = readFileSync(output, "utf8"), part = JSON.parse(bytes) as Part;
  expect(part.headers).toEqual([expect.objectContaining({ path: file, id: "child", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })]);
  expect(part.childBindings).toEqual([expect.objectContaining({ child: "child", parent: "named", run })]);
  expect(bytes).not.toContain("private transcript body");
});

it("uses a verified private folder association as a project binding", async () => {
  const f = fixture(), repo = createReplica("repo", MACHINE);
  const directory = join(f.global.root, "roam", "stores"); mkdirSync(directory, { recursive: true });
  const workKey = "worktree:fixture-repo:fixture-workspace", repoKey = "repo:fixture-repo";
  const workFile = join(directory, `${createHash("sha256").update(workKey).digest("hex")}.db`);
  const repoFile = join(directory, `${createHash("sha256").update(repoKey).digest("hex")}.db`);
  repo.db.close(); copyFileSync(f.namedPath, workFile); copyFileSync(join(repo.root, "store.db"), repoFile);
  const run = "dddddddd-dddd-4ddd-8ddd-dddddddddddd", root = join(f.named.root, "transcripts"), transcriptDir = join(root, "subagent-sessions", run);
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(transcriptDir, `${run}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: "private-child", cwd: f.named.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  const work = openDb(workFile, { fileMustExist: true });
  work.prepare("UPDATE roam_meta SET store_key=?").run(workKey);
  work.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('private-child',1,?)").run(MACHINE);
  work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'named','worker','done',?)").run(run, MACHINE);
  work.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'named',1,'child_transcript',?)")
    .run("d".repeat(32), run, JSON.stringify({ version: 1, directory: transcriptDir }));
  const workStream = (work.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id; work.close();
  const repoDb = openDb(repoFile, { fileMustExist: true });
  const repoStream = (repoDb.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id; repoDb.close();
  const catalog = openDb(join(f.global.root, "spider.db"), { fileMustExist: true }); ensureStoreLinkSchema(catalog);
  const insert = catalog.prepare("INSERT INTO roam_store_links VALUES (?,?,'private',?,?,?,?)");
  for (const [key, file, stream] of [[workKey, workFile, workStream], [repoKey, repoFile, repoStream]]) {
    const stat = statSync(file, { bigint: true }); insert.run(key, file, MACHINE, stream, String(stat.dev), String(stat.ino));
  }
  const folder = statSync(f.named.root, { bigint: true });
  catalog.prepare("INSERT INTO roam_folder_associations(path,dev,ino,git_common_dir,worktree_key,repo_key) VALUES (?,?,?,NULL,?,?)")
    .run(f.named.root, String(folder.dev), String(folder.ino), workKey, repoKey); catalog.close();
  f.source.projects = [{ path: workFile, project: f.named.root }];
  f.source.repos.push({ path: repoFile, project: f.named.root }); f.source.transcriptRoots.push(root); f.save();
  const output = join(f.outside, "part.json"); expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part, file = part.files.find(item => item.path === workFile)!;
  expect(file.errors.map(error => error.code)).not.toContain("unverified-project");
  expect(part.childBindings).toEqual([expect.objectContaining({ child: "private-child", parent: "named", run })]);
});

it("holds child evidence when the dispatch project binding is not registered", async () => {
  const f = fixture(), run = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const root = join(f.named.root, "transcripts"), directory = join(root, "subagent-sessions", run);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${run}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: f.named.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  f.source.transcriptRoots.push(root);
  const db = openDb(f.namedPath, { fileMustExist: true });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('child',1,?)").run(MACHINE);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'named','worker','done',?)").run(run, MACHINE);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'named',1,'child_transcript',?)")
    .run("c".repeat(32), run, JSON.stringify({ version: 1, directory }));
  db.close(); f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part, named = part.files.find(item => item.path === f.namedPath)!;
  expect(named.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "unverified-project" }), expect.objectContaining({ code: "child-evidence" })]));
  expect(part.childBindings).toEqual([]);
});

it("refuses publication when an already collected file changes during later header reads", async () => {
  const f = fixture();
  const root = join(f.named.root, "transcripts"); mkdirSync(root);
  const file = join(root, "session.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "root", cwd: f.named.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  f.source.transcriptRoots.push(root); f.save();
  const original = fs.readSync; let changed = false;
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    const result = original(fd, buffer, offset, length, position);
    if (!changed && fstatSync(fd).ino === statSync(file).ino) { changed = true; appendFileSync(f.namedPath, "changed"); }
    return result;
  }) as typeof fs.readSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const output = join(f.outside, "part.json");
  expect(await f.run(output)).not.toBe(0);
  expect(changed).toBe(true);
  expect(existsSync(output)).toBe(false);
});

it("does not publish a missing source that appeared after it was observed", async () => {
  const f = fixture(), missing = join(f.named.root, "missing.db"), root = join(f.named.root, "transcripts");
  mkdirSync(root);
  const file = join(root, "session.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "root", cwd: f.named.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  f.source.transcriptRoots.push(root); f.source.additional.push({ path: missing, scope: "worktree" }); f.save();
  const original = fs.readSync; let changed = false;
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    const result = original(fd, buffer, offset, length, position);
    if (!changed && fstatSync(fd).ino === statSync(file).ino) { changed = true; copyFileSync(f.namedPath, missing); }
    return result;
  }) as typeof fs.readSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const output = join(f.outside, "part.json");
  expect(await f.run(output)).not.toBe(0);
  expect(changed).toBe(true);
  expect(existsSync(output)).toBe(false);
});

it("refuses an inventory when a transcript is added while its tree is read", async () => {
  const f = fixture(), root = join(f.named.root, "transcripts"); mkdirSync(root);
  const file = join(root, "first.jsonl"), next = join(root, "second.jsonl");
  const line = `${JSON.stringify({ type: "session", version: 3, id: "root", cwd: f.named.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n`;
  writeFileSync(file, line); f.source.transcriptRoots.push(root); f.save();
  const original = fs.readSync; let changed = false;
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    const result = original(fd, buffer, offset, length, position);
    if (!changed && fstatSync(fd).ino === statSync(file).ino) { changed = true; writeFileSync(next, line); }
    return result;
  }) as typeof fs.readSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const output = join(f.outside, "part.json");
  expect(await f.run(output)).not.toBe(0);
  expect(changed).toBe(true);
  expect(existsSync(output)).toBe(false);
});

it("reports conflicting configured aliases", async () => {
  const f = fixture(), roam = join(f.global.root, "roam"); mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "config.json"), JSON.stringify({ machineId: MACHINE, role: "hub", peers: [
    { alias: "peer", machineId: "22222222-2222-4222-8222-222222222222" },
    { alias: "PEER", machineId: "33333333-3333-4333-8333-333333333333" },
  ] }), { mode: 0o600 });
  f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "alias-conflict" })]));
  expect(part.errors.filter(issue => issue.code === "alias-conflict").every(issue => !Object.hasOwn(issue, "detail"))).toBe(true);
});

it("refuses scratch inside an additional project", async () => {
  const f = fixture();
  f.source.additional.push({ path: join(f.named.root, "uncreated.db"), scope: "repo", project: f.outside }); f.save();
  const forbidden = join(f.outside, "forbidden.json");
  expect(await f.run(forbidden)).not.toBe(0);
  expect(existsSync(forbidden)).toBe(false);
});

it("rejects duplicate JSON keys in source lists", async () => {
  const f = fixture(); f.save();
  const bytes = readFileSync(f.sources, "utf8").replace('"version":1', '"version":1,"version":1');
  writeFileSync(f.sources, bytes);
  const rejected = join(f.outside, "rejected.json");
  expect(await f.run(rejected)).not.toBe(0);
  expect(existsSync(rejected)).toBe(false);
});

it("ignores duplicate header keys in an unused transcript copy", async () => {
  const f = fixture();
  const root = join(f.named.root, "transcripts"); mkdirSync(root);
  const file = join(root, "session.jsonl");
  writeFileSync(file, `{"type":"session","version":3,"id":"first","id":"second","cwd":${JSON.stringify(f.named.root)},"timestamp":"2026-01-01T00:00:00.000Z"}\n`);
  f.source.transcriptRoots.push(root); f.save();
  const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.headers).toEqual([]);
  expect(part.errors.filter(error => error.path === file)).toEqual([]);
  expect(part.transcriptDefects?.filter(defect => defect.path === file)).toEqual([]);
});

it("binds every retained change to its exact original row", async () => {
  const f = fixture(), db = openDb(f.namedPath, { fileMustExist: true });
  const stream = (db.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id;
  const original = { seq: 7, change_id: "old-change", entity: "todos", row_key: "item", op: "delete", hlc_ms: 2, hlc_count: 0,
    origin_machine: MACHINE, origin_stream: stream, writer_session: "named", writer_epoch: 1, schema_version: 14, body_json: null, wire_json: null };
  db.prepare(`INSERT INTO roam_changes(seq,change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,writer_session,writer_epoch,schema_version,body_json,wire_json)
    VALUES (@seq,@change_id,@entity,@row_key,@op,@hlc_ms,@hlc_count,@origin_machine,@origin_stream,@writer_session,@writer_epoch,@schema_version,@body_json,@wire_json)`).run(original);
  db.close(); f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part, file = part.files.find(item => item.path === f.namedPath)!;
  expect(file.inventory?.tables.roam_changes?.rows).toEqual([original]);
  expect(file.changeRefs).toEqual([{ seq: 7, changeId: "old-change", row: 0,
    sha256: createHash("sha256").update(canonicalScopedJson(original)).digest("hex") }]);
});

it("uses the recorded worktree root and registered nested cwd for child evidence", async () => {
  const f = fixture(), cwd = join(f.discovered.root, "nested"), run = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  mkdirSync(cwd);
  const catalog = openDb(join(f.global.root, "spider.db"), { fileMustExist: true });
  catalog.prepare("UPDATE projects SET real_path=? WHERE project_key=?").run(cwd, f.discovered.root);
  catalog.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(f.named.root, f.named.root, f.namedPath, 1, 1);
  catalog.close();
  f.source.projects.push({ path: f.discoveredPath, project: f.discovered.root });
  const root = join(f.discovered.root, "transcripts"), directory = join(root, "subagent-sessions", run);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${run}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: "nested-child", cwd, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  f.source.transcriptRoots.push(root);
  const db = openDb(f.discoveredPath, { fileMustExist: true });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('nested-child',1,?)").run(MACHINE);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'discovered','worker','done',?)").run(run, MACHINE);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'discovered',1,'child_transcript',?)")
    .run("b".repeat(32), run, JSON.stringify({ version: 1, directory }));
  db.close(); f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part, file = part.files.find(item => item.path === f.discoveredPath)!;
  expect(file.errors.map(error => error.code)).not.toContain("conflicting-project");
  expect(file.errors.map(error => error.code)).not.toContain("unverified-project");
  expect(part.childBindings).toEqual([expect.objectContaining({ child: "nested-child", parent: "discovered", run })]);
});

it("explains the required private source list in CLI help", async () => {
  const output: string[] = [];
  expect(await main(["--help"], { out: text => output.push(text), err: () => {} })).toBe(0);
  expect(output.join("")).toContain('"globalRoot"');
  expect(output.join("")).toContain('"transcriptRoots"');
  expect(output.join("")).toContain('"additional"');
  for (const field of ['"sha256"', '"content"', '"writers"', '"stores"', '"holders"', '"resolutions"']) {
    expect(output.join("")).toContain(field);
  }
  expect(output.join("")).toContain("candidate findings");
});

it("reports pending journal operations and saved aliases that conflict with configuration", async () => {
  const f = fixture(), roam = join(f.global.root, "roam"); mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "config.json"), JSON.stringify({ machineId: MACHINE, role: "hub", peers: [
    { alias: "peer", machineId: "22222222-2222-4222-8222-222222222222" },
  ] }), { mode: 0o600 });
  const journal = openDb(join(roam, "journal.db"));
  journal.exec(`CREATE TABLE roam_peer_reservations(alias_key TEXT PRIMARY KEY,machine_id TEXT NOT NULL,operation_id TEXT NOT NULL,reservation_json TEXT NOT NULL);
    INSERT INTO roam_peer_reservations VALUES ('peer','33333333-3333-4333-8333-333333333333','reservation','{}');
    CREATE TABLE roam_operations(operation_id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,kind TEXT NOT NULL,digest TEXT NOT NULL,result_json TEXT);
    INSERT INTO roam_operations VALUES ('unfinished','${MACHINE}','relocate-v0','digest',NULL)`);
  journal.close(); f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "pending-operation", detail: "unfinished" }),
    expect.objectContaining({ code: "alias-conflict" }),
  ]));
});

it("reports an unlisted original local placement without following a remote locator", async () => {
  const f = fixture(), catalog = openDb(join(f.global.root, "spider.db"), { fileMustExist: true });
  const local = join(f.named.root, "unlisted.jsonl"), remote = join(f.named.root, "remote.jsonl");
  symlinkSync(f.sources, remote);
  const placement = { version: 1, sessionId: "owner", machineId: MACHINE, historyMachine: MACHINE, logicalPath: null,
    cwd: f.named.root, file: local, stores: ["worktree:fixture-repo:fixture-workspace", "repo:fixture-repo"], nativeOrigin: null };
  writeLocal(catalog, "relocate-managed", "owner", placement);
  writeLocal(catalog, "relocate-managed", "remote", { ...placement, sessionId: "remote", file: remote,
    historyMachine: "22222222-2222-4222-8222-222222222222" });
  catalog.close(); f.save(); const output = join(f.outside, "part.json");
  expect(await f.run(output), f.err.join("")).toBe(0);
  const part = JSON.parse(readFileSync(output, "utf8")) as Part;
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "unlisted-placement", path: local })]));
  expect(part.headers.some(item => item.path === remote)).toBe(false);
  expect(part.errors.some(item => item.path === remote)).toBe(false);
});

it("collects without starting runtime, helper processes or network connections", async () => {
  const f = fixture(); f.save();
  const unexpected = () => { throw new Error("Unexpected external operation"); };
  const spies = [vi.spyOn(runtime, "openLocalCore").mockImplementation(unexpected),
    vi.spyOn(runtime, "openLocalRuntime").mockImplementation(unexpected),
    vi.spyOn(runtime, "readLocalIdentity").mockImplementation(unexpected),
    vi.spyOn(childProcess, "spawn").mockImplementation(unexpected),
    vi.spyOn(childProcess, "execFile").mockImplementation(unexpected),
    vi.spyOn(childProcess, "spawnSync").mockImplementation(unexpected),
    vi.spyOn(childProcess, "execFileSync").mockImplementation(unexpected),
    vi.spyOn(net, "connect").mockImplementation(unexpected),
    vi.spyOn(net, "createConnection").mockImplementation(unexpected)];
  onTestFinished(() => { for (const spy of spies) spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const before = [files(f.global.root), files(f.named.root), files(f.discovered.root)];
  expect(await f.run(join(f.outside, "part.json")), f.err.join("")).toBe(0);
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  expect([files(f.global.root), files(f.named.root), files(f.discovered.root)]).toEqual(before);
});


type Inspection = { sha256: string; verdicts: { file: string; classification: string; root: string | null;
  owner: { machine: string; epoch: number | null } | null; sourceIds: { session: string; id: number; uuid: string | null }[];
  unresolved: unknown[]; candidate: boolean; inputsExplained: boolean | null; slotsDelivered: boolean | null }[];
  impacts: { machine: string; file: string; fileId: string | null; scope: string; kind: string; status: string;
    affectedCount: number | null; mustStayIntact: boolean; reasons: string[]; nextEvidence: string[];
    missingOrigins: string[]; unresolvedSessions: string[]; delayedRoots: string[];
    roots: { root: string; status: string; classification: string; sourceIds: { session: string; id: number; uuid: string | null }[] }[];
    dependentFiles: { machine: string; file: string }[] }[] };

async function collectedBundle(f: FixtureInput, allowHolds = false) {
  const parts: { sha256: string; content: Part }[] = [];
  for (const [index, source] of f.sources.entries()) {
    const sourceFile = join(f.control, `source-${index}.json`), partFile = join(f.control, `part-${index}.json`);
    writeFileSync(sourceFile, JSON.stringify(source), { mode: 0o600 });
    const out: string[] = [], err: string[] = [];
    const code = await main(["control", "migrate", "collect", "--cohort", "fixture", "--sources", sourceFile, "--out", partFile],
      { out: text => out.push(text), err: text => err.push(text) });
    expect(code, err.join("")).toBe(0);
    const bytes = readFileSync(partFile), part = JSON.parse(bytes.toString()) as Part;
    if (!allowHolds) {
      expect(part.errors, JSON.stringify(part.errors)).toEqual([]);
      expect(part.files.flatMap(file => file.errors), JSON.stringify(part.files.flatMap(file => file.errors))).toEqual([]);
    }
    parts.push({ sha256: createHash("sha256").update(bytes).digest("hex"), content: part });
  }
  const bundle = { version: 1, cohort: "fixture", parts,
    writers: parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path }))),
    stores: parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path }))),
    holders: parts.filter(part => part.content.files.some(file => file.inventory?.storeKey === WORK_KEY)).length > 1
      ? [{ key: WORK_KEY, parts: parts.filter(part => part.content.files.some(file => file.inventory?.storeKey === WORK_KEY)).map(part => part.sha256) }] : [], resolutions: [] };
  const compare = (left: unknown, right: unknown) => {
    const a = canonicalScopedJson(left), b = canonicalScopedJson(right); return a < b ? -1 : a > b ? 1 : 0;
  };
  bundle.parts.sort((a, b) => a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0);
  bundle.writers.sort(compare); bundle.stores.sort(compare);
  for (const holder of bundle.holders) holder.parts.sort();
  bundle.holders.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const manifest = join(f.control, "bundle.json");
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  return { manifest, bundle };
}

function refreshPart(bundle: Awaited<ReturnType<typeof collectedBundle>>["bundle"], index: number): void {
  const part = bundle.parts[index], old = part.sha256;
  part.sha256 = createHash("sha256").update(`${canonicalScopedJson(part.content)}\n`).digest("hex");
  for (const ref of [...bundle.writers, ...bundle.stores]) if (ref.part === old) ref.part = part.sha256;
  for (const holder of bundle.holders) holder.parts = holder.parts.map(digest => digest === old ? part.sha256 : digest);
}

async function inspectBundle(manifest: string): Promise<Inspection> {
  const out: string[] = [], err: string[] = [];
  const code = await main(["control", "migrate", "inspect", "--manifest", manifest],
    { out: text => out.push(text), err: text => err.push(text) });
  expect(code, err.join("")).toBe(0);
  return JSON.parse(out.join("")) as Inspection;
}

function addBoundWorker(f: FixtureInput, unloggedTodo: boolean): void {
  const run = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", child = "worker-only";
  const root = join(f.root, "box-sessions"), dir = join(root, "subagent-sessions", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${run}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: child,
    timestamp: "2026-01-01T00:00:00.000Z", cwd: f.sources[1].projects[0].project })}\n`);
  f.sources[1].transcriptRoots.push(root);
  const db = openDb(f.workFiles[1], { fileMustExist: true });
  db.prepare("UPDATE roam_meta SET capture_enabled=0").run();
  db.prepare("UPDATE roam_sessions SET state='active' WHERE session_id='parent'").run();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(child, BOX);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, BOX);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
    .run("e".repeat(32), run, JSON.stringify({ version: 1, directory: dir }));
  if (unloggedTodo) db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (3,?,?,1,'worker only',3,0)").run("c".repeat(32), child);
  db.prepare("UPDATE roam_sessions SET state='retired' WHERE session_id='parent'").run();
  db.prepare("UPDATE roam_meta SET capture_enabled=1").run(); db.close();
}

it("keeps config hashes and only allowlisted machine facts", async () => {
  const f = nativeInput(true), roam = join(f.sources[0].globalRoot, "roam");
  const machine = join(roam, "machine.json"), config = join(roam, "config.json");
  const machineBytes = ` { "machineId": "${HUB}" }\n`;
  const peer = { machineId: BOX, alias: "alias-private-marker", node: "/private/node", pi: "/private/pi",
    cli: "/private/cli", core: "/private/core", globalRoot: "/private/root" };
  const configBytes = JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [peer], coreUnit: "spider-core" }, null, 2) + "\n";
  writeFileSync(machine, machineBytes, { mode: 0o600 }); writeFileSync(config, configBytes, { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f, true);
  const entries = bundle.parts[0].content.configuration!;
  expect(entries.find(item => item.path === machine)).toEqual({ path: machine, kind: "present",
    sha256: createHash("sha256").update(machineBytes).digest("hex"), facts: { machineId: HUB } });
  expect(entries.find(item => item.path === config)).toMatchObject({ path: config, kind: "present",
    sha256: createHash("sha256").update(configBytes).digest("hex"),
    facts: { machineId: HUB, hubMachineId: HUB, role: "hub", peers: [{ machineId: BOX }] } });
  const retained = JSON.stringify(entries);
  expect(retained).not.toContain(peer.alias); expect(retained).not.toContain("/private/");
  expect(retained).not.toContain("bytesBase64"); expect(retained).not.toContain("spider-core");
  expect(JSON.stringify(bundle.parts[0].content)).not.toContain(peer.alias);
  expect(JSON.stringify(bundle.parts[0].content)).not.toContain("/private/");
  const before = await inspectBundle(manifest);
  const altered = structuredClone(bundle), identity = altered.parts[0].content.configuration!.find(item => item.path === machine)!;
  (identity as unknown as { bytesBase64: string }).bytesBase64 = Buffer.from(machineBytes).toString("base64");
  refreshPart(altered, 0); writeFileSync(manifest, JSON.stringify(altered), { mode: 0o600 });
  const err: string[] = [];
  expect(await main(["control", "migrate", "inspect", "--manifest", manifest], { out: () => {}, err: text => err.push(text) })).toBe(1);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  unlinkSync(machine); unlinkSync(config);
  expect(await inspectBundle(manifest)).toEqual(before);
});

it.each(["token", "privateKey", "auth", "client_secret"])("holds an unknown config field %s without copying it", async field => {
  const f = nativeInput(true), config = join(f.sources[0].globalRoot, "roam", "config.json");
  const marker = "unknown-field-private-marker";
  const bytes = JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB, peers: [], coreUnit: "spider-core", [field]: marker });
  writeFileSync(config, bytes, { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f, true);
  const part = bundle.parts[0].content, entry = part.configuration!.find(item => item.path === config)!;
  expect(entry).toEqual({ path: config, kind: "present", sha256: createHash("sha256").update(bytes).digest("hex") });
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-config", path: config })]));
  expect(JSON.stringify(part)).not.toContain(marker);
  expect((await inspectBundle(manifest)).verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ candidate: false });
});

it("does not inspect or copy a token shaped alias", async () => {
  const f = nativeInput(true), config = join(f.sources[0].globalRoot, "roam", "config.json");
  const marker = "token=alias-private-marker";
  const peer = { alias: marker, machineId: BOX, node: "/private/node", pi: "/private/pi", cli: "/private/cli",
    core: "/private/core", globalRoot: "/private/root" };
  const bytes = JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB, peers: [peer], coreUnit: "spider-core" });
  writeFileSync(config, bytes, { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f, true);
  const part = bundle.parts[0].content, entry = part.configuration!.find(item => item.path === config)!;
  expect(entry).toMatchObject({ path: config, kind: "present", sha256: createHash("sha256").update(bytes).digest("hex"),
    facts: { peers: [{ machineId: BOX }] } });
  expect(part.errors).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-config" })]));
  expect(JSON.stringify(part)).not.toContain(marker);
  expect((await inspectBundle(manifest)).verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ candidate: false });
});

it("holds an invalid allowlisted peer machine identity", async () => {
  const f = nativeInput(true), config = join(f.sources[0].globalRoot, "roam", "config.json");
  const peer = { alias: "peer", machineId: 7, node: "/private/node", pi: "/private/pi", cli: "/private/cli",
    core: "/private/core", globalRoot: "/private/root" };
  writeFileSync(config, JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [peer], coreUnit: "spider-core" }), { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f, true);
  const part = bundle.parts[0].content;
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-config", path: config })]));
  expect((await inspectBundle(manifest)).verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ candidate: false });
});

it("refuses conflicting hashes for two observations of the same source file", async () => {
  const f = nativeInput(true), { manifest, bundle } = await collectedBundle(f);
  bundle.parts[0].content.catalog!.sha256 = "f".repeat(64);
  refreshPart(bundle, 0); writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const err: string[] = [];
  expect(await main(["control", "migrate", "inspect", "--manifest", manifest], { out: () => {}, err: text => err.push(text) })).toBe(1);
  expect(err.join("")).toMatch(/digest|hash/i);
});

it("inspects a native parent without an invented roaming membership", async () => {
  const f = nativeInput(true), { manifest, bundle } = await collectedBundle(f);
  const result = await inspectBundle(manifest);
  expect(result.sha256).toBe(createHash("sha256").update(canonicalScopedJson(bundle)).digest("hex"));
  expect(result.verdicts).toEqual(expect.arrayContaining([expect.objectContaining({ file: f.workFiles[0], classification: "native",
    root: "parent", owner: { machine: HUB, epoch: null }, candidate: true, unresolved: [], inputsExplained: null, slotsDelivered: null,
    sourceIds: [{ session: "parent", id: 1, uuid: "a".repeat(32) }] })]));
  const reordered = structuredClone(bundle);
  reordered.writers.reverse(); reordered.stores.reverse();
  writeFileSync(manifest, JSON.stringify(reordered), { mode: 0o600 });
  expect(await inspectBundle(manifest)).toEqual(result);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  renameSync(f.sources[0].projects[0].project, join(f.root, "moved-project"));
  renameSync(f.sources[0].globalRoot, join(f.root, "moved-global"));
  renameSync(join(f.root, "sessions"), join(f.root, "moved-sessions"));
  expect(await inspectBundle(manifest)).toEqual(result);
});

it("inspects both native roots against their shared Git common repo", async () => {
  const f = nativeInput(true), source = f.sources[0], project = source.projects[0].project;
  const common = join(project, ".git"), repo = join(common, "spider", "repo.db");
  mkdirSync(join(common, "spider"), { recursive: true });
  renameSync(source.repos[0].path, repo);
  source.repos[0].path = repo;
  const sibling = join(f.root, "sibling"), work = join(sibling, ".spider", "project.db");
  mkdirSync(join(sibling, ".spider"), { recursive: true });
  const replica = createReplica("worktree", HUB);
  replica.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  replica.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('sibling',1,?)").run(HUB);
  replica.db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (1,?,'sibling',1,'sibling work',1,0)").run("b".repeat(32));
  replica.db.close();
  renameSync(join(replica.root, "store.db"), work);
  source.projects.push({ path: work, project: sibling });
  const catalog = openDb(join(source.globalRoot, "spider.db"), { fileMustExist: true });
  try {
    catalog.prepare("UPDATE projects SET git_common_dir=?,repo_key=? WHERE project_key=?").run(common, common, project);
    catalog.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?,1,1)")
      .run(sibling, sibling, common, common, work);
  } finally { catalog.close(); }
  const dir = join(f.root, "sessions", "sibling"); mkdirSync(dir);
  writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_sibling.jsonl"), `${JSON.stringify({ type: "session", version: 3,
    id: "sibling", timestamp: "2026-01-01T00:00:00.000Z", cwd: sibling })}\n`);
  const { manifest } = await collectedBundle(f);
  const inspection = await inspectBundle(manifest);
  expect(inspection.verdicts).toEqual(expect.arrayContaining([
    expect.objectContaining({ file: f.workFiles[0], root: "parent", classification: "native", candidate: true }),
    expect.objectContaining({ file: work, root: "sibling", classification: "native", candidate: true }),
  ]));
  expect(inspection.impacts.find(impact => impact.file === repo)!.dependentFiles).toEqual(expect.arrayContaining([
    { machine: HUB, file: f.workFiles[0] }, { machine: HUB, file: work },
  ]));
});

it.each(["root", "nested"] as const)("resolves a null parent child from a %s working directory", async location => {
  const f = nativeInput(true), project = f.sources[0].projects[0].project;
  const cwd = location === "nested" ? join(project, "nested") : project;
  if (location === "nested") {
    mkdirSync(cwd);
    const common = join(project, ".git"), repoDir = join(common, "spider"); mkdirSync(repoDir, { recursive: true });
    const repoFile = join(repoDir, "repo.db"); renameSync(f.sources[0].repos[0].path, repoFile);
    f.sources[0].repos[0].path = repoFile;
    const global = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
    global.prepare("UPDATE projects SET real_path=?,git_common_dir=?,repo_key=? WHERE project_key=?").run(cwd, common, common, project);
    global.close();
  }
  const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", child = "child-session";
  const dir = join(f.root, "sessions", "subagent-sessions", run); mkdirSync(dir, { recursive: true });
  const transcript = join(dir, `${run}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: "session", version: 3, id: child, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`);
  const db = openDb(f.workFiles[0], { fileMustExist: true });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(child, HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, HUB);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
    .run("c".repeat(32), run, JSON.stringify({ version: 1, directory: dir }));
  db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (2,?,?,1,'child work',1,0)")
    .run("b".repeat(32), child);
  db.close();
  const first = await collectedBundle(f), result = await inspectBundle(first.manifest);
  expect(result.verdicts).toEqual(expect.arrayContaining([expect.objectContaining({ file: f.workFiles[0], root: "parent", candidate: true,
    sourceIds: expect.arrayContaining([{ session: "parent", id: 1, uuid: "a".repeat(32) }, { session: child, id: 2, uuid: "b".repeat(32) }]) })]));
  const changed = structuredClone(first.bundle);
  (changed.parts[0].content.childBindings[0] as unknown as { headerDigest: string }).headerDigest = "f".repeat(64);
  refreshPart(changed, 0); writeFileSync(first.manifest, JSON.stringify(changed), { mode: 0o600 });
  const err: string[] = [];
  expect(await main(["control", "migrate", "inspect", "--manifest", first.manifest], { out: () => {}, err: text => err.push(text) })).toBe(1);
  expect(err.join("")).toMatch(/digest/i);
  unlinkSync(transcript);
  const control = join(f.root, "control-again"); mkdirSync(control);
  const second = await collectedBundle({ ...f, control }, true), held = await inspectBundle(second.manifest);
  expect(held.verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ candidate: false });
});

it("inspects an archived pre synced roaming parent at the proved home", async () => {
  const f = roamingInput("first"), { manifest, bundle } = await collectedBundle(f);
  const home = bundle.parts.find(part => part.content.machine === HUB)!.content.files.find(file => file.path === f.workFiles[0])!;
  expect(home.inventory?.tables.roam_receipts?.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ peer_machine: BOX, through_seq: 3 }),
  ]));
  const result = await inspectBundle(manifest);
  expect(result.verdicts).toEqual(expect.arrayContaining([expect.objectContaining({ file: f.workFiles[0], classification: "roamed",
    root: "parent", owner: { machine: HUB, epoch: 1 }, candidate: true, unresolved: [], inputsExplained: null, slotsDelivered: null,
    sourceIds: [{ session: "parent", id: 2, uuid: "b".repeat(32) }] })]));
  expect(f.sources.map(source => source.machine)).toEqual([HUB, BOX]);
});

it("accepts a configured peer when its source evidence is present", async () => {
  const f = roamingInput("first"), config = join(f.sources[0].globalRoot, "roam", "config.json");
  const peer = { alias: "peer-private-marker", machineId: BOX, node: "/private/node", pi: "/private/pi",
    cli: "/private/cli", core: "/private/core", globalRoot: "/private/root" };
  writeFileSync(config, JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [peer], coreUnit: "fixture" }), { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f), result = await inspectBundle(manifest);
  expect(result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent")).toMatchObject({ candidate: true });
  expect(JSON.stringify(bundle.parts.find(part => part.content.machine === HUB)!.content.configuration)).not.toContain(peer.alias);
});

it("holds a roaming candidate when a configured peer has no evidence part", async () => {
  const f = roamingInput("first"), config = join(f.sources[0].globalRoot, "roam", "config.json");
  const peer = { alias: "peer-private-marker", machineId: "33333333-3333-4333-8333-333333333333",
    node: "/private/node", pi: "/private/pi", cli: "/private/cli", core: "/private/core", globalRoot: "/private/root" };
  writeFileSync(config, JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [peer], coreUnit: "fixture" }), { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f);
  const result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
  expect(JSON.stringify(bundle.parts.find(part => part.content.machine === HUB)!.content.configuration)).not.toContain(peer.alias);
});

it("holds a roaming candidate when a route peer has no evidence part", async () => {
  const f = roamingInput("first"), route = join(f.sources[0].globalRoot, "roam", "intercom-v0.json");
  const peer = { alias: "route-private-marker", machineId: "33333333-3333-4333-8333-333333333333" };
  writeFileSync(route, JSON.stringify({ version: 1, sendTo: [peer], acceptFrom: [] }), { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f), result = await inspectBundle(manifest);
  expect(result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent")).toMatchObject({ candidate: false });
  expect(JSON.stringify(bundle.parts.find(part => part.content.machine === HUB)!.content.configuration)).not.toContain(peer.alias);
});

it("holds a presynced parent when the receipt writer is omitted", async () => {
  const f = roamingInput("first"), { manifest, bundle } = await collectedBundle(f);
  const omitted = bundle.parts.find(part => part.content.machine === BOX)!.sha256;
  bundle.writers = bundle.writers.filter(writer => writer.part !== omitted);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false, inputsExplained: null, slotsDelivered: null });
  expect(home!.classification).not.toBe("native");
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds a native candidate when its discovered repo is omitted from the cohort stores", async () => {
  const f = nativeInput(true), { manifest, bundle } = await collectedBundle(f);
  const repo = f.sources[0].repos[0].path;
  bundle.stores = bundle.stores.filter(store => store.file !== repo);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it.each([true, false])("checks a global memory writer outside the worktree holders (original present: %s)", async present => {
  const f = roamingInput("globalOnlySynced");
  if (!present) {
    const writer = openDb(join(f.sources[2].globalRoot, "spider.db"), { fileMustExist: true });
    try { expect(writer.prepare("DELETE FROM roam_changes WHERE entity='global_memory'").run().changes).toBe(1); }
    finally { writer.close(); }
  }
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  for (const file of f.workFiles) expect(result.verdicts.find(item => item.file === file)).toMatchObject({
    candidate: present, unresolved: present ? [] : ["Original change history disagrees"],
  });
});

it.each([true, false])("checks repo memory from a different worktree of the same repo (original present: %s)", async present => {
  const f = roamingInput("repoOnly");
  if (!present) {
    const writer = openDb(f.sources[2].repos[0].path, { fileMustExist: true });
    try { expect(writer.prepare("DELETE FROM roam_changes WHERE entity='memory'").run().changes).toBe(1); }
    finally { writer.close(); }
  }
  const { manifest, bundle } = await collectedBundle(f), result = await inspectBundle(manifest);
  const peer = bundle.parts.find(part => part.content.machine === f.sources[2].machine)!;
  expect(peer.content.files.find(file => file.scope === "worktree")?.inventory?.storeKey).toBe("worktree:fixture-repo:other");
  expect(bundle.holders[0].parts).not.toContain(peer.sha256);
  for (const file of f.workFiles.slice(0, 2)) expect(result.verdicts.find(item => item.file === file)).toMatchObject({
    candidate: present, unresolved: present ? [] : ["Original change history disagrees"],
  });
});

it("holds a peer memory relay when its original change is missing", async () => {
  const f = roamingInput("memory"), peer = openDb(join(f.sources[1].globalRoot, "spider.db"), { fileMustExist: true });
  try { expect(peer.prepare("DELETE FROM roam_changes WHERE entity='global_memory'").run().changes).toBe(1); }
  finally { peer.close(); }
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  expect(result.verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({
    candidate: false, unresolved: ["Original change history disagrees"],
  });
});

it("holds a receipt whose named writer has lost an original history slot", async () => {
  const f = roamingInput("first");
  const source = openDb(f.workFiles[1], { fileMustExist: true });
  source.prepare("DELETE FROM roam_changes WHERE seq=1").run(); source.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds a foreign receipt whose digest does not match the retained source history", async () => {
  const f = roamingInput("first"), db = openDb(f.workFiles[0], { fileMustExist: true });
  db.prepare("UPDATE roam_receipts SET sha256=? WHERE peer_machine=?").run("f".repeat(64), BOX);
  db.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds a roaming candidate when a holder machine identity contradicts its file", async () => {
  const f = roamingInput("first"), machine = join(f.sources[1].globalRoot, "roam", "machine.json");
  writeFileSync(machine, JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  const { manifest } = await collectedBundle(f, true), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds a collector reported invalid configuration without hiding its file", async () => {
  const f = nativeInput(true), config = join(f.sources[0].globalRoot, "roam", "config.json");
  writeFileSync(config, JSON.stringify({ role: "invalid", machineId: HUB, hubMachineId: HUB, coreUnit: "fixture" }), { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle(f, true);
  expect(bundle.parts[0].content.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-config" })]));
  const result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0]);
  expect(home).toMatchObject({ candidate: false, classification: "unknown" });
  expect(home!.unresolved).toEqual(expect.arrayContaining([expect.stringContaining("invalid-config")]));
});

it("refuses malformed retained peer facts even when the part digest is updated", async () => {
  const f = roamingInput("first"), { manifest, bundle } = await collectedBundle(f);
  const index = bundle.parts.findIndex(part => part.content.machine === BOX);
  const content = bundle.parts[index].content as unknown as { configuration: { path: string; facts: { peers: unknown } }[] };
  content.configuration.find(item => item.path.endsWith("/config.json"))!.facts.peers = "not a peer list";
  refreshPart(bundle, index);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const err: string[] = [];
  expect(await main(["control", "migrate", "inspect", "--manifest", manifest], { out: () => {}, err: text => err.push(text) })).toBe(1);
  expect(err.join("")).toMatch(/config/i);
});

it("holds an observed holder omitted from the holder set even without a receipt", async () => {
  const f = roamingInput("first");
  for (const file of [f.workFiles[0], join(f.sources[0].globalRoot, "spider.db")]) {
    const db = openDb(file, { fileMustExist: true });
    db.prepare("DELETE FROM roam_receipts WHERE peer_machine=?").run(BOX); db.close();
  }
  const { manifest, bundle } = await collectedBundle(f);
  const omitted = bundle.parts.find(part => part.content.machine === BOX)!.sha256;
  bundle.holders[0].parts = bundle.holders[0].parts.filter(part => part !== omitted);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds a roaming candidate when a holder repo is omitted from the cohort stores", async () => {
  const f = roamingInput("first"), { manifest, bundle } = await collectedBundle(f);
  const repo = f.sources[1].repos[0].path;
  bundle.stores = bundle.stores.filter(store => store.file !== repo);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds a replica contribution outside the receipted interval", async () => {
  const f = roamingInput("first"), replica = openDb(f.workFiles[1], { fileMustExist: true });
  replica.prepare("UPDATE roam_sessions SET state='active' WHERE session_id='parent'").run();
  replica.prepare("UPDATE sessions SET name='replica only' WHERE id='parent'").run();
  replica.prepare("UPDATE roam_sessions SET state='retired' WHERE session_id='parent'").run();
  expect(replica.prepare("SELECT COUNT(*) FROM roam_changes WHERE seq>3 AND origin_machine=?").pluck().get(BOX)).toBe(1);
  replica.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds a roaming candidate when global capture is disabled", async () => {
  const f = roamingInput("first"), db = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
  db.prepare("UPDATE roam_meta SET capture_enabled=0").run(); db.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds an active home that still carries a move marker", async () => {
  const f = roamingInput("first"), db = openDb(f.workFiles[0], { fileMustExist: true });
  db.prepare("UPDATE roam_sessions SET move_id=?,freeze_seq=3 WHERE session_id='parent'")
    .run("v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  db.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds an otherwise matched todo written at a different epoch", async () => {
  const f = roamingInput("first");
  for (const file of f.workFiles) {
    const db = openDb(file, { fileMustExist: true });
    db.prepare("UPDATE roam_changes SET writer_epoch=2 WHERE entity='todos' AND row_key=?").run("b".repeat(32));
    db.close();
  }
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0] && item.root === "parent");
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("does not accept a placed child directory as an original root", async () => {
  const f = roamingInput("first"), source = join(f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl");
  const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", dir = join(f.root, "sessions", "subagent-sessions", run);
  mkdirSync(dir, { recursive: true }); const child = join(dir, `${run}.jsonl`); renameSync(source, child);
  const project = f.sources[0].projects[0].project, global = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
  writeLocal(global, "relocate-managed", "parent", { sessionId: "parent", machineId: HUB, historyMachine: HUB,
    repoKey: "fixture-repo", workspaceId: "fixture-workspace", repository: project, cwd: project, file: child,
    stores: ["global", "repo:fixture-repo", WORK_KEY] });
  global.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const home = result.verdicts.find(item => item.file === f.workFiles[0]);
  expect(home).toMatchObject({ candidate: false });
  expect(home!.unresolved.length).toBeGreaterThan(0);
});

it("holds an unhomed roaming parent instead of treating it as zero", async () => {
  const f = roamingInput("unhomed"), { manifest } = await collectedBundle(f);
  const result = await inspectBundle(manifest);
  expect(result.verdicts).toEqual(expect.arrayContaining([expect.objectContaining({ file: f.workFiles[0], root: "parent",
    owner: null, candidate: false, inputsExplained: null, slotsDelivered: null })]));
  expect(result.verdicts.find(item => item.file === f.workFiles[0])!.unresolved.length).toBeGreaterThan(0);
});

it("refuses changed part digests and duplicate writer references", async () => {
  const f = nativeInput(true), { manifest, bundle } = await collectedBundle(f);
  const inspect = async () => {
    const out: string[] = [], err: string[] = [];
    const code = await main(["control", "migrate", "inspect", "--manifest", manifest],
      { out: text => out.push(text), err: text => err.push(text) });
    expect(code, err.join("")).toBe(1);
    expect(out.join("")).not.toContain('"candidate":true');
  };
  const wrongDigest = structuredClone(bundle);
  wrongDigest.parts[0].sha256 = "f".repeat(64);
  writeFileSync(manifest, JSON.stringify(wrongDigest), { mode: 0o600 });
  await inspect();
  const alteredObservation = structuredClone(bundle);
  alteredObservation.parts[0].content.catalog!.sha256 = "f".repeat(64);
  writeFileSync(manifest, JSON.stringify(alteredObservation), { mode: 0o600 });
  await inspect();
  const duplicate = structuredClone(bundle);
  duplicate.writers.push(duplicate.writers[0]);
  writeFileSync(manifest, JSON.stringify(duplicate), { mode: 0o600 });
  await inspect();
});

it("refuses an altered directory digest and holds an older incomplete part", async () => {
  const f = nativeInput(true), { manifest, bundle } = await collectedBundle(f);
  const changed = structuredClone(bundle);
  const directory = changed.parts[0].content as unknown as { machineDirectory?: { sha256: string } };
  directory.machineDirectory!.sha256 = "f".repeat(64);
  refreshPart(changed, 0);
  writeFileSync(manifest, JSON.stringify(changed), { mode: 0o600 });
  const err: string[] = [];
  expect(await main(["control", "migrate", "inspect", "--manifest", manifest], { out: () => {}, err: text => err.push(text) })).toBe(1);
  expect(err.join("")).toMatch(/directory.*digest/i);

  const old = structuredClone(bundle);
  delete (old.parts[0].content as unknown as { machineDirectory?: unknown }).machineDirectory;
  refreshPart(old, 0);
  writeFileSync(manifest, JSON.stringify(old), { mode: 0o600 });
  const result = await inspectBundle(manifest);
  expect(result.verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ classification: "unknown", candidate: false });

  const noRoute = structuredClone(bundle);
  const content = noRoute.parts[0].content as unknown as { configuration: { path: string }[] };
  content.configuration = content.configuration.filter(item => !item.path.endsWith("/intercom-v0.json"));
  refreshPart(noRoute, 0);
  writeFileSync(manifest, JSON.stringify(noRoute), { mode: 0o600 });
  const retained = await inspectBundle(manifest);
  expect(retained.verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ classification: "unknown", candidate: false });
});

it("holds an older part that lacks transcript body evidence", async () => {
  const f = nativeInput(true), { manifest, bundle } = await collectedBundle(f);
  expect((await inspectBundle(manifest)).verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ candidate: true });
  const header = bundle.parts[0].content.headers[0] as { contentSha256?: string };
  delete header.contentSha256;
  refreshPart(bundle, 0);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  expect((await inspectBundle(manifest)).verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ candidate: false });
});

it("does not infer zero when the retained todo layout omits the done field", async () => {
  const f = nativeInput(false), { manifest, bundle } = await collectedBundle(f);
  const file = bundle.parts[0].content.files.find(item => item.path === f.workFiles[0])!;
  const inventory = file.inventory as unknown as { digest: string; tables: { todos: { columns: string[] } } };
  inventory.tables.todos.columns = inventory.tables.todos.columns.filter(column => column !== "done");
  const { digest: _digest, ...body } = inventory;
  inventory.digest = createHash("sha256").update(canonicalScopedJson(body)).digest("hex");
  refreshPart(bundle, 0);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const result = await inspectBundle(manifest);
  expect(result.verdicts.find(item => item.file === f.workFiles[0])).toMatchObject({ candidate: false });
});

it("reports a missing origin and leaves an independent native file eligible", async () => {
  const roaming = roamingInput("first"), native = nativeInput(true);
  const independent = "33333333-3333-4333-8333-333333333333";
  for (const file of [native.workFiles[0], native.sources[0].repos[0].path, join(native.sources[0].globalRoot, "spider.db")]) {
    const db = openDb(file, { fileMustExist: true });
    db.prepare("UPDATE roam_meta SET machine_id=?").run(independent);
    if (file === native.workFiles[0]) {
      db.prepare("DELETE FROM todos").run(); db.prepare("DELETE FROM sessions").run();
      db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(independent);
      db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (1,?,'parent',1,'local work',1,0)").run("a".repeat(32));
    }
    db.close();
  }
  native.sources[0].machine = independent;
  writeFileSync(join(native.sources[0].globalRoot, "roam", "machine.json"), JSON.stringify({ machineId: independent }), { mode: 0o600 });
  const { manifest, bundle } = await collectedBundle({ ...roaming, sources: [...roaming.sources, ...native.sources] });
  const removed = bundle.parts.find(part => part.content.machine === HUB)!.sha256;
  bundle.parts = bundle.parts.filter(part => part.sha256 !== removed);
  bundle.stores = bundle.stores.filter(ref => ref.part !== removed);
  bundle.writers = bundle.writers.filter(ref => ref.part !== removed);
  bundle.holders[0].parts = bundle.holders[0].parts.filter(part => part !== removed);
  writeFileSync(manifest, JSON.stringify(bundle), { mode: 0o600 });
  const result = await inspectBundle(manifest);
  expect(result).toHaveProperty("impacts");
  expect(result.impacts.find(item => item.file === roaming.workFiles[1])).toMatchObject({ machine: BOX, status: "hold",
    mustStayIntact: true, missingOrigins: [HUB], unresolvedSessions: ["parent"] });
  expect(result.impacts.find(item => item.file === native.workFiles[0])).toMatchObject({ machine: independent,
    status: "candidate", mustStayIntact: false, affectedCount: 1 });
});

it("names an unresolved session whose origin is present but has no matching row", async () => {
  const f = roamingInput("first"), db = openDb(f.workFiles[0], { fileMustExist: true });
  db.prepare("UPDATE roam_meta SET capture_enabled=0").run();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('orphan',1,?)").run(BOX);
  db.prepare("UPDATE roam_meta SET capture_enabled=1").run(); db.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  expect(result.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "hold", mustStayIntact: true,
    unresolvedSessions: expect.arrayContaining(["orphan"]) });
});

it("holds both dependent files for a worker's only unlogged todo", async () => {
  const f = roamingInput("first"); addBoundWorker(f, true);
  const before = f.workFiles.map(file => createHash("sha256").update(readFileSync(file)).digest("hex"));
  const { manifest, bundle } = await collectedBundle(f), result = await inspectBundle(manifest);
  const origin = bundle.parts.find(part => part.content.machine === BOX)!.content;
  expect(origin.childBindings).toEqual(expect.arrayContaining([expect.objectContaining({ child: "worker-only", parent: "parent" })]));
  const workerRows = origin.files.find(file => file.path === f.workFiles[1])!.inventory!.tables;
  expect(workerRows.todos!.rows).toEqual(expect.arrayContaining([expect.objectContaining({ session_id: "worker-only", uuid: "c".repeat(32) })]));
  expect(workerRows.roam_versions!.rows.some(row => row.row_key === "c".repeat(32))).toBe(false);
  expect(result).toHaveProperty("impacts");
  const home = result.impacts.find(item => item.file === f.workFiles[0])!;
  const worker = result.impacts.find(item => item.file === f.workFiles[1])!;
  expect(home).toMatchObject({ machine: HUB, status: "hold", mustStayIntact: true,
    dependentFiles: expect.arrayContaining([{ machine: BOX, file: f.workFiles[1] }]) });
  expect(result.verdicts.find(item => item.file === f.workFiles[1])).toMatchObject({ root: "parent", unresolved: ["Todo version is unproved"] });
  expect(worker).toMatchObject({ machine: BOX, status: "hold", mustStayIntact: true, affectedCount: 2,
    unresolvedSessions: expect.arrayContaining(["worker-only"]),
    dependentFiles: expect.arrayContaining([{ machine: HUB, file: f.workFiles[0] }]) });
  expect([...home.reasons, ...worker.reasons].join(" ")).toMatch(/unproved|unexplained|contribution/i);
  expect([...home.nextEvidence, ...worker.nextEvidence].join(" ")).toMatch(/reconcil|contribution/i);
  expect(f.workFiles.map(file => createHash("sha256").update(readFileSync(file)).digest("hex"))).toEqual(before);
});

it("reports the unresolved child and the other root delayed by the same table", async () => {
  const f = nativeInput(true), project = f.sources[0].projects[0].project;
  const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", child = "old-child";
  const dir = join(f.root, "sessions", "subagent-sessions", run); mkdirSync(dir, { recursive: true });
  const headers = join(f.root, "sessions", "project");
  writeFileSync(join(headers, "2026-01-01T00-00-00-000Z_healthy.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: "healthy", timestamp: "2026-01-01T00:00:00.000Z", cwd: project })}\n`);
  const db = openDb(f.workFiles[0], { fileMustExist: true });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run("healthy", HUB);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(child, HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, HUB);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
    .run("d".repeat(32), run, JSON.stringify({ version: 1, directory: dir }));
  db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (2,?,?,1,'child work',1,0)").run("b".repeat(32), child);
  db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (3,?,'healthy',1,'healthy work',1,0)").run("c".repeat(32));
  db.close();
  const other = createReplica("worktree", HUB), otherFile = other.db.raw.name;
  other.db.prepare("UPDATE roam_meta SET store_key=NULL").run(); other.db.close();
  f.sources[0].additional.push({ path: otherFile, scope: "worktree" });
  const before = createHash("sha256").update(readFileSync(f.workFiles[0])).digest("hex");
  const { manifest } = await collectedBundle(f, true), result = await inspectBundle(manifest);
  expect(result).toHaveProperty("impacts");
  const impact = result.impacts.find(item => item.file === f.workFiles[0])!;
  expect(impact).toMatchObject({ machine: HUB, scope: "worktree", status: "hold", mustStayIntact: true, affectedCount: 3,
    unresolvedSessions: expect.arrayContaining([child]), delayedRoots: expect.arrayContaining(["healthy"]) });
  expect(impact.fileId).toMatch(/^[a-f0-9]{64}$/);
  expect(impact.dependentFiles).toContainEqual({ machine: HUB, file: otherFile });
  expect(impact.roots).toEqual(expect.arrayContaining([expect.objectContaining({ root: "healthy", status: "delayed" })]));
  expect(impact.nextEvidence.join(" ")).toMatch(/transcript|ancestry/i);
  expect(createHash("sha256").update(readFileSync(f.workFiles[0])).digest("hex")).toBe(before);
});

it.each(["worktree", "repo", "global"] as const)("holds every possible dependent when a missing %s file has no proved key", async scope => {
  const f = nativeInput(true), missing = join(f.sources[0].projects[0].project, ".spider", `missing-${scope}.db`);
  f.sources[0].additional.push({ path: missing, scope });
  const { manifest } = await collectedBundle(f, true), result = await inspectBundle(manifest);
  const absent = result.impacts.find(item => item.file === missing)!;
  expect(absent).toMatchObject({ machine: HUB, fileId: null, scope, kind: "missing", status: "hold", affectedCount: null,
    mustStayIntact: true, dependentFiles: expect.arrayContaining([{ machine: HUB, file: f.workFiles[0] }]) });
  expect(absent.nextEvidence.join(" ")).toMatch(/original file/i);
  const dependent = result.impacts.find(item => item.file === f.workFiles[0])!;
  expect(dependent).toMatchObject({ status: "hold", mustStayIntact: true });
  expect(dependent.reasons.join(" ")).toContain(missing);
});

it.each([0, 1])("reports a proven repo todo layout without holding its worktree, done=%i", async done => {
  const f = nativeInput(false), repoFile = f.sources[0].repos[0].path;
  const repo = openDb(repoFile, { fileMustExist: true });
  repo.exec("CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER)");
  repo.prepare("INSERT INTO todos VALUES (1,'parent',1,?,'repo work',?,1,NULL)").run("a".repeat(32), done); repo.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const impact = result.impacts.find(item => item.file === repoFile)!;
  expect(impact).toMatchObject({ scope: "repo", status: "context", mustStayIntact: true, unresolvedSessions: [],
    affectedCount: done === 0 ? 1 : 0, dependentFiles: expect.arrayContaining([{ machine: HUB, file: f.workFiles[0] }]) });
  expect(impact.reasons.join(" ")).not.toMatch(/unresolved sessions/i);
  expect([...impact.reasons, ...impact.nextEvidence].join(" ")).toMatch(/home.*proof|proof.*home/i);
  expect(result.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "candidate" });
});

it.each(["missing column", "null", "empty", "malformed"] as const)("holds a repo row with %s UUID", async problem => {
  const f = nativeInput(false), repoFile = f.sources[0].repos[0].path;
  const repo = openDb(repoFile, { fileMustExist: true });
  repo.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
    ${problem === "missing column" ? "" : "uuid TEXT,"} text TEXT NOT NULL, done INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER)`);
  if (problem === "missing column") repo.exec("INSERT INTO todos VALUES (1,'parent',1,'repo work',0,1,NULL)");
  else repo.prepare("INSERT INTO todos VALUES (1,'parent',1,?,'repo work',0,1,NULL)")
    .run(problem === "null" ? null : problem === "empty" ? "" : "not-a-uuid");
  repo.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const impact = result.impacts.find(item => item.file === repoFile)!;
  expect(impact).toMatchObject({ scope: "repo", status: "hold", mustStayIntact: true });
  expect(impact.reasons.join(" ")).toMatch(/todo.*layout|uuid/i);
  expect(result.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "hold" });
});

it("does not report unresolved sessions on a context repo with a legacy sessions table", async () => {
  const f = nativeInput(false), repoFile = f.sources[0].repos[0].path;
  const repo = openDb(repoFile, { fileMustExist: true });
  repo.exec(`CREATE TABLE sessions (id TEXT, origin_machine TEXT, parent_session_id TEXT);
    INSERT INTO sessions VALUES ('old-repo-session',NULL,NULL)`);
  repo.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  const impact = result.impacts.find(item => item.file === repoFile)!;
  expect(impact).toMatchObject({ scope: "repo", status: "context", unresolvedSessions: [] });
  expect(impact.reasons.join(" ")).not.toMatch(/unresolved sessions/i);
});

it.each(["native", "roaming", "zero", "missing", "unhomed", "worker", "bound", "noPlacement", "shared"] as const)(
  "replays the saved synthetic %s cohort without its sources", async scenario => {
    const f = ["roaming", "unhomed", "worker", "bound", "noPlacement"].includes(scenario)
      ? roamingInput(scenario === "unhomed" ? "unhomed" : "first") : nativeInput(scenario !== "zero");
    if (scenario === "missing") {
      f.sources[0].additional.push({ path: join(f.sources[0].projects[0].project, ".spider", "missing.db"), scope: "worktree" });
    }
    if (["worker", "bound", "noPlacement"].includes(scenario)) addBoundWorker(f, scenario === "worker");
    if (scenario === "noPlacement") {
      const global = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
      const removed = global.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream LIKE 'spider-local:relocate-managed:%'").run();
      global.close();
      expect(removed.changes).toBe(1);
    }
    if (scenario === "shared") {
      const project = f.sources[0].projects[0].project, run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const dir = join(f.root, "sessions", "subagent-sessions", run); mkdirSync(dir, { recursive: true });
      writeFileSync(join(f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_healthy.jsonl"),
        `${JSON.stringify({ type: "session", version: 3, id: "healthy", timestamp: "2026-01-01T00:00:00.000Z", cwd: project })}\n`);
      const db = openDb(f.workFiles[0], { fileMustExist: true });
      for (const id of ["old-child", "healthy"]) db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, HUB);
      db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, HUB);
      db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
        .run("d".repeat(32), run, JSON.stringify({ version: 1, directory: dir }));
      db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (2,?,'old-child',1,'child work',1,0)").run("b".repeat(32));
      db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (3,?,'healthy',1,'healthy work',1,0)").run("c".repeat(32));
      db.close();
    }
    const sourceFiles = f.sources.flatMap(source => [join(source.globalRoot, "spider.db"), ...source.projects.map(item => item.path), ...source.repos.map(item => item.path)]);
    const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]));
    const offline = [...new Set(f.sources.flatMap(source => [source.globalRoot, ...source.projects.map(item => item.project), ...source.transcriptRoots]))];
    const trees = () => {
      const entries: [string, string][] = [];
      const visit = (dir: string) => {
        entries.push([dir, "directory"]);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) visit(path);
          else if (entry.isFile()) entries.push([path, createHash("sha256").update(readFileSync(path)).digest("hex")]);
          else throw new Error("Unexpected synthetic source entry");
        }
      };
      for (const dir of offline) visit(dir);
      return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    };
    const before = hashes(), treeBefore = trees();
    const { manifest, bundle } = await collectedBundle(f, scenario === "shared" || scenario === "missing");
    expect(hashes()).toEqual(before); expect(trees()).toEqual(treeBefore);
    for (const [file, digest] of Object.entries(before)) {
      const entry = bundle.parts.flatMap(part => part.content.files).find(item => item.path === file)!;
      expect((entry.inventory as unknown as { file: { sha256: string } }).file.sha256).toBe(digest);
    }
    const moved: string[] = [];
    onTestFinished(() => { for (const path of moved.reverse()) renameSync(`${path}.offline`, path); });
    for (const path of offline) { renameSync(path, `${path}.offline`); moved.push(path); }
    const first = await inspectBundle(manifest), second = await inspectBundle(manifest);
    expect(second).toEqual(first);
    const work = first.impacts.find(item => item.file === f.workFiles[0])!;
    if (scenario === "bound" || scenario === "noPlacement") {
      const hub = bundle.parts.find(part => part.content.machine === HUB)!;
      const box = bundle.parts.find(part => part.content.machine === BOX)!.content;
      const global = join(f.sources[0].globalRoot, "spider.db");
      expect(hub.content.headers).toMatchObject([{ id: "parent" }]);
      expect(hub.content.files.find(file => file.path === global)?.inventory?.tables.roam_changes?.rows)
        .toContainEqual(expect.objectContaining({ entity: "session_homes", row_key: "parent", origin_machine: HUB }));
      for (const file of [global, f.workFiles[0]]) expect(bundle.writers).toContainEqual({ part: hub.sha256, file });
      expect(box.files.find(file => file.path === f.workFiles[1])?.inventory?.tables.sessions?.rows)
        .toContainEqual(expect.objectContaining({ id: "parent", origin_machine: HUB }));
      expect(box.childBindings).toMatchObject([{ child: "worker-only", parent: "parent", origin: BOX }]);
      const replica = first.verdicts.find(item => item.file === f.workFiles[1]);
      const worker = first.impacts.find(item => item.file === f.workFiles[1]);
      if (scenario === "bound") {
        expect(replica).toMatchObject({ candidate: true, classification: "roamed", root: "parent",
          owner: { machine: HUB, epoch: 1 }, unresolved: [] });
        for (const impact of [work, worker]) expect(impact).toMatchObject({ status: "candidate", mustStayIntact: false,
          unresolvedSessions: [], roots: [{ root: "parent", status: "candidate" }] });
      } else {
        expect(replica).toMatchObject({ candidate: false, unresolved: [expect.stringMatching(/placement/i)] });
        expect(worker?.unresolvedSessions).toContain("worker-only");
        for (const impact of [work, worker]) expect(impact).toMatchObject({ status: "hold", mustStayIntact: true });
      }
    } else if (["native", "roaming", "zero"].includes(scenario)) {
      expect(work).toMatchObject({ status: "candidate", affectedCount: scenario === "zero" ? 0 : 1,
        roots: [expect.objectContaining({ root: "parent", status: "candidate", classification: scenario === "roaming" ? "roamed" : "native" })] });
    } else {
      expect(work).toMatchObject({ status: "hold", mustStayIntact: true });
      if (scenario === "shared") expect(work).toMatchObject({ unresolvedSessions: ["old-child"], delayedRoots: ["healthy"] });
      if (scenario === "missing") expect(first.impacts.some(item => item.file.endsWith("/missing.db") && item.status === "hold")).toBe(true);
      if (scenario === "worker") expect(first.impacts.find(item => item.file === f.workFiles[1])).toMatchObject({ status: "hold", affectedCount: 2,
        unresolvedSessions: expect.arrayContaining(["worker-only"]) });
    }
    const altered = structuredClone(bundle);
    const present = altered.parts.flatMap(part => part.content.files).find(file => file.inventory)!;
    (present.inventory as unknown as { file: { sha256: string } }).file.sha256 = "f".repeat(64);
    writeFileSync(manifest, JSON.stringify(altered), { mode: 0o600 });
    const errors: string[] = [];
    const refusal = await main(["control", "migrate", "inspect", "--manifest", manifest], { out: () => {}, err: text => errors.push(text) });
    expect(refusal).toBe(1); expect(errors.join("")).toMatch(/digest/i);
    while (moved.length) { const path = moved.pop()!; renameSync(`${path}.offline`, path); }
    const after = hashes(), treeAfter = trees(); expect(after).toEqual(before); expect(treeAfter).toEqual(treeBefore);
    // The opt in gate log retains the synthetic bundle, decisions and source hashes.
    if (process.env.F05_GATE_LOG === "1") {
      console.log(`F05_GATE ${scenario} ${gzipSync(JSON.stringify({ bundle, first, second, before, after, treeBefore, treeAfter, refusal, errors })).toString("base64")}`);
    }
  });

it.each(["missing columns", "invalid done"] as const)("holds an unproved repository todo layout: %s", async problem => {
  const f = nativeInput(false), repoFile = f.sources[0].repos[0].path;
  const repo = openDb(repoFile, { fileMustExist: true });
  if (problem === "missing columns") {
    repo.exec("CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL)");
  } else {
    repo.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL,
      done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER);
      INSERT INTO todos VALUES (1,'parent',1,'repo work',2,1,NULL)`);
  }
  repo.close();
  const { manifest } = await collectedBundle(f), result = await inspectBundle(manifest);
  expect(result.impacts.find(item => item.file === repoFile)).toMatchObject({ status: "hold", affectedCount: null, mustStayIntact: true });
  expect(result.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "hold", mustStayIntact: true });
});

it("isolates a defective root while delaying another root in the shared store", async () => {
  const f = nativeInput(true), root = f.sources[0].transcriptRoots[0], project = f.sources[0].projects[0].project;
  const healthy = join(root, "project", "2026-01-01T00-00-00-000Z_healthy.jsonl");
  writeFileSync(healthy, `${JSON.stringify({ type: "session", version: 3, id: "healthy", cwd: project, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  const db = openDb(f.workFiles[0], { fileMustExist: true });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('healthy',1,?)").run(HUB); db.close();
  const before = await collectedBundle(f), initial = await inspectBundle(before.manifest);
  expect(initial.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "candidate",
    roots: expect.arrayContaining([expect.objectContaining({ root: "parent", status: "candidate" }), expect.objectContaining({ root: "healthy", status: "candidate" })]) });
  appendFileSync(join(root, "project", "2026-01-01T00-00-00-000Z_parent.jsonl"), '{"type":"mess');
  unlinkSync(join(f.control, "part-0.json"));
  const after = await collectedBundle(f), result = await inspectBundle(after.manifest);
  const impact = result.impacts.find(item => item.file === f.workFiles[0])!;
  expect(impact).toMatchObject({ status: "hold", unresolvedSessions: ["parent"], delayedRoots: ["healthy"] });
  expect(impact.reasons.join(" ")).toMatch(/malformed transcript entry.*parent/i);
});

it("keeps a different project's root eligible when one transcript is defective", async () => {
  const f = nativeInput(true), other = nativeInput(false), second = other.sources[0];
  const oldFile = join(second.transcriptRoots[0], "project", "2026-01-01T00-00-00-000Z_parent.jsonl");
  const newFile = oldFile.replace("_parent.jsonl", "_other.jsonl");
  renameSync(oldFile, newFile);
  writeFileSync(newFile, `${JSON.stringify({ type: "session", version: 3, id: "other", cwd: second.projects[0].project, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  const work = openDb(other.workFiles[0], { fileMustExist: true });
  work.prepare("DELETE FROM sessions WHERE id='parent'").run();
  work.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(HUB); work.close();
  const global = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
  global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
    .run(second.projects[0].project, second.projects[0].project, second.projects[0].path); global.close();
  f.sources[0].projects.push(...second.projects); f.sources[0].repos.push(...second.repos);
  f.sources[0].transcriptRoots.push(...second.transcriptRoots);
  const before = await collectedBundle(f), initial = await inspectBundle(before.manifest);
  for (const file of [f.workFiles[0], other.workFiles[0]]) expect(initial.impacts.find(item => item.file === file)?.status).toBe("candidate");
  appendFileSync(join(f.sources[0].transcriptRoots[0], "project", "2026-01-01T00-00-00-000Z_parent.jsonl"), '{"type":"mess');
  unlinkSync(join(f.control, "part-0.json"));
  const after = await collectedBundle(f), result = await inspectBundle(after.manifest);
  expect(result.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "hold", unresolvedSessions: ["parent"] });
  expect(result.impacts.find(item => item.file === other.workFiles[0])).toMatchObject({ status: "candidate", unresolvedSessions: [] });
});

it("isolates defective child evidence after a healthy child binding", async () => {
  const f = nativeInput(true), root = f.sources[0].transcriptRoots[0], project = f.sources[0].projects[0].project;
  const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", dir = join(root, "subagent-sessions", run), file = join(dir, `${run}.jsonl`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: project, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  const db = openDb(f.workFiles[0], { fileMustExist: true });
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('child',1,?)").run(HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, HUB);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
    .run("d".repeat(32), run, JSON.stringify({ version: 1, directory: dir }));
  db.close();
  const before = await collectedBundle(f), initial = await inspectBundle(before.manifest);
  expect(initial.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "candidate" });
  appendFileSync(file, '{"type":"mess');
  unlinkSync(join(f.control, "part-0.json"));
  const after = await collectedBundle(f), result = await inspectBundle(after.manifest);
  const impact = result.impacts.find(item => item.file === f.workFiles[0])!;
  expect(impact.status).toBe("hold");
  expect(impact.unresolvedSessions).toContain("child");
  expect(impact.unresolvedSessions).not.toContain("parent");
  expect(impact.reasons.join(" ")).toMatch(/malformed transcript entry.*child/i);
});

it("inspects zero only after resolving an actual native root", async () => {
  const f = nativeInput(false), { manifest } = await collectedBundle(f);
  const result = await inspectBundle(manifest);
  expect(result.verdicts).toEqual(expect.arrayContaining([expect.objectContaining({ file: f.workFiles[0], classification: "native",
    root: "parent", owner: { machine: HUB, epoch: null }, candidate: true, unresolved: [], sourceIds: [],
    inputsExplained: null, slotsDelivered: null })]));
  expect(result.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "candidate", affectedCount: 0,
    roots: [expect.objectContaining({ root: "parent", status: "candidate", classification: "native", sourceIds: [] })] });
});
