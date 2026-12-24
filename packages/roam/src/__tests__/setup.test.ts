import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { migrate, openDb, openDbReadOnly, readRoamMachineRole } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
// @ts-expect-error The shim is an executable JavaScript build helper.
import { extensionShim } from "../../../../scripts/extension-shim.mjs";
import { claimMachineIdentity, loadMachineIdentity } from "@spider/db-core/roam/machine";
import * as hc from "@spider/herdr/client/hc";
import type { CoreIdentity } from "@spider/herdr/contracts";
import { installBoxEnrollment, setBoxRoamingEnabled } from "../enrollment";
import { setupBox, setupHub } from "../setup";

const HUB = "10000000-0000-4000-8000-000000000001", BOX = "10000000-0000-4000-8000-000000000002";
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const scratch = resolve(".spider/scratch"); mkdirSync(scratch, { recursive: true });
  const home = realpathSync(mkdtempSync(join(scratch, "setup-"))); roots.push(home);
  const root = join(home, "spider"), agent = join(home, ".pi", "agent"), binary = join(home, "hc");
  const env = { HOME: home, PI_CODING_AGENT_DIR: agent, XDG_CONFIG_HOME: join(home, "xdg") };
  return { root, home, agent, binary, env, file: (name: string) => join(root, name) };
}
function json(file: string) { return JSON.parse(readFileSync(file, "utf8")); }
function save(file: string, value: unknown) { writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); }
function assertDb(file: string, machineId: string) {
  const db = openDbReadOnly(file)!;
  try {
    expect(db.pragma("user_version")).toBe(15);
    expect(db.prepare("SELECT machine_id, store_key, capture_enabled FROM roam_meta").all()).toEqual([{ machine_id: machineId, store_key: null, capture_enabled: 0 }]);
    expect(db.prepare("SELECT state FROM session_homes").all()).toEqual([]);
  } finally { db.close(); }
}
function dumpDbWithoutRole(file: string, machineId: string) {
  const db = openDb(file, { fileMustExist: true });
  try {
    const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as { type: string; name: string }[];
    const roleStream = `spider-local:machine-role:${JSON.stringify(["local", { version: 1, role: "hub", machineId, hubMachineId: machineId }])}`;
    const tables = schema.filter(entry => entry.type === "table").map(({ name }) => {
      const table = `"${name.replaceAll('"', '""')}"`;
      const rows = name === "roam_cursors"
        ? db.prepare(`SELECT * FROM ${table} WHERE NOT (peer_machine = '' AND peer_stream = ?)`).all(roleStream)
        : db.prepare(`SELECT * FROM ${table}`).all();
      return { name, rows };
    });
    return { version: db.pragma("user_version"), schema, tables };
  } finally { db.close(); }
}
const files = ["roam/machine.json", "roam/config.json", "roam/intercom-v0.json", "herdr/config.json", "spider.db"];

it("creates a disabled hub in a fresh root", async () => {
  const f = fixture();
  const result = await setupHub(f.root, { hc: f.binary }, f.env);
  expect(result).toMatchObject({ code: 0, reason: "setup-complete" });
  const { machineId } = json(f.file("roam/machine.json"));
  expect(result.value).toEqual({ machineId });
  expect(machineId).toMatch(/^[a-f0-9-]{14}4[a-f0-9-]{21}$/);
  expect(json(f.file("roam/config.json"))).toEqual({ machineId, hubMachineId: machineId, enabled: false, role: "hub", peers: [], coreUnit: "launchd" });
  expect(json(f.file("roam/intercom-v0.json"))).toEqual({ version: 1, sendTo: [], acceptFrom: [] });
  expect(json(f.file("herdr/config.json"))).toMatchObject({ mode: "core-only", globalRoot: f.root, agentDirectory: f.agent,
    core: { binary: f.binary, config: join(f.env.XDG_CONFIG_HOME, "herdr-core/config.toml") }, shellRc: join(f.home, ".zshrc") });
  expect(existsSync(f.file("roam/journal.db"))).toBe(false);
  expect(existsSync(f.file("roam/relocate.sock"))).toBe(false);
  for (const name of ["", "roam", "herdr"]) expect(lstatSync(f.file(name)).mode & 0o7777).toBe(0o700);
  for (const name of files) expect(lstatSync(f.file(name)).mode & 0o7777).toBe(0o600);
  assertDb(f.file("spider.db"), machineId);
  const db = openDbReadOnly(f.file("spider.db"))!;
  try { expect(readRoamMachineRole(db, f.root)).toBe("hub"); }
  finally { db.close(); }
  const before = files.map(name => readFileSync(f.file(name)));
  expect(await setupHub(f.root, {}, f.env)).toEqual(result);
  expect(files.map(name => readFileSync(f.file(name)))).toEqual(before);
});

