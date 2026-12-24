import { writeLocal } from "@spider/db-core/roam/local-state";
import { verifyStoreLink } from "@spider/db-core/roam/store-links";
import { unexpectedBootstrapProbe } from "./transport-fixture";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { migrate, openDb } from "@spider/db-core";
import { buildRoamFixture as buildRoamEntries } from "../../../../scripts/test-bundle-fixtures.mjs";
import { stageArtifact, transferArtifact } from "../artifacts";
import { DEFAULT_LIMITS, type Peer, type Transport } from "../contracts";
import { openJournal } from "../journal";
import { releaseDigest } from "../ledger-upgrade";

const HUB = "00000000-0000-4000-8000-000000000001";
const BOX = "00000000-0000-4000-8000-000000000002";
const children = new Set<ChildProcessWithoutNullStreams>();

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
  // T4 exception: one compile cache per test file; it changes compile time only and is removed with the build directory.
  const env = { ...process.env, HOME: root, SPIDER_GLOBAL_ROOT: root,
    NODE_COMPILE_CACHE: join(built, "compile-cache"), NODE_DISABLE_COMPILE_CACHE: undefined };
  const invoke = (args: string[], input?: Buffer, override: NodeJS.ProcessEnv = {}) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(built, "roam", "cli.mjs"), ...args], { cwd: root, env: { ...env, ...override } });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    child.once("error", reject);
    child.stdin.on("error", (e) => { if ((e as NodeJS.ErrnoException).code !== "EPIPE") reject(e); });
    child.once("close", (status) => { children.delete(child); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
  return { root, db, invoke };
}

it("binds the private agent entry to the confirmed release", () => {
  const f = fixture(), pkg = join(f.root, "release"), dir = join(pkg, "dist", "roam");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(dir, "cli.mjs"), "entry");
  writeFileSync(join(dir, "cli-main.mjs"), "main");
  const agent = join(dir, "agent-main.mjs");
  writeFileSync(agent, "agent");
  const before = releaseDigest(pkg);
  writeFileSync(agent, "changed agent");
  expect(releaseDigest(pkg)).not.toBe(before);
  rmSync(agent);
  expect(() => releaseDigest(pkg)).toThrow();
});

it("handles the packaged v0 agent without loading the full command bundle", async () => {
  const f = fixture(), marker = join(f.root, "loaded-main"), hook = join(f.root, "track-loader.mjs");
  writeFileSync(hook, `import { registerHooks } from 'node:module';
    import { appendFileSync } from 'node:fs';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.endsWith('cli-main.mjs')) appendFileSync(${JSON.stringify(marker)}, specifier);
      return next(specifier, context);
    }});`);
  const result = await f.invoke(["--global-root", f.root, "roam", "agent", "--v0"], Buffer.from("{}"),
    { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, refusal: { code: "invalid-arguments" } });
  expect(existsSync(marker)).toBe(false);
});

it("keeps packaged v0 data and usage requests scoped to the same roots", async () => {
  const f = fixture();
  const operation = { id: "v0-stores", machineId: BOX, expectedEpoch: null, kind: "stores", args: {} };
  const data = Buffer.from(JSON.stringify({ version: 1, kind: "data", operation }));
  const explicit = await f.invoke(["--global-root", f.root, "roam", "agent", "--v0"], data);
  const implicit = await f.invoke(["roam", "agent", "--v0"], data);
  expect(explicit.status, explicit.stderr).toBe(0);
  expect(implicit.status, implicit.stderr).toBe(0);
  expect(JSON.parse(explicit.stdout)).toEqual(JSON.parse(implicit.stdout));
  expect(JSON.parse(explicit.stdout)).toMatchObject({ ok: true, value: { version: 1, outcome: { code: 1, reason: "roaming-disabled" } } });
  const usage = Buffer.from(JSON.stringify({ version: 1, kind: "usage", mode: "snapshot", source: null, generation: null, through: null, after: null }));
  const boxed = await f.invoke(["--global-root", f.root, "roam", "agent", "--v0"], usage);
  const noRoot = await f.invoke(["roam", "agent", "--v0"], usage);
  expect(JSON.parse(boxed.stdout)).toMatchObject({ ok: true, value: { ok: false, error: "disabled" } });
  expect(JSON.parse(noRoot.stdout)).toMatchObject({ ok: true, value: { ok: false, error: "unauthorized" } });
});

