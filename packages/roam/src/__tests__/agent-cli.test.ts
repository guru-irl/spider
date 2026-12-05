import { writeLocal } from "@spider/db-core/roam/local-state";
import { verifyStoreLink } from "@spider/db-core/roam/store-links";
import { unexpectedBootstrapProbe } from "./transport-fixture";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import nodeFs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { migrate, openDb } from "@spider/db-core";
import { buildRoamFixture as buildRoamEntries } from "../../../../scripts/test-bundle-fixtures.mjs";
import { stageArtifact, transferArtifact } from "../artifacts";
import { DEFAULT_LIMITS, type Peer, type Transport } from "../contracts";
import { openJournal } from "../journal";

const HUB = "00000000-0000-4000-8000-000000000001";
const BOX = "00000000-0000-4000-8000-000000000002";
const children = new Set<ChildProcessWithoutNullStreams>();

function fixtureFlushes(root: string, fs: Pick<typeof nodeFs, "openSync" | "closeSync" | "fsyncSync">) {
  const owned = new Set<number>();
  const { openSync, closeSync, fsyncSync } = fs;
  const fixtureRoot = resolve(root);
  return {
    openSync: ((...args: Parameters<typeof nodeFs.openSync>) => {
      const fd = openSync(...args);
      const file = args[0];
      if (typeof file === "string" && (resolve(file) === fixtureRoot || resolve(file).startsWith(fixtureRoot + sep))) owned.add(fd);
      return fd;
    }) as typeof nodeFs.openSync,
    closeSync: (fd: number) => { owned.delete(fd); closeSync(fd); },
    fsyncSync: (fd: number) => { if (!owned.has(fd)) fsyncSync(fd); },
  };
}

it("skips only flushes on open fixture-owned files", () => {
  // These paths only reach the fake operations below; no files are created.
  const root = resolve("fixture-owned");
  const fs = {
    openSync: vi.fn().mockReturnValueOnce(7).mockReturnValueOnce(8).mockReturnValueOnce(7),
    closeSync: vi.fn(),
    fsyncSync: vi.fn(),
  };
  const io = fixtureFlushes(root, fs as unknown as Pick<typeof nodeFs, "openSync" | "closeSync" | "fsyncSync">);
  const owned = io.openSync(join(root, "file"), "w");
  const outside = io.openSync(join(`${root}-other`, "file"), "w");
  io.fsyncSync(owned);
  expect(fs.fsyncSync).not.toHaveBeenCalled();
  io.fsyncSync(outside);
  expect(fs.fsyncSync).toHaveBeenCalledWith(outside);
  io.closeSync(owned);
  const reused = io.openSync(join(`${root}-other`, "reused"), "w");
  io.fsyncSync(reused);
  expect(fs.fsyncSync).toHaveBeenNthCalledWith(2, reused);
}, 5000);

let built: string;
beforeAll(async () => {
  built = mkdtempSync(join(resolve(".spider/scratch"), "agent-build-"));
  await buildRoamEntries(join(built, "roam"));
  mkdirSync(join(built, "compile-cache"), { mode: 0o700 });
});
afterAll(() => rmSync(built, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all([...children].map((child) => new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    if (child.exitCode === null && child.signalCode === null) child.kill();
  })));
});

