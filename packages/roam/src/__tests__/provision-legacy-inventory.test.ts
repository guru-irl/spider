import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, renameSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileFunction } from "node:vm";
import { migrate, openDb } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as coreClient from "../../../herdr/src/client/hc";
import * as liveness from "../../../herdr/src/client/liveness";
import { MessageStore } from "../../../subagents/src/message-store";
import * as bootstrap from "../bootstrap-script";
import { DEFAULT_LIMITS } from "../contracts";
import { openJournal } from "../journal";
import { inspectLegacyPairServices, openLegacyJournalSnapshot } from "../legacy-pair-upgrade";
import { inspectLegacyUpgrade } from "../legacy-upgrade";
import { provision } from "../provision";
import { provisionDisposition, type ProvisionPorts } from "../provision-contracts";
import { createTransport } from "../transport";
import { bootstrapPeer, healthyInventory, inventoryEnvelope, shippedLegacyPairScript } from "./bootstrap-fixture";
import { observeSqlite } from "../../../db-core/src/__tests__/fixtures/sqlite-lock-observer";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const pairReply = (value: string) => ({ version: 1, kind: "legacy-pair", value });
const readyPair = pairReply("legacy-upgrade-ready");
const heldPair = pairReply("legacy-upgrade-unverified");
const journalProofHold = pairReply("legacy-upgrade-unverified-journal-proof");
const journalChangedHold = pairReply("legacy-upgrade-unverified-journal-changed-during-probe");
const storeIdentityHold = pairReply("legacy-upgrade-unverified-catalog-store-identity");
const storeChangedHold = pairReply("legacy-upgrade-unverified-catalog-store-changed-during-probe");
const artifactProofHold = pairReply("legacy-upgrade-unverified-artifact-proof");

// Run the emitted helper with real paths and SQLite. Supply the service reply
// in process and schedule activity between the two observations, not by time.
const loadBuiltin = createRequire(import.meta.url);
const runPairInventory = compileFunction(stripTypeScriptTypes(`
  const inspect = inspectPairEvidence;
  inspectPairEvidence = (root, home) => { onPass(); return inspect(root, home, limits); };
  ${bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT.replace(/^import (\{.*\}) from ("node:[^"]+");$/gm,
    (_match, bindings: string, specifier: string) => `const ${bindings.replaceAll(" as ", ": ")} = load(${specifier});`).replace(/^export /gm, "")}
`), ["load", "process", "onPass", "limits", "performance"]);