it("verifies nine published direct hub routes without rewriting them", async () => {
  const f = fixture();
  const setup = await setupHub(f.root, { hc: f.binary }, f.env);
  expect(setup).toMatchObject({ code: 0 });
  const peers = Array.from({ length: 9 }, (_, i) => ({
    machineId: `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`, alias: `build-box-${i}`,
    node: "/demo/node", core: "/demo/hc", pi: "/demo/pi", cli: "/demo/cli", globalRoot: "/demo/spider", agentDir: "/demo/agent",
  }));
  const config = f.file("roam/config.json"), routes = f.file("roam/intercom-v0.json");
  save(config, { ...json(config), peers });
  const valid = { version: 1, sendTo: peers, acceptFrom: [] };
  writeFileSync(routes, JSON.stringify(valid).padEnd(65_536), { mode: 0o600 });
  const bytes = () => files.map(name => readFileSync(f.file(name)));
  const before = bytes();
  expect(await setupHub(f.root, {}, f.env)).toEqual(setup);
  expect(bytes()).toEqual(before);
  writeFileSync(routes, JSON.stringify(valid).padEnd(65_537), { mode: 0o600 });
  expect(await setupHub(f.root, {}, f.env)).toMatchObject({ code: 1, reason: "setup-file-unsafe" });
  for (const invalid of [
    { ...valid, sendTo: [...peers.slice(0, 8), { ...peers[8], cli: "/demo/other-cli" }] },
    { ...valid, acceptFrom: [{ alias: peers[0].alias, machineId: peers[0].machineId }] },
    { ...valid, version: 2, sendTo: peers.slice(0, 8) },
  ]) {
    save(routes, invalid);
    const conflictingBytes = bytes();
    expect(await setupHub(f.root, {}, f.env)).toMatchObject({ code: 1, reason: "setup-state-conflict" });
    expect(bytes()).toEqual(conflictingBytes);
  }
});

it("uses the same UUID after interruption with a schema-0 postinstall DB", async () => {
  const f = fixture(), machineId = loadMachineIdentity(f.root);
  writeFileSync(f.file("spider.db"), "", { mode: 0o600 });
  openDb(f.file("spider.db")).close();
  const identity = readFileSync(f.file("roam/machine.json"));
  expect(await setupHub(f.root, { hc: f.binary }, f.env)).toMatchObject({ code: 0, value: { machineId } });
  expect(readFileSync(f.file("roam/machine.json"))).toEqual(identity);
  assertDb(f.file("spider.db"), machineId);
});

it("asks for hc when no Herdr config exists", async () => {
  const f = fixture();
  expect(await setupHub(f.root, {}, f.env)).toMatchObject({ code: 1, reason: "setup-hc-required" });
  expect(existsSync(f.file("roam/machine.json"))).toBe(false);
});