function fixture(identity = BOX, assigned = true, role: "hub" | "box" = "box", enabled = false) {
  const root = mkdtempSync(join(dirname(built), "agent-cli-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const machineId = role === "hub" ? HUB : BOX;
  const peers = role === "hub" ? [{ machineId: BOX, alias: "-box-1.invalid", node: process.execPath, pi: process.execPath,
    cli: join(built, "roam", "cli.mjs"), core: process.execPath, globalRoot: root }] : [];
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: identity }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled, role, machineId,
    hubMachineId: HUB, peers, discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  onTestFinished(() => db.close());
  migrate(db, "global", { machineId, globalRoot: root });
  if (assigned) db.prepare("UPDATE roam_meta SET store_key='global'").run();
  db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('memory-a','insight','portable',1)").run();
  const env = { ...process.env, HOME: root, SPIDER_GLOBAL_ROOT: root,
    NODE_COMPILE_CACHE: join(built, "compile-cache"), NODE_DISABLE_COMPILE_CACHE: undefined };
  const invoke = (args: string[], input?: Buffer, override: NodeJS.ProcessEnv = {}) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(built, "roam", "cli.mjs"), ...args], { cwd: root, env: { ...env, ...override } });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.once("close", (status) => { children.delete(child); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
  return { root, db, invoke };
}

it("the packaged agent waits for an explicit release before exiting", async () => {
  const f = fixture();
  const server = createServer();
  const sockets = new Set<Socket>();
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const ready = new Promise<Socket>((resolve, reject) => {
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("error", reject);
      socket.once("data", (data) => {
        if (data.toString() === "R") resolve(socket);
        else reject(new Error(`unexpected readiness message: ${data}`));
      });
    });
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server has no TCP address");
  const gate = join(f.root, "gate.mjs");
  const cacheMarker = join(f.root, "compile-cache-path");
  writeFileSync(gate, `
    import { once } from "node:events";
    import { writeFileSync } from "node:fs";
    import { getCompileCacheDir } from "node:module";
    import { connect } from "node:net";
    writeFileSync(${JSON.stringify(cacheMarker)}, getCompileCacheDir() ?? "");
    const socket = connect(${address.port}, "127.0.0.1");
    await once(socket, "connect");
    socket.write("R");
    await once(socket, "data");
    socket.end();
  `);
  const result = Promise.resolve(f.invoke(["roam", "agent", "{}"], undefined, { NODE_OPTIONS: `--import=${pathToFileURL(gate).href}` }));
  const first = await Promise.race([
    ready.then((socket) => ({ kind: "ready", socket } as const)),
    result.then((value) => ({ kind: "exited", value } as const)),
  ]);
  const detail = first.kind === "exited" ? `child exited ${first.value.status}: ${"error" in first.value ? String(first.value.error) : first.value.stderr}` : "";
  expect(first.kind, detail).toBe("ready");
  if (first.kind !== "ready") throw new Error(detail);
  first.socket.end("G");
  const completed = await result;
  expect(completed.status, completed.stderr).toBe(0);
  expect(JSON.parse(completed.stdout)).toMatchObject({ code: 2 });
  const cacheDir = join(built, "compile-cache");
  const childCache = readFileSync(cacheMarker, "utf8");
  expect(childCache === cacheDir || childCache.startsWith(cacheDir + sep)).toBe(true);
}, 5000);

it.each([
  ["agent", ["roam", "agent", "{}"]],
  ["artifact receiver", ["roam", "artifact", "receive", "{}"]],
])("the private %s exits successfully after writing a refusal envelope", async (_name, argv) => {
  const f = fixture();
  const result = await f.invoke(argv);
  expect(JSON.parse(result.stdout)).toMatchObject({ code: 2 });
  expect(result.status, result.stderr).toBe(0);
}, 5000);

it("the packaged agent enables global capture and replays its durable result", async () => {
  const f = fixture();
  const operation = { id: "enable-1", machineId: BOX, expectedEpoch: null, kind: "enable-capture", args: { storeKey: "global" } };
  const first = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(first.status, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toMatchObject({ code: 0, operationId: "enable-1", value: { enabled: true, storeKey: "global" } });
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 1 });
  expect(f.db.prepare("SELECT entity,row_key FROM roam_changes").all()).toEqual([{ entity: "global_memory", row_key: "memory-a" }]);
  const repeated = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(repeated.status, repeated.stderr).toBe(0);
  expect(JSON.parse(repeated.stdout)).toEqual(JSON.parse(first.stdout));
  expect(f.db.prepare("SELECT count(*) AS count FROM roam_changes").get()).toEqual({ count: 1 });
  const changed = await f.invoke(["roam", "agent", JSON.stringify({ ...operation, args: { storeKey: "repo:fixture-repo" } })]);
  expect(changed.status).toBe(0);
  expect(JSON.parse(changed.stdout)).toMatchObject({ code: 2, operationId: "enable-1" });
  expect(f.db.prepare("SELECT count(*) AS count FROM roam_changes").get()).toEqual({ count: 1 });
}, 5000);