function fixture() {
  const scratch = resolve(".spider/scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "legacy-pair-bootstrap-")); roots.push(root);
  const home = join(root, "home"), globalRoot = join(home, "spider"), bin = join(home, "bin");
  for (const dir of [home, globalRoot, bin]) mkdirSync(dir, { mode: 0o700 });
  const systemctl = join(bin, "systemctl");
  writeFileSync(systemctl, `#!/bin/sh
if [ "$FIXTURE_MANAGER" = unavailable ]; then exit 1; fi
if [ "$FIXTURE_MANAGER" = active ] && [ "$2" = list-units ]; then
  printf '%s\\n' 'spider-pair-pair-1-host.service loaded active running old pair'
fi
if [ "$FIXTURE_MANAGER" = failed ] && [ "$2" = list-units ]; then
  printf '%s\\n' '● spider-pair-pair-1-host.service loaded failed failed old pair'
fi
if [ "$2" = list-unit-files ]; then
  case "$FIXTURE_MANAGER" in
    empty) exit 1 ;;
    file) printf '%s\\n' 'spider-pair-pair-1-host.service enabled enabled' ;;
    bad-output) printf '%s\\n' 'unexpected output'; exit 1 ;;
    error) exit 2 ;;
    stderr) printf '%s\\n' 'manager error' >&2; exit 1 ;;
  esac
fi
`, { mode: 0o700 });
  function write(relative: string, value: string): string {
    const file = join(home, relative); mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, value, { mode: 0o600 }); return file;
  }
  function inspect(manager = "ready", source = bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT, node = process.execPath) {
    const result = spawnSync(node, ["--input-type=module-typescript", "-e", source], {
      input: JSON.stringify({ home, globalRoot }), encoding: "utf8", timeout: 5000, maxBuffer: 8192,
      cwd: home, env: { HOME: home, PATH: bin, TMPDIR: root, FIXTURE_MANAGER: manager, VITEST: "true", SPIDER_TEST_FIXTURE_CHECKOUT: resolve(".") },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(root);
    expect(result.stdout).not.toContain("fixture-secret");
    return JSON.parse(result.stdout);
  }
  function inspectInProcess({ change, afterStat, beforeSqliteRead, duringServiceProbe, onScratchDirectory, mapStat, limits, now = () => performance.now() }: {
    change?: () => void; afterStat?: string; beforeSqliteRead?: true | string | ((db: DatabaseSync, sql: string) => boolean);
    duringServiceProbe?: true; onScratchDirectory?: () => void;
    mapStat?: (file: string, stat: BigIntStats) => void;
    now?: () => number; limits?: { operations?: number; actions?: number; decodedBytes?: number; milliseconds?: number };
  } = {}) {
    let passes = 0, changed = false, reply = "", fixtureError: unknown;
    const onExit: Array<() => void> = [];
    function applyChange() {
      if (!change || changed) return;
      changed = true;
      try { change(); } catch (error) { fixtureError = error; throw error; }
    }
    const load = (name: string) => {
      const actual = loadBuiltin(name);
      if (name === "node:fs") return { ...actual, readFileSync: (file: string | number, options?: unknown) => file === 0
        ? JSON.stringify({ home, globalRoot }) : actual.readFileSync(file, options),
        mkdtempSync: (...args: Parameters<typeof mkdtempSync>) => { onScratchDirectory?.(); return actual.mkdtempSync(...args); },
        lstatSync: (file: string, options?: unknown) => {
          const stat = actual.lstatSync(file, options);
          if (file === afterStat) applyChange();
          if (typeof stat.ino === "bigint") mapStat?.(file, stat);
          return stat;
        } };
      if (name === "node:os") return { ...actual, homedir: () => home, tmpdir: () => root };
      if (name === "node:sqlite" && beforeSqliteRead) return { ...actual, DatabaseSync: class extends DatabaseSync {
        override prepare(sql: string) {
          if (typeof beforeSqliteRead === "function" ? beforeSqliteRead(this, sql) :
              beforeSqliteRead === true || this.location() === beforeSqliteRead) applyChange();
          return super.prepare(sql);
        }
      } };
      if (name === "node:child_process") return { ...actual, spawnSync: (file: string) => {
        if (file !== "systemctl") throw new Error("Unexpected inventory command");
        if (duringServiceProbe) applyChange();
        return { status: 0, stdout: "", stderr: "" };
      } };
      return actual;
    };
    const betweenPasses = !afterStat && !beforeSqliteRead && !duringServiceProbe;
    const mode = process.umask();
    try {
      runPairInventory(load, { env: process.env, getuid: process.getuid, platform: process.platform, execPath: process.execPath,
        umask: process.umask.bind(process), once: (event: string, cleanup: () => void) => {
          if (event !== "exit") throw new Error("Unexpected inventory process event");
          onExit.push(cleanup);
        }, stdout: { write: (value: string) => { reply += value; } } }, () => {
        if (++passes === 2 && betweenPasses) applyChange();
      }, limits, { now });
    } finally {
      process.umask(mode);
      for (const cleanup of onExit) cleanup();
    }
    if (fixtureError) throw fixtureError;
    // For holder-close tests, reading the source itself is part of the proof.
    // If the helper never reads that path, the expected hold will not match.
    if (change && typeof beforeSqliteRead !== "string") expect(changed).toBe(true);
    if (change && betweenPasses) expect(passes).toBe(2);
    expect(reply).not.toContain(root);
    expect(reply).not.toContain("fixture-secret");
    return JSON.parse(reply);
  }
  return { root, home, globalRoot, write, inspect, inspectInProcess };
}

async function expectProvisionHold(f: ReturnType<typeof fixture>, reply: unknown, reason: string) {
  const peer = bootstrapPeer, home = "/home/fixture", core = { local: "fixture-local", remote: "fixture-remote" };
  const inv = healthyInventory();
  const releaseFile = f.write("source/release.tgz", "fixture release"), operationId = "inventory-attempt";
  const releaseHash = createHash("sha256").update(readFileSync(releaseFile)).digest("hex");
  const journal = openJournal(join(f.root, "hub-journal.db"));
  const unexpected = vi.fn((): never => { throw new Error("Unexpected provision effect"); });
  const confirmed = vi.fn(async () => false);
  const pairInputs: unknown[] = [];
  vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
  vi.spyOn(coreClient, "invokeCli").mockImplementation(async (_binary, [command]) => {
    if (command === "server") return { version: "0.1.16", core: { id: core.local } };
    if (command === "machine") return { machines: [{ name: peer.alias, id: core.remote }] };
    return unexpected();
  });
  vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, argv, _env, call) => {
    if (argv.includes(bootstrap.BOOTSTRAP_SCRIPT)) return Buffer.from(JSON.stringify(inventoryEnvelope(inv)));
    if (!argv.includes(bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT)) return unexpected();
    pairInputs.push(JSON.parse(call.stdin!.toString()));
    return Buffer.from(JSON.stringify(reply));
  });
  const ports: ProvisionPorts = {
    transport: createTransport({ binary: "/fixture/hc", env: { HC_SOCKET: join(f.root, "fixture.sock") }, enrolled: [peer] }),
    journal, limits: DEFAULT_LIMITS, hubMachineId: "00000000-0000-4000-8000-000000000002",
    source: { agentRoot: dirname(releaseFile), releaseFile, piProviders: [] },
    release: { pi: "1.2.0", intercom: "spider-owned", spiderSha256: releaseHash, nodeRange: "^22.23.4 || ^26.4.0" },
    destination: { home, agentDir: `${home}/.pi/agent`, npmPrefix: `${home}/.local`, supervisor: `${home}/.local/bin/supervisor` },
    withPeerLock: async (_machineId, work) => work(),
    confirm: confirmed, present: unexpected, report: unexpected, verifyPeer: unexpected, resources: unexpected, bootId: unexpected,
    persistPeer: unexpected, permissionTightening: unexpected, setParticipation: unexpected, assertCorePinReplaceIdle: unexpected,
    bootstrap: { probeAgentDirectory: async () => ({ status: "default", core }),
      previewSettings: async () => ({ fingerprint: "a".repeat(64), changedKeys: [] }), claimIdentity: unexpected },
    transfer: { repairAgentDirectory: unexpected, enroll: unexpected, setEnabled: unexpected, cleanupSecrets: unexpected, installRelease: unexpected,
      installFiles: unexpected, installCredentialFiles: unexpected, auth: unexpected, switchover: unexpected },
  };
  const result = await provision({ operation: { id: operationId, kind: "provision", args: {}, machineId: peer.machineId, expectedEpoch: null },
    peer, selected: [], includeAuth: false, confirmedProviders: [], look: {} }, ports);
  expect(result).toMatchObject({ code: 1, reason, value: null, repairCommand: null });
  expect(result[provisionDisposition]).toBe(reason === "legacy-pair-present" ? "terminal" : "pending");
  expect(pairInputs).toEqual([{ home, globalRoot: peer.globalRoot }]);
  expect(confirmed).not.toHaveBeenCalled();
  expect(unexpected).not.toHaveBeenCalled();
  expect(journal.lookupOperation(operationId)).toBeNull();
  expect(JSON.stringify(result)).not.toContain("fixture-secret");
}

it.each([
  ["legacy-upgrade-blocked", "legacy-pair-present"],
  ["legacy-upgrade-unverified", "legacy-pair-unverified"],
  ["legacy-upgrade-unverified-store-size-limit-256-mib", "legacy-pair-unverified-store-size-limit-256-mib"],
] as const)("keeps the older %s reply readable through provision", async (status, reason) => {
  await expectProvisionHold(fixture(), pairReply(status), reason);
});

it.each([
  ["arbitrary refusal text", { value: "legacy-upgrade-unverified-journal-proof (fixture-secret)" }],
  ["extra fields on ready", { value: "legacy-upgrade-ready", details: "/private/fixture-secret/key" }],
  ["unrecognized sidecar names", { value: "legacy-upgrade-unverified-store-sidecar-changed-during-probe (empty: /private/fixture-secret/store.db-wal)" }],
] as const)("holds without exposing %s from a malformed inventory reply", async (_label, fields) => {
  await expectProvisionHold(fixture(), { version: 1, kind: "legacy-pair", ...fields }, "legacy-pair-unverified");
});

it("the destination inventory starts and returns a refusal for an invalid request", () => {
  const result = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT], {
    input: "null", encoding: "utf8", timeout: 5000, env: {},
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified" });
});

it("the destination inventory fits in one Linux command argument", () => {
  expect(Buffer.byteLength(bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT)).toBeLessThan(128 * 1024);
});

it("remote pair inventory rejects an orphaned pair unit", () => {
  const f = fixture(), content = "[Unit]\nDescription=old pair fixture-secret\n";
  const file = f.write(".config/systemd/user/spider-pair-pair-1-host.service", content);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  expect(readFileSync(file, "utf8")).toBe(content);
});

it("remote pair inventory rejects an orphaned tagged authorization", () => {
  const f = fixture(), content = "ssh-ed25519 fixture-secret spider-intercom:pair-1\n";
  const file = f.write(".ssh/authorized_keys", content);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  expect(readFileSync(file, "utf8")).toBe(content);
});