it.each([
  ["old DB", "setup-db-incompatible"],
  ["future DB", "setup-db-incompatible"],
  ["populated schema-0 DB", "setup-db-incompatible"],
  ["unsafe mode", "setup-file-unsafe"],
  ["link", "setup-file-unsafe"],
  ["foreign Herdr config", "setup-herdr-config-mismatch"],
  ["wrong identity", "setup-state-conflict"],
  ["missing published routes", "setup-published-state-missing"],
])("refuses unsafe or conflicting state: %s", async (kind, reason) => {
    const f = fixture(); let sentinel = f.file("spider.db"), identityWasPublished = false;
    if (["old DB", "future DB", "populated schema-0 DB", "unsafe mode", "link"].includes(kind)) {
      mkdirSync(f.root, { mode: 0o700 });
      if (kind === "link") {
        sentinel = join(f.home, "sentinel"); writeFileSync(sentinel, "untouched"); symlinkSync(sentinel, f.file("spider.db"));
      } else {
        writeFileSync(sentinel, "", { mode: 0o600 });
        const db = openDb(sentinel);
        if (kind !== "unsafe mode") db.exec("CREATE TABLE original (value TEXT); INSERT INTO original VALUES ('kept')");
        db.pragma(`user_version = ${kind === "old DB" ? 13 : kind === "future DB" ? 16 : 0}`); db.close();
        if (kind === "unsafe mode") chmodSync(sentinel, 0o664);
      }
    } else if (kind === "foreign Herdr config") {
      mkdirSync(f.file("herdr"), { recursive: true, mode: 0o700 });
      sentinel = f.file("herdr/config.json");
      save(sentinel, { mode: "core-only", enabled: true, core: { binary: f.binary, config: join(f.home, "core.toml") },
        globalRoot: join(f.home, "other"), agentDirectory: f.agent, shellRc: join(f.home, ".zshrc"), machines: [] });
    } else {
      expect(await setupHub(f.root, { hc: f.binary }, f.env)).toMatchObject({ code: 0 }); identityWasPublished = true;
      if (kind === "wrong identity") { sentinel = f.file("roam/machine.json"); save(sentinel, { machineId: BOX }); }
      else unlinkSync(f.file("roam/intercom-v0.json"));
    }
    const before = readFileSync(sentinel), mode = lstatSync(sentinel).mode;
    expect(await setupHub(f.root, { hc: f.binary }, f.env)).toMatchObject({ code: 1, reason });
    expect(readFileSync(sentinel)).toEqual(before);
    expect(lstatSync(sentinel).mode).toBe(mode);
    expect(existsSync(f.file("roam/machine.json"))).toBe(identityWasPublished);
    if (kind === "missing published routes") expect(existsSync(f.file("roam/intercom-v0.json"))).toBe(false);
  });

it("preserves existing Pi settings, machine identity, and a populated 0644 database", async () => {
  const f = fixture(), machineId = loadMachineIdentity(f.root), file = f.file("spider.db");
  writeFileSync(file, "", { mode: 0o600 });
  const db = openDb(file);
  try {
    migrate(db, "global", { globalRoot: f.root, machineId });
    db.prepare("INSERT INTO message_mirror (to_session, body, created_at) VALUES (?, ?, ?)").run("recipient", "keep this mail", 1);
    writeLocal(db, "artifact-sweep", "last", 1);
  } finally { db.close(); }
  chmodSync(file, 0o644);
  const settings = f.file("config.json");
  save(settings, { theme: "dark" });
  chmodSync(settings, 0o644);
  const existing = [file, settings, f.file("roam/machine.json")];
  const modes = () => existing.map(path => lstatSync(path).mode & 0o7777);
  const bytes = () => existing.map(path => readFileSync(path));
  const sidecars = [`${file}-wal`, `${file}-shm`];
  expect(sidecars.map(existsSync)).toEqual([false, false]);
  const before = existing.slice(1).map(path => readFileSync(path));
  const beforeDb = dumpDbWithoutRole(file, machineId);
  expect(await setupHub(f.root, { hc: f.binary }, f.env)).toMatchObject({ code: 0, reason: "setup-complete", value: { machineId } });
  expect(existing.slice(1).map(path => readFileSync(path))).toEqual(before);
  expect(dumpDbWithoutRole(file, machineId)).toEqual(beforeDb);
  const afterSetup = bytes();
  expect(await setupHub(f.root, {}, f.env)).toMatchObject({ code: 0, reason: "setup-complete", value: { machineId } });
  expect(sidecars.map(existsSync)).toEqual([false, false]);
  expect(bytes()).toEqual(afterSetup);
  expect(modes()).toEqual([0o644, 0o644, 0o600]);
});

it.each([
  ["core/one+two=", 1], ["x".repeat(4096), 1], ["", 2], ["x".repeat(4097), 2], ["core\nother", 2],
] as const)("accepts only transport-valid core IDs at box setup: %s", async (coreId, code) => {
  const f = fixture();
  const request = { version: 1, machineId: BOX, hubMachineId: HUB, coreId, agentDir: f.agent };
  expect(await setupBox(f.root, request, { env: f.env })).toMatchObject({ ok: false, code });
});