it("the packaged agent receives verified raw batch chunks from the hub", async () => {
  const f = fixture();
  // Source setup checks committed bytes, not crash recovery. Keep flushes outside this fixture real.
  const io = fixtureFlushes(f.root, nodeFs);
  const restore: Array<() => void> = [];
  onTestFinished(() => { for (const fn of restore.reverse()) fn(); syncBuiltinESMExports(); });
  const openSpy = vi.spyOn(nodeFs, "openSync").mockImplementation(io.openSync);
  restore.push(() => openSpy.mockRestore());
  const closeSpy = vi.spyOn(nodeFs, "closeSync").mockImplementation(io.closeSync);
  restore.push(() => closeSpy.mockRestore());
  const syncSpy = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(io.fsyncSync);
  restore.push(() => syncSpy.mockRestore());
  syncBuiltinESMExports();
  const source = join(f.root, "source"), staging = join(f.root, "source-staging");
  const bytes = Buffer.from([0, 255, 10, 128, 1, 2, 3, 4, 5]);
  writeFileSync(source, bytes);
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 4, retryDelaysMs: [] };
  const manifest = await stageArtifact(source, "batch", limits, { root: staging, artifactId: "artifact-1" });
  const peer: Peer = { machineId: BOX, alias: "-box-1.invalid", node: process.execPath, pi: process.execPath,
    cli: join(built, "roam", "cli.mjs"), core: process.execPath, globalRoot: f.root };
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options) {
      const result = await f.invoke(["--global-root", f.root, ...argv], options.stdin, { SPIDER_GLOBAL_ROOT: join(f.root, "wrong") });
      if (result.status !== 0) throw new Error(`agent exit ${result.status}: ${result.stderr}`);
      return Buffer.from(result.stdout);
    },
    async read() { throw new Error("unexpected read"); },
    async write() { throw new Error("unexpected write"); },
    async run() { throw new Error("unexpected run"); },
  };
  const journal = openJournal(join(f.root, "source-journal.db"));
  const result = await transferArtifact(peer, manifest, { transport, journal, limits, root: staging, operationId: "transfer-1" });
  expect(result.code, result.reason).toBe(0);
  const received = readFileSync(result.value!.file);
  expect(received).toEqual(bytes);
  expect(createHash("sha256").update(received).digest("hex")).toBe(manifest.sha256);
  const repeated = await transferArtifact(peer, manifest, { transport, journal, limits, root: staging, operationId: "transfer-1" });
  expect(repeated).toEqual(result);
}, 5000);

it("the packaged agent rechecks diagnosed duplicate todos before clearing roamable", async () => {
  const f = fixture(), directory = join(f.root, "worktree"); mkdirSync(directory);
  const file = join(directory, "project.db"), key = "worktree:fixture:workspace";
  const worktree = openDb(file);
  onTestFinished(() => worktree.close());
  migrate(worktree, "worktree", { machineId: BOX, globalRoot: f.root });
  worktree.exec("UPDATE roam_meta SET store_key='worktree:fixture:workspace'; DROP INDEX idx_todos_session_seq");
  worktree.exec("INSERT INTO todos(id,session_id,seq,text,created_at) VALUES (1,'session',1,'one',1),(2,'session',1,'two',1)");
  worktree.exec("UPDATE roam_meta SET roamable=0, problem='Duplicate todo sequence for row IDs 1,2'");
  f.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run("fixture", directory, file, 1, 1);
  const operation = { id: "recheck-1", machineId: BOX, expectedEpoch: null, kind: "recheck-store", args: { storeKey: key } };
  const refused = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(refused.status).toBe(0);
  expect(JSON.parse(refused.stdout)).toMatchObject({ code: 1, operationId: "recheck-1" });
  expect(worktree.prepare("SELECT roamable FROM roam_meta").get()).toEqual({ roamable: 0 });
  worktree.exec("DELETE FROM todos WHERE id=2");
  const accepted = await f.invoke(["roam", "agent", JSON.stringify({ ...operation, id: "recheck-2" })]);
  expect(accepted.status, accepted.stderr).toBe(0);
  expect(worktree.prepare("SELECT roamable,problem FROM roam_meta").get()).toEqual({ roamable: 1, problem: null });
  expect(worktree.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_todos_session_seq'").get()).toEqual({ name: "idx_todos_session_seq" });
}, 5000);

it("the packaged agent reports a corrupt mapped store without refusing readable stores", async () => {
  const f = fixture();
  const path = join(f.root, "corrupt-checkout"); mkdirSync(join(path, ".spider"), { recursive: true });
  writeFileSync(join(path, ".spider", "repo.db"), "not sqlite");
  f.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("corrupt-repo", path);
  writeLocal(f.db, "mapping-redirect", "repo:corrupt-repo", join(path, ".spider", "repo.db"));
  const operation = { id: "stores-1", machineId: BOX, expectedEpoch: null, kind: "stores", args: {} };
  const result = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ code: 0, operationId: "stores-1", value: { stores: ["global"], ungathered: [expect.objectContaining({ key: "repo:corrupt-repo", code: "corrupt" })] } });
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
}, 5000);

it("the packaged agent omits a missing mapped store without changing capture", async () => {
  const f = fixture();
  f.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("missing-repo", join(f.root, "missing-checkout"));
  const result = await f.invoke(["roam", "agent", JSON.stringify({ id: "stores-1", machineId: BOX, expectedEpoch: null, kind: "stores", args: {} })]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ code: 0, operationId: "stores-1", value: { stores: ["global"] } });
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
}, 5000);