it("remote pair inventory rejects retained roaming-root material", () => {
  const f = fixture(), content = "fixture-secret";
  const directory = join(f.globalRoot, "roam/intercom/pairs/pair-1");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "key"); writeFileSync(file, content, { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  expect(readFileSync(file, "utf8")).toBe(content);
});

it.each([false, true])("remote pair inventory reads a valid box configuration (old pair mode: %s)", legacy => {
  const f = fixture(), directory = join(f.globalRoot, "roam"); mkdirSync(directory, { mode: 0o700 });
  const machineId = "00000000-0000-4000-8000-000000000002", hubMachineId = "00000000-0000-4000-8000-000000000001";
  writeFileSync(join(directory, "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(join(directory, "config.json"), JSON.stringify({ enabled: false, role: "box", machineId, hubMachineId, coreUnit: "fixture.service",
    ...(legacy ? { intercom: { enabled: true, mode: "peers", machineAlias: "build-box", routes: [] } } : {}) }), { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: legacy ? "legacy-upgrade-blocked" : "legacy-upgrade-ready" });
});

it.each(["pending", "historical", "malformed"] as const)("remote pair inventory checks %s enrollment journal evidence", async state => withLiveJournal(async (f, file) => {
  const suffixes = ["", "-wal", "-shm", "-journal"], bytes = () => suffixes.map(suffix => existsSync(file + suffix) ? readFileSync(file + suffix) : null);
  const before = bytes(), reply = f.inspect();
  expect(bytes()).toEqual(before);
  if (state === "malformed") {
    expect(reply).toEqual(journalProofHold);
    await expectProvisionHold(f, reply, "legacy-pair-unverified-journal-proof");
  } else expect(reply).toEqual(pairReply(state === "pending" ? "legacy-upgrade-blocked" : "legacy-upgrade-ready"));
}, journal => recordPairEnrollment(journal, state)));

function recordPairEnrollment(journal: ReturnType<typeof openJournal>, state: "pending" | "historical" | "malformed") {
  const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222", third = "33333333-3333-4333-8333-333333333333";
  const id = state === "malformed" ? "fixture-secret-operation" : "pair-operation", pairId = "pair-fixture", graph = "a".repeat(64);
  journal.begin({ id, machineId: hub, expectedEpoch: null, kind: "intercom-enrollment", args: { graphDigest: graph } });
  journal.record(id, "intercom-peer-consent", state === "malformed" ? { approved: true, graphDigest: graph, pairs: [pairId], body: "fixture-secret" } :
    { approved: true, graphDigest: graph, actor: "fixture", at: 1, fences: { [pairId]: null }, pairs: [{ pairId, edgeEpoch: "edge-fixture",
      source: { machineId: box, alias: "first.invalid" }, target: { machineId: third, alias: "second.invalid" },
      connector: { tunnelId: "tunnel-fixture", session: "fixture", remotePort: 2222 } }] });
  if (state === "historical") journal.record(id, "done", { code: 0, reason: "intercom-enrolled", operationId: id,
    home: null, epoch: null, repairCommand: null, value: { pairs: [pairId] } });
}

function openWalHolder(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA synchronous=OFF; PRAGMA wal_autocheckpoint=0");
    db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    return db;
  } catch (error) { db.close(); throw error; }
}

function withWalHolder<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = openWalHolder(file);
  try { return run(db); } finally { if (db.isOpen) db.close(); }
}

function withLiveJournal<T>(run: (f: ReturnType<typeof fixture>, file: string, writer: DatabaseSync) => T,
  seed?: (journal: ReturnType<typeof openJournal>) => void): T {
  const f = fixture(), file = join(f.globalRoot, "roam", "journal.db"), journal = openJournal(file);
  seed?.(journal);
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA synchronous=OFF; PRAGMA wal_autocheckpoint=0; CREATE TABLE ordinary (value INTEGER); INSERT INTO ordinary VALUES (1)");
    return run(f, file, writer);
  } finally { writer.close(); }
}

const legacyBootstrapNode = process.env.SPIDER_TEST_LEGACY_BOOTSTRAP_NODE;
it.runIf(process.platform === "linux" && !!legacyBootstrapNode)(
  "shipped pair inventory preserves SQLite locks above 64 MiB (Linux CI with SPIDER_TEST_LEGACY_BOOTSTRAP_NODE only)",
  async () => {
    const f = fixture(), source = await shippedLegacyPairScript(f.root);
    const file = join(f.globalRoot, "roam", "journal.db"), journal = openJournal(file);
    const oldCap = 64 * 1024 * 1024, pad = oldCap + 4096;
    const setup = new DatabaseSync(file);
    try {
      // Put one unrelated blob directly in the main fixture file. Do not write
      // another 64 MiB to a WAL or wait for disk flushes during fixture setup.
      setup.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; CREATE TABLE padding (bytes BLOB); CREATE TABLE ordinary (value INTEGER)");
      setup.prepare("INSERT INTO padding VALUES (zeroblob(?))").run(pad);
      setup.exec("PRAGMA journal_mode=WAL");
    } finally { setup.close(); }
    expect(lstatSync(file).size).toBeGreaterThan(oldCap);
    // The pre-upgrade bootstrap used this same 64 MiB snapshot guard.
    expect(() => openLegacyJournalSnapshot(f.globalRoot)).toThrow("Unsafe journal evidence");

    function probeInWriteTransaction(value: number, reply: typeof readyPair, committed: readonly number[]) {
      withWalHolder(file, writer => {
        if (value === 1) writer.exec("INSERT INTO ordinary VALUES (0)");
        writer.exec("BEGIN IMMEDIATE");
        writer.prepare("INSERT INTO ordinary VALUES (?)").run(value);
        const before = observeSqlite(process.pid, file);
        expect(before.locks).toEqual(["held", "held"]);
        const files = directoryBindings(dirname(file));
        expect(f.inspect("ready", source, legacyBootstrapNode!)).toEqual(reply);
        // Read kernel evidence before COMMIT or any other SQLite call could take
        // the locks again. The holder, not the helper, owns this transaction.
        expect(observeSqlite(process.pid, file)).toEqual(before);
        expect(directoryBindings(dirname(file))).toEqual(files);
        writer.exec("COMMIT");
        expect(writer.prepare("SELECT value FROM ordinary ORDER BY value").all()).toEqual(committed.map(value => ({ value })));
      });
    }

    probeInWriteTransaction(1, readyPair, [0, 1]);
    recordPairEnrollment(journal, "pending");
    probeInWriteTransaction(2, pairReply("legacy-upgrade-blocked"), [0, 1, 2]);
  },
);