it("prepares only the claimed box and verifies enabled replay without rewriting it", async () => {
  const f = fixture(), release = join(f.home, "release"), bundle = join(release, "dist", "roam", "cli-main.mjs");
  claimMachineIdentity(f.root, BOX);
  const pin = { binary: f.binary, coreId: "box-core", socket: join(f.home, "box.sock"), sessionNamespace: "box", stateHome: join(f.home, "state"), configHome: f.env.XDG_CONFIG_HOME };
  installBoxEnrollment(f.root, BOX, HUB, "herdr.service", { corePin: pin });
  const observation = { coreId: pin.coreId, socket: pin.socket, sessionNamespace: pin.sessionNamespace } as CoreIdentity;
  const observe = vi.spyOn(hc, "observeCoreIdentity").mockResolvedValue(observation);
  mkdirSync(join(bundle, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(bundle, "", { mode: 0o600 }); save(f.file("roam/active-release.json"), release);
  mkdirSync(join(f.agent, "extensions"), { recursive: true, mode: 0o700 });
  const shim = join(f.agent, "extensions/spider.ts"), rendered = extensionShim(join(release, "dist", "extension.js"));
  writeFileSync(shim, `${rendered}\nconst changed = true;\n`, { mode: 0o600 });
  const request = { version: 1, machineId: BOX, hubMachineId: HUB, coreId: pin.coreId, agentDir: f.agent };
  const options = { env: f.env, bundleUrl: pathToFileURL(bundle) };
  expect(await setupBox(f.root, { ...request, extra: true }, options)).toMatchObject({ ok: false, code: 2 });
  expect(await setupBox(f.root, { ...request, agentDir: "relative" }, options)).toMatchObject({ ok: false, code: 2 });
  for (const wrong of [{ machineId: HUB, hubMachineId: BOX }, { hubMachineId: "10000000-0000-4000-8000-000000000003" },
    { coreId: "different-core" }, { agentDir: join(f.home, "different-agent") }]) {
    expect(await setupBox(f.root, { ...request, ...wrong }, options)).toMatchObject({ ok: false, code: 1 });
  }
  expect(await setupBox(f.root, request, { ...options, bundleUrl: pathToFileURL(join(f.home, "other", "dist", "roam", "cli-main.mjs")) })).toMatchObject({ ok: false, code: 1 });
  expect(await setupBox(f.root, request, options)).toMatchObject({ ok: false, code: 1 });
  expect(existsSync(f.file("spider.db"))).toBe(false);
  writeFileSync(shim, rendered);
  observe.mockResolvedValueOnce({ ...observation, coreId: "replaced-core" } as CoreIdentity);
  expect(await setupBox(f.root, request, options)).toMatchObject({ ok: false, code: 1 });
  expect(existsSync(f.file("spider.db"))).toBe(false);
  const completed = { ok: true, receipt: { version: 1, kind: "v0-setup", machineId: BOX, hubMachineId: HUB, coreId: pin.coreId } };
  expect(await setupBox(f.root, request, options)).toEqual(completed);
  expect(json(f.file("roam/config.json"))).toMatchObject({ enabled: false, machineId: BOX, hubMachineId: HUB });
  expect(json(f.file("roam/intercom-v0.json"))).toEqual({ version: 1, sendTo: [], acceptFrom: [{ machineId: HUB, alias: "mac" }] });
  expect(json(f.file("herdr/config.json"))).toMatchObject({ agentDirectory: f.agent, globalRoot: f.root, shellRc: join(f.home, ".bashrc"),
    core: { binary: pin.binary, config: join(pin.configHome, "herdr-core/config.toml") } });
  assertDb(f.file("spider.db"), BOX);
  const db = openDbReadOnly(f.file("spider.db"))!;
  try {
    // The config alone would report box even without a published record.
    expect(readLocal(db, "machine-role", "local")).toEqual({ version: 1, role: "box", machineId: BOX, hubMachineId: HUB });
  } finally { db.close(); }
  const routeFile = f.file("roam/intercom-v0.json"), validRoute = readFileSync(routeFile);
  const wrongHub = { version: 1, sendTo: [], acceptFrom: [{ machineId: "10000000-0000-4000-8000-000000000003", alias: "mac" }] };
  save(routeFile, wrongHub);
  expect(await setupBox(f.root, request, options)).toMatchObject({ ok: false, code: 1, reason: "setup-state-conflict" });
  expect(json(routeFile)).toEqual(wrongHub);
  writeFileSync(routeFile, validRoute);
  setBoxRoamingEnabled(f.root, BOX, HUB, true);
  const before = files.map(name => [readFileSync(f.file(name)), lstatSync(f.file(name)).ino]);
  expect(await setupBox(f.root, request, options)).toEqual(completed);
  expect(files.map(name => [readFileSync(f.file(name)), lstatSync(f.file(name)).ino])).toEqual(before);
  unlinkSync(f.file("herdr/config.json"));
  expect(await setupBox(f.root, request, options)).toMatchObject({ ok: false, code: 1, reason: "setup-published-state-missing" });
  expect(existsSync(f.file("herdr/config.json"))).toBe(false);
});