it("keeps v0 argument and input refusals in the packaged CLI", async () => {
  const f = fixture();
  const badRoot = await f.invoke(["--global-root", "relative", "roam", "agent", "--v0"], Buffer.from("{}"));
  expect(badRoot.status).toBe(2);
  expect(badRoot.stderr).toContain("Invalid arguments");
  const extra = await f.invoke(["--global-root", f.root, "roam", "agent", "--v0", "extra"], Buffer.from("{}"));
  expect(extra.status).toBe(2);
  expect(JSON.parse(extra.stdout)).toMatchObject({ ok: false, refusal: { code: "invalid-arguments" } });
  for (const body of [Buffer.from([0xff]), Buffer.alloc(4 * 1024 * 1024 + 1, 32)]) {
    const result = await f.invoke(["--global-root", f.root, "roam", "agent", "--v0"], body);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, refusal: { code: "invalid-arguments" } });
  }
});

// Guards an async helper without a separate child deadline; reintroduced spawnSync fails here.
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
  const detail = first.kind === "exited" ? `child exited ${first.value.status}: ${first.value.stderr}` : "";
  expect(first.kind, detail).toBe("ready");
  if (first.kind !== "ready") throw new Error(detail);
  first.socket.end("G");
  const completed = await result;
  expect(completed.status, completed.stderr).toBe(0);
  expect(JSON.parse(completed.stdout)).toMatchObject({ code: 2 });
  const cacheDir = join(built, "compile-cache");
  const childCache = readFileSync(cacheMarker, "utf8");
  expect(childCache === cacheDir || childCache.startsWith(cacheDir + sep)).toBe(true);
});

it.each([
  ["agent", ["roam", "agent", "{}"]],
  ["artifact receiver", ["roam", "artifact", "receive", "{}"]],
])("the private %s exits successfully after writing a refusal envelope", async (_name, argv) => {
  const f = fixture();
  const result = await f.invoke(argv);
  expect(JSON.parse(result.stdout)).toMatchObject({ code: 2 });
  expect(result.status, result.stderr).toBe(0);
});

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
});

it("the packaged agent receives verified raw batch chunks from the hub", async () => {
  const f = fixture();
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
});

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
});

it("the packaged agent omits a missing mapped store without changing capture", async () => {
  const f = fixture();
  f.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("missing-repo", join(f.root, "missing-checkout"));
  const result = await f.invoke(["roam", "agent", JSON.stringify({ id: "stores-1", machineId: BOX, expectedEpoch: null, kind: "stores", args: {} })]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ code: 0, operationId: "stores-1", value: { stores: ["global"] } });
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
});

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
});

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
});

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
});

it("the packaged agent seeds a newly migrated unassigned global store", async () => {
  const f = fixture(BOX, false);
  const operation = { id: "enable-new", machineId: BOX, expectedEpoch: null, kind: "enable-capture", args: { storeKey: "global" } };
  const result = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(result.status, result.stderr).toBe(0);
  expect(f.db.prepare("SELECT store_key,capture_enabled FROM roam_meta").get()).toEqual({ store_key: "global", capture_enabled: 1 });
  expect(f.db.prepare("SELECT entity,row_key FROM roam_changes").all()).toEqual([{ entity: "global_memory", row_key: "memory-a" }]);
});

it("the packaged agent refuses a mismatched local machine before journal or capture", async () => {
  const f = fixture(HUB);
  const operation = { id: "enable-2", machineId: BOX, expectedEpoch: null, kind: "enable-capture", args: { storeKey: "global" } };
  const result = await f.invoke(["roam", "agent", JSON.stringify(operation)]);
  expect(result.status).toBe(1);
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
  expect(existsSync(join(f.root, "roam", "journal.db"))).toBe(false);
});

it("the packaged agent rejects malformed JSON without opening its journal", async () => {
  const f = fixture();
  const result = await f.invoke(["roam", "agent", "{bad"]);
  expect(result.status).toBe(2);
  expect(existsSync(join(f.root, "roam", "journal.db"))).toBe(false);
  expect(f.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
});