it.each(["between observations", "after the first journal read"])("holds when a pending enrollment commits %s", when => withLiveJournal((f, file, writer) => {
  const id = "new-enrollment", hub = "11111111-1111-4111-8111-111111111111", pairId = "fixture-pair", graph = "a".repeat(64);
  const digest = createHash("sha256").update(JSON.stringify({ args: { graphDigest: graph }, expectedEpoch: null,
    kind: "intercom-enrollment", machineId: hub })).digest("hex");
  const approval = JSON.stringify({ approved: true, actor: "fixture-secret", at: 1, graphDigest: graph, fences: { [pairId]: null }, pairs: [{
    pairId, edgeEpoch: "fixture-edge", source: { machineId: "22222222-2222-4222-8222-222222222222", alias: "first.invalid" },
    target: { machineId: "33333333-3333-4333-8333-333333333333", alias: "second.invalid" },
    connector: { tunnelId: "fixture-tunnel", session: "fixture-session", remotePort: 2222 },
  }] });
  const reply = f.inspectInProcess({
    // The bounded count query comes after the schema read, inside the same read transaction.
    beforeSqliteRead: when === "after the first journal read" ? (db, sql) => db.location() === file && sql.includes("OFFSET 131072") : undefined,
    change: () => {
      writer.exec("BEGIN");
      writer.prepare("INSERT INTO roam_operations(operation_id,kind,machine_id,digest) VALUES (?, 'intercom-enrollment', ?, ?)").run(id, hub, digest);
      writer.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?, 'intercom-peer-consent', ?)").run(id, approval);
      writer.exec("COMMIT");
    },
  });
  expect(reply).toEqual(journalChangedHold);
  expect(f.inspectInProcess()).toEqual(pairReply("legacy-upgrade-blocked"));
}));

it.each(["between observations", "after WAL metadata is read"])("allows an unrelated journal commit %s", when => withLiveJournal((f, file, writer) => {
  const second = new DatabaseSync(file);
  try {
    second.exec("PRAGMA synchronous=OFF; PRAGMA wal_autocheckpoint=0");
    const result = f.inspectInProcess({ afterStat: when === "between observations" ? undefined : `${file}-wal`, change: () => {
      second.exec("BEGIN; INSERT INTO ordinary VALUES (2); COMMIT");
      expect(writer.prepare("SELECT value FROM ordinary WHERE value=2").get()?.value).toBe(2);
    } });
    expect(result).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  } finally { second.close(); }
}));

it.each(["between observations", "after SHM metadata is read"])("allows a WAL reader and SHM timestamp changes %s", when => withLiveJournal((f, file) => {
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    const shm = `${file}-shm`, wal = readFileSync(`${file}-wal`);
    const result = f.inspectInProcess({ afterStat: when === "between observations" ? undefined : shm, change: () => {
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT value FROM ordinary").get()?.value).toBe(1);
      // mmap read marks need not update mtime on every filesystem. Model that
      // timestamp change without changing journal rows or any WAL frame.
      utimesSync(shm, 1, 1);
    } });
    expect(readFileSync(`${file}-wal`)).toEqual(wal);
    expect(result).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  } finally { reader.close(); }
}));

it.each(["symlink", "hard link", "wrong mode", "rollback journal", "orphan WAL", "orphan SHM"])("refuses journal evidence with a %s", kind => {
  const f = fixture(), file = join(f.globalRoot, "roam", "journal.db");
  if (kind === "orphan WAL" || kind === "orphan SHM") f.write(`spider/roam/journal.db-${kind === "orphan WAL" ? "wal" : "shm"}`, "orphan");
  else {
    openJournal(file);
    if (kind === "symlink") { renameSync(file, `${file}.original`); symlinkSync(`${file}.original`, file); }
    if (kind === "hard link") linkSync(file, `${file}.original`);
    if (kind === "wrong mode") chmodSync(file, 0o644);
    if (kind === "rollback journal") f.write("spider/roam/journal.db-journal", "rollback evidence");
  }
  expect(f.inspectInProcess()).toEqual(journalProofHold);
});

it("reads an idle WAL journal above 64 MiB without changing its directory", () => {
  const f = fixture(), directory = join(f.globalRoot, "roam"), file = join(directory, "journal.db");
  openJournal(file);
  const oldCap = 64 * 1024 * 1024;
  const setup = new DatabaseSync(file);
  try {
    setup.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; CREATE TABLE padding (bytes BLOB)");
    setup.prepare("INSERT INTO padding VALUES (zeroblob(?))").run(oldCap);
    setup.exec("PRAGMA journal_mode=WAL");
  } finally { setup.close(); }
  expect(lstatSync(file).size).toBeGreaterThan(oldCap);
  const listing = (path: string) => readdirSync(path, { encoding: "buffer" }).sort(Buffer.compare);
  const before = listing(directory), scratch = listing(f.root);
  expect(before).toEqual([Buffer.from("journal.db")]);
  expect(f.inspectInProcess()).toEqual(readyPair);
  expect(listing(directory)).toEqual(before);
  expect(listing(f.root)).toEqual(scratch);
});

it.each(["open", "commit and close"])("holds when a writer can %s during an idle journal read", action => {
  const f = fixture(), file = join(f.globalRoot, "roam", "journal.db");
  openJournal(file);
  expect(readdirSync(dirname(file))).toEqual(["journal.db"]);
  const scratch = readdirSync(f.root).sort();
  let writer: DatabaseSync | undefined;
  try {
    expect(f.inspectInProcess({ beforeSqliteRead: (_db, sql) => sql.includes("OFFSET 131072"), change: () => {
      writer = openWalHolder(file);
      expect(existsSync(`${file}-wal`)).toBe(true);
      expect(existsSync(`${file}-shm`)).toBe(true);
      if (action === "commit and close") {
        writer.exec("CREATE TABLE ordinary (value INTEGER)");
        writer.close();
        expect(readdirSync(dirname(file))).toEqual(["journal.db"]);
      }
    } })).toEqual(journalChangedHold);
  } finally { if (writer?.isOpen) writer.close(); }
  expect(readdirSync(f.root).sort()).toEqual(scratch);
});