it("the packaged diagnostic entry inspects consumers and doctor state without writes", async () => {
  const f = fixture();
  const bin = join(f.root, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "sqlite3"), `#!${process.execPath}\nconsole.log('3.45.0');\n`, { mode: 0o700 });
  const before = f.db.prepare("SELECT * FROM roam_meta").get();
  const env = { PATH: bin };
  const consumers = await f.invoke(["--global-root", f.root, "roam", "observe", "consumers"], undefined, env);
  expect(consumers.status, consumers.stderr).toBe(0);
  expect(JSON.parse(consumers.stdout)).toMatchObject({ version: 1, machineId: BOX, kind: "consumers",
    value: { presence: [], worker: null, cli: "3.45.0", executables: [] } });
  const doctor = await f.invoke(["--global-root", f.root, "roam", "observe", "doctor"], undefined, env);
  expect(doctor.status, doctor.stderr).toBe(0);
  expect(JSON.parse(doctor.stdout)).toMatchObject({ version: 1, machineId: BOX, kind: "doctor", value: { enabled: false } });
  expect(f.db.prepare("SELECT * FROM roam_meta").get()).toEqual(before);
  expect(existsSync(join(f.root, "roam", "journal.db"))).toBe(false);
}, 5000);

it("the packaged CLI links a private snapshot of an explicitly approved repo DB", async () => {
  const f = fixture(BOX, true, "box", true);
  const file = join(f.root, "approved.db"), repo = openDb(file);
  try { migrate(repo, "repo", { machineId: BOX, globalRoot: f.root }); }
  finally { repo.close(); }
  chmodSync(file, 0o600);
  const before = readFileSync(file);
  const result = await f.invoke(["roam", "repo", "map", "fixture-repo", file]);
  expect(result.status, result.stderr).toBe(0);
  const link = verifyStoreLink(f.db, "repo:fixture-repo");
  expect(link.storage).toBe("private");
  expect(link.file).not.toBe(file);
  expect(readFileSync(file)).toEqual(before);
  expect(f.db.prepare("SELECT repo_key FROM roam_repo_maps").all()).toEqual([]);
}, 5000);

it("the packaged CLI tags memory with enrolled identities without changing its prose", async () => {
  const f = fixture(HUB, true, "hub", true);
  const before = f.db.prepare("SELECT content,machine_id FROM global_memory WHERE uuid='memory-a'").get();
  expect((await f.invoke(["roam", "memory", "tag", "global", "memory-a", HUB])).status).toBe(0);
  expect(f.db.prepare("SELECT content,machine_id FROM global_memory WHERE uuid='memory-a'").get()).toEqual({ content: "portable", machine_id: HUB });
  expect((await f.invoke(["roam", "memory", "tag", "global", "memory-a", "--", "-box-1.invalid"])).status).toBe(0);
  expect(f.db.prepare("SELECT content,machine_id FROM global_memory WHERE uuid='memory-a'").get()).toEqual({ content: "portable", machine_id: BOX });
  expect((await f.invoke(["roam", "memory", "tag", "global", "memory-a", "all"])).status).toBe(0);
  expect(f.db.prepare("SELECT content,machine_id FROM global_memory WHERE uuid='memory-a'").get()).toEqual(before);
  expect((await f.invoke(["roam", "memory", "tag", "global", "memory-a", "unknown"])).status).toBe(2);
  expect(f.db.prepare("SELECT content,machine_id FROM global_memory WHERE uuid='memory-a'").get()).toEqual(before);
}, 5000);

it("the packaged agent seeds a newly migrated unassigned global store", async () => {
  const f = fixture(BOX, false);
  const operation = { id: "enable-new", machineId: BOX, expectedEpoch: null, kind: "enable-capture", args: { storeKey: "global" } };
  const result = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(result.status, result.stderr).toBe(0);
  expect(f.db.prepare("SELECT store_key,capture_enabled FROM roam_meta").get()).toEqual({ store_key: "global", capture_enabled: 1 });
  expect(f.db.prepare("SELECT entity,row_key FROM roam_changes").all()).toEqual([{ entity: "global_memory", row_key: "memory-a" }]);
}, 5000);

it("the packaged agent refuses a mismatched local machine before journal or capture", async () => {
  const f = fixture(HUB);
  const operation = { id: "enable-2", machineId: BOX, expectedEpoch: null, kind: "enable-capture", args: { storeKey: "global" } };
  const result = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(result.status).toBe(1);
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
  expect(existsSync(join(f.root, "roam", "journal.db"))).toBe(false);
}, 5000);

it("the packaged agent rejects malformed JSON without opening its journal", async () => {
  const f = fixture();
  const result = await f.invoke(["roam", "agent", "{bad"]);
  expect(result.status).toBe(2);
  expect(existsSync(join(f.root, "roam", "journal.db"))).toBe(false);
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
}, 5000);