it.each(["WAL", "SHM"])("holds on a closed WAL journal with its %s missing", missing => {
  const f = fixture(), file = join(f.globalRoot, "roam", "journal.db");
  openJournal(file);
  if (missing === "WAL") f.write("spider/roam/journal.db-shm", "");
  if (missing === "SHM") f.write("spider/roam/journal.db-wal", "");
  const entries = () => readdirSync(dirname(file)).sort().map(name => {
    const stat = lstatSync(join(dirname(file), name), { bigint: true });
    return [name, stat.dev, stat.ino, stat.mode];
  });
  const before = entries();
  expect(f.inspectInProcess()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-journal-sidecars-absent" });
  expect(entries()).toEqual(before);
});

it.each(["real metadata", "reused WAL inode"])("holds and names an empty WAL when the journal holder closes before the read (%s)", async scenario => {
  const f = fixture(), directory = join(f.globalRoot, "roam"), file = join(directory, "journal.db");
  openJournal(file);
  const before = readFileSync(file), holder = new DatabaseSync(file);
  try {
    // No outstanding frames: the holder's own last close won't alter the main DB.
    holder.prepare("SELECT 1 FROM roam_operations LIMIT 1").get();
    expect(readdirSync(directory).sort()).toEqual(["journal.db", "journal.db-shm", "journal.db-wal"]);
    const walPath = `${file}-wal`, beforeWal = lstatSync(walPath, { bigint: true });
    expect(beforeWal.size).toBe(0n);
    const reply = f.inspectInProcess({ beforeSqliteRead: true, change: () => {
      expect(process.umask()).toBe(0o077);
      holder.close();
      expect(readdirSync(directory).sort()).toEqual(["journal.db"]);
    }, mapStat: (path, stat) => {
      // A filesystem can reuse the inode and have coarse or missing birth times.
      if (scenario === "reused WAL inode" && path === walPath && !holder.isOpen) {
        stat.ino = beforeWal.ino;
        stat.birthtimeNs = beforeWal.birthtimeNs;
      }
    } });
    expect(reply).toEqual(pairReply("legacy-upgrade-unverified-journal-sidecar-changed-during-probe (empty: journal.db-wal)"));
    await expectProvisionHold(f, reply, "legacy-pair-unverified-journal-sidecar-changed-during-probe (empty: journal.db-wal)");
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(directory).sort()).toEqual(["journal.db", "journal.db-wal"]);
    const wal = lstatSync(`${file}-wal`);
    expect(wal.size).toBe(0);
    expect(wal.mode & 0o7777).toBe(0o600);
    expect(wal.uid).toBe(process.getuid?.());
  } finally { if (holder.isOpen) holder.close(); }
});

it.each([
  ["operations", { operations: 1 }],
  ["actions", { actions: 1 }],
  ["decoded bytes", { decodedBytes: 900 }],
] as const)("holds when relevant journal evidence exceeds the %s budget", (_name, limits) => withLiveJournal(f => {
  expect(f.inspectInProcess()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  expect(f.inspectInProcess({ limits })).toEqual(journalProofHold);
}, journal => {
  for (const id of ["retired-a", "retired-b"]) {
    journal.begin({ id, machineId: "11111111-1111-4111-8111-111111111111", expectedEpoch: null,
      kind: "intercom-enrollment", args: {} });
    journal.record(id, "done", { cancelled: true, note: "é".repeat(100) });
  }
}));

it("holds when the journal proof reaches its deadline", () => withLiveJournal(f => {
  let now = 0;
  expect(f.inspectInProcess({ limits: { milliseconds: 1 }, now: () => now++ })).toEqual(journalProofHold);
}));

it("remote pair inventory reads committed enrollment from a live journal WAL", () => {
  const f = fixture(), directory = join(f.globalRoot, "roam"); mkdirSync(directory, { mode: 0o700 });
  const file = join(directory, "journal.db"), held = openDb(file), hub = "11111111-1111-4111-8111-111111111111";
  try {
    chmodSync(file, 0o600); held.pragma("journal_mode = WAL"); held.exec("CREATE TABLE fixture_wal(value INTEGER)");
    const journal = openJournal(file), graph = "a".repeat(64), pairId = "pair-fixture";
    journal.begin({ id: "pending-wal", machineId: hub, expectedEpoch: null, kind: "intercom-enrollment", args: { graphDigest: graph } });
    journal.record("pending-wal", "intercom-peer-consent", { approved: true, graphDigest: graph, actor: "fixture", at: 1,
      fences: { [pairId]: null }, pairs: [{ pairId, edgeEpoch: "edge-fixture",
        source: { machineId: "22222222-2222-4222-8222-222222222222", alias: "first.invalid" },
        target: { machineId: "33333333-3333-4333-8333-333333333333", alias: "second.invalid" },
        connector: { tunnelId: "tunnel-fixture", session: "fixture", remotePort: 2222 } }] });
    expect(existsSync(`${file}-wal`)).toBe(true); expect(existsSync(`${file}-shm`)).toBe(true);
    const suffixes = ["", "-wal", "-shm"], before = suffixes.map(suffix => readFileSync(file + suffix));
    expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
    expect(suffixes.map(suffix => readFileSync(file + suffix))).toEqual(before);
  } finally { held.close(); }
});

it.each([
  ["matching", false, "legacy-upgrade-ready"],
  ["mismatched", true, "legacy-upgrade-blocked"],
] as const)("remote pair inventory classifies a %s global mailbox route like the local inventory", async (_label, mismatch, expected) => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), machineId = "00000000-0000-4000-8000-000000000001";
  const roam = join(f.globalRoot, "roam"); mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(join(roam, "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId, hubMachineId: machineId, coreUnit: "fixture.service" }), { mode: 0o600 });
  const db = openDb(file);
  try {
    migrate(db, "global", { machineId, globalRoot: f.globalRoot });
    db.prepare("INSERT INTO message_mirror (id,from_session,to_session,kind,body,created_at) VALUES (?,?,?,?,?,?)")
      .run(1, "sender", "recipient", "notify", "fixture-secret", 123);
  } finally { db.close(); }
  chmodSync(file, 0o600);
  const digest = createHash("sha256").update(JSON.stringify([file, 1, "sender", "recipient", "notify", "fixture-secret", 123])).digest("hex");
  const routes = join(f.globalRoot, "intercom-routes"); mkdirSync(routes, { mode: 0o700 });
  const proof = join(routes, `1-${mismatch ? "0".repeat(64) : digest}.json`);
  writeFileSync(proof, JSON.stringify({ kind: "local", messageId: "fixture-message" }), { mode: 0o600 });
  const before = [readFileSync(file), readFileSync(proof)];
  expect((await inspectLegacyUpgrade(f.globalRoot)).status).toBe(expected);
  withWalHolder(file, () => {
    expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: expected });
    expect([readFileSync(file), readFileSync(proof)]).toEqual(before);
  });
});

it.each(["local", "bridge"] as const)("compares a new %s mailbox route against the existing proof", kind => {
  const f = fixture(), file = f.write("spider/spider.db", ""), db = openDb(file);
  try {
    migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000001", globalRoot: f.globalRoot });
    const insert = (id: number, route: "local" | "bridge") => {
      db.prepare("INSERT INTO message_mirror (id,from_session,to_session,kind,body,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, "sender", "recipient", "notify", "fixture-secret", 123);
      const digest = createHash("sha256").update(JSON.stringify([file, id, "sender", "recipient", "notify", "fixture-secret", 123])).digest("hex");
      f.write(`spider/intercom-routes/${id}-${digest}.json`, JSON.stringify({ kind: route, messageId: "fixture-message" }));
    };
    insert(1, "local");
    const result = f.inspectInProcess({ change: () => {
      db.prepare("UPDATE message_mirror SET delivered_at=124,read_at=125 WHERE id=1").run();
      insert(2, kind);
    } });
    // The two observations disagree when a bridge route appears. That is a
    // hold, not proof that the installation can proceed.
    expect(result).toEqual(kind === "local" ? readyPair : pairReply("legacy-upgrade-unverified-artifacts-changed-during-probe"));
  } finally { db.close(); }
});

it.each([
  ["local", "legacy-upgrade-ready"],
  ["bridge", "legacy-upgrade-blocked"],
] as const)("agrees with local inventory on a detached %s receipt from MessageStore", async (kind, status) => {
  const f = fixture();
  f.write("spider/roam/machine.json", JSON.stringify({ machineId: fixtureMachine }));
  f.write("spider/roam/config.json", JSON.stringify({ enabled: false, role: "hub", machineId: fixtureMachine,
    hubMachineId: fixtureMachine, coreUnit: "fixture.service" }));
  const file = seedInventoryStore(f, "spider/spider.db", "global"), db = openDb(file, { checkpointOnClose: false });
  try {
    db.exec("PRAGMA synchronous=OFF; PRAGMA wal_autocheckpoint=0");
    const id = new MessageStore(db).enqueue({ toSession: "recipient", body: "fixture-secret", route: { kind, messageId: "fixture-secret-id" } });
    const routes = join(f.globalRoot, "intercom-routes"), [name] = readdirSync(routes), proof = join(routes, name);
    const before = readFileSync(proof);
    expect(db.prepare("DELETE FROM message_mirror WHERE id=?").run(id).changes).toBe(1);
    const local = await inspectLegacyUpgrade(f.globalRoot);
    expect(local.status).toBe(status);
    if (kind === "local") expect(local.localMailbox).toEqual({ attached: 0, detached: 1 });
    expect(f.inspectInProcess()).toEqual(pairReply(status));
    expect(readFileSync(proof)).toEqual(before);
    expect(db.prepare("SELECT id FROM message_mirror WHERE id=?").get(id)).toBeUndefined();
  } finally { db.close(); }
});

it("remote pair inventory blocks a global route when the mailbox is missing", () => {
  const f = fixture(), routes = join(f.globalRoot, "intercom-routes"); mkdirSync(routes, { mode: 0o700 });
  writeFileSync(join(routes, `1-${"0".repeat(64)}.json`), JSON.stringify({ kind: "local", messageId: "fixture-message" }), { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
});

it.each([false, true])("remote pair inventory checks registered project route ledgers (present: %s)", present => {
  const f = fixture(), workspace = join(f.root, "project"), project = join(workspace, ".spider"), projectDb = join(project, "project.db");
  mkdirSync(project, { recursive: true, mode: 0o700 });
  if (present) { const routes = join(project, "intercom-routes"); mkdirSync(routes, { mode: 0o700 }); writeFileSync(join(routes, "route"), "old route", { mode: 0o600 }); }
  const machineId = "00000000-0000-4000-8000-000000000002", db = openDb(join(f.globalRoot, "spider.db"));
  try { migrate(db, "global", { machineId, globalRoot: f.globalRoot });
    db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run("fixture-project", workspace, projectDb);
  } finally { db.close(); }
  const file = join(f.globalRoot, "spider.db"); chmodSync(file, 0o600);
  const before = readFileSync(file);
  withWalHolder(file, () => {
    expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: present ? "legacy-upgrade-blocked" : "legacy-upgrade-ready" });
    expect(readFileSync(file)).toEqual(before);
  });
});

it.each(["worktree", "repository", "redirect", "replica"] as const)("remote pair inventory checks a %s route ledger", kind => {
  const f = fixture(), workspace = join(f.root, "workspace"), common = join(f.root, "git-common"), redirected = join(f.root, "redirected");
  mkdirSync(workspace, { mode: 0o700 }); mkdirSync(common, { mode: 0o700 }); mkdirSync(redirected, { mode: 0o700 });
  const parent = kind === "worktree" ? join(workspace, ".spider") : kind === "repository" ? join(common, "spider") :
    kind === "redirect" ? redirected : join(f.globalRoot, "roam", "stores");
  const routes = join(parent, "intercom-routes"); mkdirSync(routes, { recursive: true, mode: 0o700 });
  const marker = join(routes, "route"); writeFileSync(marker, "fixture-secret", { mode: 0o600 });
  const file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try { migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000002", globalRoot: f.globalRoot });
    if (kind === "worktree") db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run("repo", "workspace", workspace);
    if (kind === "repository") {
      db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("repo", workspace);
      writeLocal(db, "mapping-redirect", "repo:repo", join(common, "spider", "repo.db"));
    }
    if (kind === "redirect") writeLocal(db, "mapping-redirect", "worktree:repo:workspace", join(redirected, "project.db"));
  } finally { db.close(); }
  chmodSync(file, 0o600);
  const before = readFileSync(file);
  withWalHolder(file, () => {
    expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
    expect(readFileSync(file)).toEqual(before); expect(readFileSync(marker, "utf8")).toBe("fixture-secret");
  });
});

it("verifies a recorded store locator rather than discovering it through Git", () => {
  const f = fixture(), machineId = "00000000-0000-4000-8000-000000000002", key = "repo:fixture";
  const global = openDb(join(f.globalRoot, "spider.db"));
  const directory = join(f.root, "linked"), file = join(directory, "repo.db");
  mkdirSync(directory, { mode: 0o700 });
  const repo = openDb(file);
  try {
    migrate(global, "global", { machineId, globalRoot: f.globalRoot });
    migrate(repo, "repo", { machineId, globalRoot: f.globalRoot });
    repo.prepare("UPDATE roam_meta SET store_key=?").run(key);
    const streamId = repo.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = lstatSync(file, { bigint: true });
    chmodSync(file, 0o600);
    linkVerifiedStore(global, { file, key, storage: "native", dev: String(stat.dev), ino: String(stat.ino), streamId, machineId });
  } finally { repo.close(); global.close(); }
  chmodSync(join(f.globalRoot, "spider.db"), 0o600);
  const routes = join(directory, "intercom-routes");
  mkdirSync(routes, { mode: 0o700 });
  writeFileSync(join(routes, "route"), "fixture-secret", { mode: 0o600 });
  withWalHolder(join(f.globalRoot, "spider.db"), () => {
    withWalHolder(file, () => {
      expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
    });
    renameSync(file, `${file}.original`);
    writeFileSync(file, readFileSync(`${file}.original`), { mode: 0o600 });
    withWalHolder(file, () => {
      expect(f.inspect()).toEqual(storeIdentityHold);
    });
  });
});

const fixtureMachine = "00000000-0000-4000-8000-000000000002";
const alternateAuthority = "00000000-0000-4000-8000-000000000003";
const fixtureStoreKey = "repo:fixture";
const fixtureStream = "00000000-0000-4000-8000-000000000004";

function seedInventoryStore(f: ReturnType<typeof fixture>, relative: string, scope: "global" | "repo"): string {
  const file = f.write(relative, ""), db = openDb(file, { checkpointOnClose: false });
  try {
    db.exec("PRAGMA synchronous=OFF");
    migrate(db, scope, { machineId: fixtureMachine, globalRoot: f.globalRoot });
    if (scope === "repo") db.prepare("UPDATE roam_meta SET store_key=?,stream_id=? WHERE id=1").run(fixtureStoreKey, fixtureStream);
  } finally { db.close(); }
  return file;
}

it.each([
  { scenario: "accepts an absent ledger under a group-writable parent", mode: 0o775, present: false, expected: readyPair },
  { scenario: "accepts an absent ledger under a world-writable parent", mode: 0o777, present: false, expected: readyPair },
  { scenario: "holds on a present ledger under a group-writable parent", mode: 0o775, present: true, expected: artifactProofHold },
])("$scenario", ({ mode, present, expected }) => {
  const f = fixture(), catalog = seedInventoryStore(f, "spider/spider.db", "global");
  const parent = join(f.home, "workspace", ".spider");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, mode);
  if (present) f.write("workspace/.spider/intercom-routes/route", "old route");
  withWalHolder(catalog, db => {
    db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)")
      .run("repo", "workspace", dirname(parent));
    expect(f.inspectInProcess()).toEqual(expected);
  });
});

function inventoryStoreFixture(storage: "native" | "private" = "native") {
  const f = fixture(), catalog = seedInventoryStore(f, "spider/spider.db", "global");
  const store = seedInventoryStore(f, storage === "native" ? "linked/repo.db" :
    `spider/roam/stores/${createHash("sha256").update(fixtureStoreKey).digest("hex")}.db`, "repo");
  const { dev, ino } = lstatSync(store, { bigint: true });
  withWalHolder(catalog, db => db.prepare("INSERT INTO roam_store_links(store_key,file,storage,machine_id,stream_id,dev,ino) VALUES (?,?,?,?,?,?,?)")
    .run(fixtureStoreKey, store, storage, fixtureMachine, fixtureStream, String(dev), String(ino)));
  return { ...f, catalog, store };
}

it.each(["between observations", "after catalog WAL metadata is read"])("allows ordinary catalog and linked-store commits %s without copying", when => {
  const f = inventoryStoreFixture();
  withWalHolder(f.catalog, catalog => withWalHolder(f.store, store => {
    catalog.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
      .run("fixture-project", f.home, join(f.home, ".spider", "project.db"));
    withWalHolder(f.catalog, secondCatalog => withWalHolder(f.store, secondStore => {
      let copies = 0;
      expect(f.inspectInProcess({ afterStat: when === "between observations" ? undefined : `${f.catalog}-wal`,
        onScratchDirectory: () => copies++, change: () => {
          secondCatalog.exec("BEGIN; UPDATE projects SET last_seen_at=2; COMMIT");
          secondStore.exec("BEGIN; UPDATE roam_meta SET hlc_count=7 WHERE id=1; COMMIT");
          expect(catalog.prepare("SELECT last_seen_at FROM projects").get()?.last_seen_at).toBe(2);
          expect(store.prepare("SELECT hlc_count FROM roam_meta WHERE id=1").get()?.hlc_count).toBe(7);
        },
      })).toEqual(readyPair);
      expect(copies).toBe(0);
    }));
  }));
});

it.each(["between observations", "during the service probe"])("holds on a changed linked locator %s", when => {
  const f = inventoryStoreFixture(), replacement = seedInventoryStore(f, "replacement/repo.db", "repo");
  const { dev, ino } = lstatSync(replacement, { bigint: true });
  withWalHolder(f.catalog, catalog => withWalHolder(f.store, () => withWalHolder(replacement, () => {
    const relink = () => catalog.prepare("UPDATE roam_store_links SET file=?,dev=?,ino=? WHERE store_key=?")
      .run(replacement, String(dev), String(ino), fixtureStoreKey);
    expect(f.inspectInProcess({ change: relink, duringServiceProbe: when === "during the service probe" ? true : undefined })).toEqual(storeChangedHold);
    // Both links pass alone. The change, not a malformed replacement, holds.
    expect(f.inspectInProcess()).toEqual(readyPair);
  })));
});

it("holds when the catalog inode changes even with the same rows and identity", () => {
  const f = fixture(), file = seedInventoryStore(f, "spider/spider.db", "global");
  const replacement = join(f.globalRoot, "replacement.db");
  writeFileSync(replacement, readFileSync(file), { mode: 0o600, flag: "wx" });
  expect(lstatSync(replacement).ino).not.toBe(lstatSync(file).ino);
  let next: DatabaseSync | undefined;
  try {
    withWalHolder(file, first => {
      expect(f.inspectInProcess({ change: () => {
        first.close();
        renameSync(replacement, file);
        next = openWalHolder(file);
      } })).toEqual(storeChangedHold);
      expect(f.inspectInProcess()).toEqual(readyPair);
    });
  } finally { next?.close(); }
});

it.each([
  ["key", "store_key", "repo:fixture-secret"],
  ["machine", "machine_id", alternateAuthority],
  ["stream", "stream_id", alternateAuthority],
] as const)("holds on a linked store whose %s differs from the catalog", async (_case, column, wrong) => {
  const f = inventoryStoreFixture();
  const reply = withWalHolder(f.catalog, () => withWalHolder(f.store, store => {
    store.prepare(`UPDATE roam_meta SET ${column}=? WHERE id=1`).run(wrong);
    return f.inspectInProcess();
  }));
  expect(reply).toEqual(storeIdentityHold);
  await expectProvisionHold(f, reply, "legacy-pair-unverified-catalog-store-identity");
});

it("holds when the catalog authority changes without a locator change", () => {
  const f = inventoryStoreFixture();
  withWalHolder(f.catalog, catalog => withWalHolder(f.store, () => {
    expect(f.inspectInProcess({ change: () => catalog.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run(alternateAuthority) })).toEqual(storeChangedHold);
    expect(f.inspectInProcess()).toEqual(readyPair);
  }));
});

function directoryBindings(directory: string) {
  return readdirSync(directory).sort().map(name => {
    const { dev, ino, mode } = lstatSync(join(directory, name), { bigint: true });
    return [name, dev, ino, mode];
  });
}

it.each(["catalog", "store"] as const)("reads an idle %s without creating sidecars there", role => {
  const f = inventoryStoreFixture(), file = f[role], other = f[role === "catalog" ? "store" : "catalog"];
  // A clean last writer removes any sidecars left by fixture setup.
  withWalHolder(file, () => {});
  expect(existsSync(`${file}-wal`)).toBe(false);
  expect(existsSync(`${file}-shm`)).toBe(false);
  const directory = dirname(file), before = directoryBindings(directory);
  withWalHolder(other, () => {
    expect(f.inspectInProcess()).toEqual(readyPair);
    expect(directoryBindings(directory)).toEqual(before);
  });
});

it.each(["catalog", "store"] as const)("holds when the last %s holder closes in the open-to-read window", role => {
  const f = inventoryStoreFixture(), file = f[role], other = f[role === "catalog" ? "store" : "catalog"];
  const bytes = readFileSync(file), suffix = role === "catalog" ? "spider.db-wal" : "linked-store-wal";
  withWalHolder(other, () => withWalHolder(file, holder => {
    expect(f.inspectInProcess({ beforeSqliteRead: file, change: () => {
      expect(process.umask()).toBe(0o077);
      holder.close();
      expect(existsSync(`${file}-wal`)).toBe(false);
      expect(existsSync(`${file}-shm`)).toBe(false);
    } })).toEqual(pairReply(`legacy-upgrade-unverified-store-sidecar-changed-during-probe (empty: ${suffix})`));
    expect(holder.isOpen).toBe(false);
    expect(readFileSync(file)).toEqual(bytes);
    expect(existsSync(`${file}-shm`)).toBe(false);
    const wal = lstatSync(`${file}-wal`);
    expect(wal.size).toBe(0);
    expect(wal.mode & 0o7777).toBe(0o600);
    expect(wal.uid).toBe(process.getuid?.());
  }));
});

it("accepts a catalog and native linked store with mode 0644", () => {
  const f = inventoryStoreFixture();
  chmodSync(f.catalog, 0o644);
  chmodSync(f.store, 0o644);
  withWalHolder(f.catalog, () => withWalHolder(f.store, () => {
    expect(f.inspectInProcess()).toEqual(readyPair);
  }));
});

it("requires mode 0600 for a private linked store", () => {
  const f = inventoryStoreFixture("private");
  withWalHolder(f.catalog, () => withWalHolder(f.store, () => {
    expect(f.inspectInProcess()).toEqual(readyPair);
    chmodSync(f.store, 0o644);
    expect(f.inspectInProcess()).toEqual(storeIdentityHold);
  }));
});

it.each(["writable-by-others", "hard link", "rollback journal"] as const)("holds on a linked store with unsafe SQLite evidence: %s", kind => {
  const f = inventoryStoreFixture();
  withWalHolder(f.catalog, () => withWalHolder(f.store, () => {
    const wal = `${f.store}-wal`;
    if (kind === "writable-by-others") chmodSync(wal, 0o664);
    if (kind === "hard link") linkSync(wal, `${wal}.alias`);
    if (kind === "rollback journal") writeFileSync(`${f.store}-journal`, "unexpected rollback", { mode: 0o600 });
    expect(f.inspectInProcess()).toEqual(storeIdentityHold);
  }));
});

it("remote pair inventory refuses an unavailable mapped repository", () => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try { migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000002", globalRoot: f.globalRoot });
    db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("repo", join(f.root, "missing"));
  } finally { db.close(); }
  chmodSync(file, 0o600);
  withWalHolder(file, () => {
    expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-mapped-repository-unavailable" });
  });
});

it("reads a catalog above the old copy cap without taking a snapshot", () => {
  const f = fixture(), file = seedInventoryStore(f, "spider/spider.db", "global");
  // Extend a valid catalog sparsely. The selected rows and SQLite pages are unchanged.
  const size = 256 * 1024 * 1024 + 4096;
  truncateSync(file, size);
  withWalHolder(file, () => {
    let copies = 0;
    expect(f.inspectInProcess({ onScratchDirectory: () => copies++ })).toEqual(readyPair);
    expect(copies).toBe(0);
    expect(lstatSync(file).size).toBe(size);
  });
});

it("names the 1024 catalog-entry limit", () => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try {
    migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000002", globalRoot: f.globalRoot });
    const insert = db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)");
    db.exec("BEGIN");
    for (let i = 0; i < 1025; i++) insert.run(`project-${i}`, join(f.root, `project-${i}`), join(f.root, `project-${i}`, "project.db"));
    db.exec("COMMIT");
  } finally { db.close(); }
  chmodSync(file, 0o600);
  withWalHolder(file, () => {
    expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-catalog-entry-limit-1024" });
  });
});

it.each([
  ["empty", "legacy-upgrade-ready"],
  ["file", "legacy-upgrade-blocked"],
  ["failed", "legacy-upgrade-blocked"],
  ["bad-output", "legacy-upgrade-unverified-artifact-proof"],
  ["error", "legacy-upgrade-unverified-artifact-proof"],
  ["stderr", "legacy-upgrade-unverified-artifact-proof"],
] as const)("remote pair inventory classifies service-manager output: %s", (manager, value) => {
  expect(fixture().inspect(manager)).toEqual({ version: 1, kind: "legacy-pair", value });
});

it("recognizes the plain failed-service marker", () => {
  expect(inspectLegacyPairServices(() => ({ status: 0, stdout: "* spider-pair-pair-1-host.service loaded failed failed old pair\n", stderr: "" })))
    .toBe("legacy-upgrade-blocked");
});

it.each([
  { status: 0, stdout: "", stderr: "warning" },
  { status: null, stdout: "", stderr: "", signal: "SIGTERM" },
  { status: null, stdout: "", stderr: "", error: new Error("unavailable") },
])("fails closed on ambiguous service manager outcomes", result => {
  expect(inspectLegacyPairServices(() => result)).toBe("legacy-upgrade-unverified");
});

it("remote pair inventory detects a loaded pair service without a unit file", () => {
  const f = fixture();
  expect(f.inspect("active")).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
});

it("remote pair inventory permits unrelated authorized keys and services", () => {
  const f = fixture(), key = f.write(".ssh/authorized_keys", "ssh-ed25519 fixture-secret other-key\n");
  const unit = f.write(".config/systemd/user/unrelated.service", "unrelated fixture-secret\n");
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  expect(readFileSync(key, "utf8")).toBe("ssh-ed25519 fixture-secret other-key\n");
  expect(readFileSync(unit, "utf8")).toBe("unrelated fixture-secret\n");
});

it("remote pair inventory fails closed when host resources cannot be inspected", () => {
  const f = fixture();
  expect(f.inspect("unavailable")).toEqual(artifactProofHold);
});

it("remote pair inventory fails closed on a symlinked authorization file", async () => {
  const f = fixture(), target = f.write("other-key", "fixture-secret\n");
  mkdirSync(join(f.home, ".ssh"), { mode: 0o700 });
  symlinkSync(target, join(f.home, ".ssh/authorized_keys"));
  const reply = f.inspect();
  expect(reply).toEqual(artifactProofHold);
  await expectProvisionHold(f, reply, "legacy-pair-unverified-artifact-proof");
  expect(readFileSync(target, "utf8")).toBe("fixture-secret\n");
});
