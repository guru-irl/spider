import { arrivalNotes, bindFreshFixtureCopy, contextRelocateFixture, destination, id, mac, snapshotVisitedBox, source } from "./fixtures/stopped-relocate";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deferred } from "./relocate-fakes";
import { openDb } from "@spider/db-core";
import * as dbCore from "@spider/db-core";
import { readLocal } from "@spider/db-core/roam/local-state";
import { ensurePrivateStoreLink } from "@spider/db-core/roam/repo-map";
import { runSessionAction, runV0Control } from "../relocate/cli";
import { requestV0Services, serveV0Control } from "../relocate/service";
import type { RelocateId, StoppedHome } from "../relocate/types";
import { inspectSession } from "../session-file";
import * as priority from "../relocate/box-departure-priority";
import * as coreRuntime from "../runtime";
import { boxSessionFile } from "../relocate/context-placement";
import { claimIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { createTerminalRegistry } from "@spider/herdr/sessions/registry";
import * as localRuntime from "../relocate/local";

type MoveFixture = Awaited<ReturnType<typeof contextRelocateFixture>>;
const herdrConfig = (f: MoveFixture) => join(f.box.root, "herdr", "config.json");
async function recordLimitedSource(f: MoveFixture, box: boolean, argv = ["--tools", "read"]) {
  const root = join(box ? f.box.root : f.hub.root, "herdr"), file = box ? f.boxTranscript : f.file;
  const cwd = box ? f.arrival : f.cwd, agentDirectory = box ? f.boxAgent : join(f.hub.root, "agent");
  const identity = { pid: process.pid, startIdentity: "context-fixture-process" };
  const lock = await claimIdLock(root, id, identity, async () => ({ kind: "live", startIdentity: identity.startIdentity }), { bootId: localBootId });
  f.onClose(() => lock.release());
  await createProcessPresence(root).record({ ...identity, sessionId: id as any, sessionFile: file, sessionName: null, kind: "top-level", hcAddress: "fixture-terminal" as any });
  await createTerminalRegistry(root).record({
    owner: { sessionId: id, generation: "fixture", sessionFile: file, cwd, name: null,
      terminal: { coreId: "fixture", terminalId: "fixture-terminal", address: "fixture-terminal", socket: join(root, "fixture.sock"), sessionNamespace: "fixture" } } as any,
    recordedAt: 10, coreStartedAt: 1, activityId: "0123456789abcdef0123456789abcdef",
    environment: { agentDirectory, extensionArguments: [] },
    launch: { program: "/fixture/pi", cwd, variables: {}, argv },
  }, identity);
  return () => lock.release();
}

it.each([false, true])("refuses a limited %s source before changing its home", async box => {
  const f = await contextRelocateFixture();
  if (box) expect(await f.relocate()).toMatchObject({ ok: true });
  else await f.runtime.homes.initialize(id, mac);
  const before = await f.runtime.homes.read(id);
  await recordLimitedSource(f, box);
  const result = await f.relocate(box ? mac : destination);
  expect(result).toMatchObject({ ok: false, step: "check", refusal: { code: "unsupported-workspace", message: expect.stringMatching(/tool limits.*nothing was stopped/i) } });
  expect(await f.runtime.homes.read(id)).toEqual(before);
});

it("moves a source whose only launch option is no-approve", async () => {
  const f = await contextRelocateFixture();
  await f.runtime.homes.initialize(id, mac);
  const release = await recordLimitedSource(f, false, ["--no-approve"]);
  f.hooks(async (input, run) => { if (input.kind === "destination") await release(); return run(); });
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running" } } });
});

it.each(["finish", "undo"] as const)("can %s an open move with a limited source", async action => {
  const f = await contextRelocateFixture();
  expect(await f.relocate()).toMatchObject({ ok: true });
  f.hooks(async (input, run) => input.kind === "stop"
    ? { ok: false, refusal: { code: "source-unreachable", message: "Fixture interruption", nextStep: "Retry." } } : run());
  expect(await f.relocate(mac)).toMatchObject({ ok: false, step: "stop-source", home: { state: "moving", machineId: destination } });
  f.hooks(undefined);
  const release = await recordLimitedSource(f, true);
  const create = vi.mocked(localRuntime.createLocalRuntime).getMockImplementation()!;
  vi.mocked(localRuntime.createLocalRuntime).mockImplementation((options, io) => {
    const runtime = create(options, io);
    if (options.config.machineId !== destination) return runtime;
    return { ...runtime, async stop(...args) { await release(); return runtime.stop(...args); } };
  });
  const target = action === "finish" ? mac : destination;
  const result = await f.relocate(target);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { disposition: action === "finish" ? "relocated" : "undone", home: { machineId: target, state: "running" } } });
});
function recordBoxAgent(f: MoveFixture, agentDirectory: string) {
  const file = herdrConfig(f), config = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(`${file}.new`, JSON.stringify({ ...config, agentDirectory }), { mode: 0o600, flag: "wx" });
  renameSync(`${file}.new`, file);
}

it.each([
  { stopped: false, omitEnv: false },
  { stopped: true, omitEnv: false },
  { stopped: false, omitEnv: true },
])("arrives in a sibling enrolled agent (stopped=$stopped, env omitted=$omitEnv)", async ({ stopped, omitEnv }) => {
  const f = await contextRelocateFixture({ stopped, siblingAgent: true });
  if (omitEnv) f.setBoxAgentEnv(undefined);
  expect(f.box.root).toBe(join(f.boxHome, "global"));
  expect(f.boxAgent).toBe(join(f.boxHome, "agent"));
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: {
    home: { machineId: destination, state: stopped ? "stopped" : "running" } } });
  expect(readLocal(f.box.db, "relocate-managed", id)).toMatchObject({ file: f.boxTranscript });
  expect(f.boxTranscript).toBe(join(f.boxAgent, "sessions", "roaming", `${id}.jsonl`));
  expect(await inspectSession(f.boxTranscript, id)).toMatchObject({ cwd: f.arrival });
  expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
});

it("returns from a sibling enrolled agent without moving its local transcript", async () => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination } } });
  const arrived = readFileSync(f.boxTranscript);
  const returned = await f.relocate(mac);
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: mac } } });
  expect(readFileSync(f.boxTranscript)).toEqual(arrived);
  expect(arrivalNotes(f.file)).toHaveLength(2);
});

it("refuses departure when the sibling enrolled agent's transcript chain becomes writable", async () => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true, value: { home: { machineId: destination } } });
  const before = readFileSync(f.boxTranscript), calls = f.calls.length;
  chmodSync(join(f.boxAgent, "sessions"), 0o777);
  const returned = await f.relocate(mac);
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(await f.runtime.homes.read(id)).toEqual(moved.ok && moved.value.home);
  expect(readFileSync(f.boxTranscript)).toEqual(before);
  expect(f.calls.slice(calls).some(({ input }) => input.kind === "stop")).toBe(false);
});

it.each(["missing config", "environment mismatch"] as const)("refuses departure from the enrolled agent with %s", async fault => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  const moved = await f.relocate();
  expect(moved).toMatchObject({ ok: true, value: { home: { machineId: destination } } });
  const before = readFileSync(f.boxTranscript), calls = f.calls.length;
  if (fault === "missing config") unlinkSync(herdrConfig(f));
  else {
    const other = join(f.boxHome, "other-agent");
    mkdirSync(other, { mode: 0o700 });
    f.setBoxAgentEnv(other);
  }
  const returned = await f.relocate(mac);
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(await f.runtime.homes.read(id)).toEqual(moved.ok && moved.value.home);
  expect(readFileSync(f.boxTranscript)).toEqual(before);
  expect(f.calls.slice(calls).some(({ input }) => input.kind === "stop")).toBe(false);
});

it("keeps an install backup in the sibling enrolled agent directory", async () => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  const source = readFileSync(f.file), newline = source.indexOf(10);
  const header = JSON.parse(source.subarray(0, newline).toString());
  const prior = Buffer.concat([Buffer.from(JSON.stringify({ ...header, cwd: f.arrival }) + "\n"), source.subarray(newline + 1)]);
  const directory = join(f.boxAgent, "sessions", "roaming");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(`${f.boxTranscript}.new`, prior, { mode: 0o600, flag: "wx" });
  renameSync(`${f.boxTranscript}.new`, f.boxTranscript);
  const timestamp = "2020-01-01T00:01:00Z";
  appendFileSync(f.file, JSON.stringify({ type: "message", id: "second", parentId: "entry", timestamp,
    message: { role: "user", content: [{ type: "text", text: "new history" }] } }) + "\n");
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: destination } } });
  const backups = readdirSync(directory).filter(name => name.endsWith(".backup"));
  expect(backups).toHaveLength(1);
  expect(readFileSync(join(directory, backups[0]))).toEqual(prior);
  expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
});

it.each(["general profile", "other directory inside root"] as const)("refuses an enrolled agent environment mismatch: %s", async kind => {
  const f = await contextRelocateFixture();
  const other = kind === "general profile" ? join(f.boxHome, ".pi", "agent") : join(f.box.root, "other-agent");
  mkdirSync(other, { recursive: true, mode: 0o700 });
  f.setBoxAgentEnv(other);
  const original = readFileSync(f.file);
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(readdirSync(other)).toEqual([]);
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(f.arrivalExists()).toBe(false);
  expect(readFileSync(f.file)).toEqual(original);
  expect(f.calls.some(({ input }) => input.kind === "stop")).toBe(false);
});

it.each(["dot segment", "symlink", "outside home", "roaming root"] as const)("refuses a noncanonical or unowned enrolled agent path: %s", async kind => {
  const f = await contextRelocateFixture();
  let other: string;
  if (kind === "dot segment") other = `${f.boxAgent}/../agent`;
  else if (kind === "symlink") {
    other = join(f.box.root, "agent-link");
    symlinkSync(f.boxAgent, other);
  } else other = kind === "outside home" ? join(f.hub.root, "agent") : f.box.root;
  recordBoxAgent(f, other);
  f.setBoxAgentEnv(other);
  const original = readFileSync(f.file);
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(f.arrivalExists()).toBe(false);
  expect(readFileSync(f.file)).toEqual(original);
  expect(f.calls.some(({ input }) => input.kind === "stop")).toBe(false);
});

it.each(["missing", "invalid", "unreadable"] as const)("refuses an enrolled agent with %s box config", async kind => {
  const f = await contextRelocateFixture();
  const file = herdrConfig(f);
  if (kind === "missing") unlinkSync(file);
  else if (kind === "unreadable") {
    const read = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
      if (path === file) throw Object.assign(new Error("Fixture read denied"), { code: "EACCES" });
      return Reflect.apply(read, fs, options === undefined ? [path] : [path, options]);
    }) as typeof fs.readFileSync);
  } else {
    writeFileSync(`${file}.new`, "invalid json", { mode: 0o600, flag: "wx" });
    renameSync(`${file}.new`, file);
  }
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.some(({ input }) => input.kind === "stop")).toBe(false);
});

it.each([{ label: "group", mode: 0o770 }, { label: "world", mode: 0o707 }])(
  "refuses an enrolled agent under a $label-writable parent", async ({ mode }) => {
  const f = await contextRelocateFixture();
  const parent = join(f.box.root, "other-parent"), other = join(parent, "agent");
  mkdirSync(other, { recursive: true, mode: 0o700 });
  recordBoxAgent(f, other);
  f.setBoxAgentEnv(other);
  chmodSync(parent, mode);
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(readdirSync(other)).toEqual([]);
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.some(({ input }) => input.kind === "stop")).toBe(false);
});

it("requires exactly mode 0700 on the enrolled agent directory, not its parents", async () => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  chmodSync(f.boxHome, 0o755);
  await f.onBox(async () => {
    expect(boxSessionFile(id, f.target.options)).toBe(f.boxTranscript);
    const sessions = join(f.boxAgent, "sessions"), refuses = (folder: string) =>
      expect(() => boxSessionFile(id, f.target.options)).toThrow(expect.objectContaining({
        code: "destination-not-provisioned", message: expect.stringContaining(`${folder} `) }));
    // Pi creates its session folders with the user's umask. Nobody else can reach them inside a 0700 folder.
    chmodSync(sessions, 0o775);
    expect(boxSessionFile(id, f.target.options)).toBe(f.boxTranscript);
    chmodSync(sessions, 0o777); refuses(sessions); chmodSync(sessions, 0o700);
    chmodSync(f.boxHome, 0o775); refuses(f.boxHome); chmodSync(f.boxHome, 0o755);
    chmodSync(f.boxAgent, 0o755); refuses(f.boxAgent);
  });
});

it("refuses an enrolled agent whose parent has a foreign owner", async () => {
  const f = await contextRelocateFixture();
  const lstat = fs.lstatSync;
  vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = Reflect.apply(lstat, fs, options ? [path, options] : [path]);
    if (path === f.boxAgent && !options?.bigint) stat.uid += 1;
    return stat;
  }) as typeof fs.lstatSync);
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.some(({ input }) => input.kind === "stop")).toBe(false);
});

it.each(["sessions", "roaming"] as const)("refuses an enrolled agent with a writable %s directory", async part => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  const sessions = join(f.boxAgent, "sessions"), roaming = join(sessions, "roaming");
  if (part === "roaming") mkdirSync(roaming, { mode: 0o700 });
  chmodSync(part === "sessions" ? sessions : roaming, 0o707);
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-not-provisioned" } });
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.some(({ input }) => input.kind === "stop")).toBe(false);
});

it("does not install when the enrolled agent changes after destination selection", async () => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  const other = join(f.boxHome, "other-agent");
  mkdirSync(other, { mode: 0o700 });
  f.hooks(async (input, run) => {
    if (input.kind === "stage-transcript") {
      recordBoxAgent(f, other);
      f.setBoxAgentEnv(other);
    }
    return run();
  });
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, home: { state: "moving" }, refusal: { code: "home-conflict" } });
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(readdirSync(other)).toEqual([]);
  expect(f.launches).toEqual([]);
});

it("rechecks the enrolled agent's session directories before installing", async () => {
  const f = await contextRelocateFixture({ siblingAgent: true });
  f.hooks(async (input, run) => {
    if (input.kind === "stage-transcript") chmodSync(join(f.boxAgent, "sessions"), 0o777);
    return run();
  });
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, home: { state: "moving" },
    refusal: { code: "destination-not-provisioned" } });
  expect(existsSync(f.boxTranscript)).toBe(false);
  expect(f.launches).toEqual([]);
});

const hubAlias = "arrival-hub.invalid";
const sessionBody = (bytes: Buffer) => bytes.subarray(bytes.indexOf(10) + 1);
async function continueOnBox(f: Awaited<ReturnType<typeof contextRelocateFixture>>) {
  const parent = await inspectSession(f.boxTranscript, id);
  const timestamp = "2020-01-01T00:01:00Z";
  appendFileSync(f.boxTranscript, JSON.stringify({ type: "message", id: "entry-box", parentId: parent.leaf, timestamp,
    message: { role: "user", content: [{ type: "text", text: "continued on the box" }], timestamp: Date.parse(timestamp) } }) + "\n");
  const continued = await inspectSession(f.boxTranscript, id);
  expect(continued.leaf).toBe("entry-box");
  return continued;
}
async function expectContinuedReturn(f: Awaited<ReturnType<typeof contextRelocateFixture>>, original: Buffer, boxLeaf: string) {
  const notes = arrivalNotes(f.file);
  expect(notes).toHaveLength(2);
  expect(notes[1]).toMatchObject({ parentId: boxLeaf,
    content: `Moved to ${hubAlias} in ${f.cwd}. Only the session and Spider context moved. Workspace files stayed on the previous machine. The destination folder may be empty or contain different files. Open questions do not move with you. Run ask list and post again any question you still need answered.` });
  expect(await inspectSession(f.file, id)).toMatchObject({ leaf: notes[1].id, cwd: f.cwd });
  const bytes = readFileSync(f.file);
  expect(bytes.subarray(0, bytes.indexOf(10))).toEqual(original.subarray(0, original.indexOf(10)));
  const returned = sessionBody(bytes), prefix = sessionBody(original);
  expect(returned.subarray(0, prefix.length)).toEqual(prefix);
  const boxBody = sessionBody(readFileSync(f.boxTranscript));
  expect(returned.subarray(0, boxBody.length)).toEqual(boxBody);
  expect(JSON.parse(returned.subarray(boxBody.length).toString())).toEqual(notes[1]);
}

it("moves a bound non-Git session out and back without a checkout map or bundle", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  const config = f.runtime.options.config;
  config.intercom = { ...config.intercom, machineAlias: hubAlias };
  // The receiving hub catalog is explicit; the ambient catalog may be a box.
  vi.spyOn(dbCore, "readLocalRoamMachineRole").mockReturnValue("box");
  const before = (await f.runtime.homes.read(id))!;
  const original = readFileSync(f.file), sourceLeaf = (await inspectSession(f.file, id)).leaf;
  const originalProject = f.project.raw.name, originalRepo = f.repo.raw.name;
  const hubAuth = join(f.hub.root, "agent", "auth.json"), boxAuth = join(f.boxAgent, "auth.json");
  writeFileSync(hubAuth, '{"fixture":"hub profile"}\n', { mode: 0o600 });
  writeFileSync(boxAuth, '{"fixture":"box profile"}\n', { mode: 0o600 });
  const unrelated = "repo:unrelated";
  ensurePrivateStoreLink(f.hub.db, unrelated, mac);
  ensurePrivateStoreLink(f.box.db, unrelated, destination);
  expect(f.arrivalExists()).toBe(false);
  const outbound = await f.relocate();
  expect(outbound, JSON.stringify(outbound)).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped", epoch: before.epoch + 2 } } });
  const stoppedArrival = await f.target.homes.read(id);
  expect(stoppedArrival?.state).toBe("stopped");
  const [note] = arrivalNotes(f.boxTranscript);
  expect(note).toMatchObject({ parentId: sourceLeaf, details: { sessionId: id, epoch: before.epoch + 2 } });
  expect((await inspectSession(f.boxTranscript, id)).leaf).toBe(note.id);
  expect(f.artifactKinds()).toEqual(["session"]);
  f.withPiStores(true, (project, repo) => {
    expect(project.raw.name).toMatch(/\/roam\/stores\//);
    expect(repo.raw.name).toMatch(/\/roam\/stores\//);
    expect(project.prepare("SELECT task FROM runs WHERE session_id=? AND id='hub-run'").pluck().all(id)).toEqual(["hub task"]);
    expect(repo.prepare("SELECT content FROM memory WHERE uuid='hub-memory'").pluck().get()).toBe("hub memory");
  });
  expect(readdirSync(f.arrival)).toEqual([]);
  f.writeBoxMemory();
  const continued = await continueOnBox(f);
  writeFileSync(join(f.arrival, "box-only.txt"), "keep on the box\n");
  unlinkSync(join(f.box.root, "roam", "move-policy.json"));
  expect(await f.relocate(mac)).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "stopped", epoch: before.epoch + 4 } } });
  const placement = await f.runtime.adapters.ports.locate(mac, id);
  expect(placement).toMatchObject({ ok: true, value: { cwd: f.cwd, file: f.file, historyMachine: mac,
    nativeOrigin: { machineId: mac, folder: { path: f.cwd, ...f.originalFolder }, file: f.file } } });
  const folder = lstatSync(f.cwd, { bigint: true });
  expect({ dev: String(folder.dev), ino: String(folder.ino) }).toEqual(f.originalFolder);
  await expectContinuedReturn(f, original, continued.leaf);
  expect(f.membership(true)).toEqual({ epoch: 4, state: "frozen" });
  f.withPiStores(false, (project, repo) => {
    expect(project.raw.name).toBe(originalProject);
    expect(repo.raw.name).toBe(originalRepo);
    const returnedRepoMemory = repo.prepare("SELECT status,content FROM memory WHERE uuid='box-memory'").get();
    expect(returnedRepoMemory).toEqual({ status: "active", content: "returned memory" });
    expect(project.prepare("SELECT state FROM roam_sessions WHERE session_id='unrelated'").pluck().get()).toBe("active");
    expect(project.prepare("SELECT status FROM runs WHERE id='unrelated-run'").pluck().get()).toBe("running");
  });
  expect(f.launches).toEqual([]);
  expect(readdirSync(f.cwd)).toEqual(["source-only.txt"]);
  expect(readdirSync(f.arrival)).toEqual(["box-only.txt"]);
  expect(readFileSync(hubAuth, "utf8")).toBe('{"fixture":"hub profile"}\n');
  expect(readFileSync(boxAuth, "utf8")).toBe('{"fixture":"box profile"}\n');
  expect(f.calls.filter(({ input }) => input.kind === "data" && input.operation.args.storeKey === unrelated)).toEqual([]);
  for (const replica of [f.hub, f.box]) {
    expect(replica.db.prepare("SELECT * FROM roam_workspace_maps").all()).toEqual([]);
    expect(replica.db.prepare("SELECT * FROM roam_repo_maps").all()).toEqual([]);
  }
});

it("does not commit a stopped arrival whose exact note would exceed the transcript limit", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  const original = (await f.runtime.homes.read(id))!;
  f.config.limits.sessionBytes = readFileSync(f.file).length + 64;
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, step: "install-destination", home: { machineId: mac, state: "moving", epoch: original.epoch + 1 },
    refusal: { code: "install-failed" } });
  expect(arrivalNotes(f.boxTranscript)).toEqual([]);
  expect(f.launches).toEqual([]);
});

it.each(["policy edit", "blocked window", "unavailable install lock"] as const)(
  "finishes a committed arrival despite a post-commit %s", async change => {
    const f = await contextRelocateFixture({ stopped: true });
    const lock = join(f.boxHome, "install.lock");
    const opens = Date.now() + 3_600_000;
    if (change === "blocked window") {
      const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);
      f.approve({ blockedWindows: [{ days: [new Date(opens).getUTCDay()], start: clock(opens), end: clock(opens + 3_600_000), offset: "+00:00" }] });
    }
    let committed = false;
    f.hooks(async (input, run) => {
      if (input.kind === "finalize-arrival" && !committed) {
        expect(await f.runtime.homes.read(id)).toMatchObject({ machineId: destination, state: "stopped", epoch: 4 });
        committed = true;
        if (change === "policy edit") f.approve({ approvedParents: [] });
        if (change === "blocked window") vi.spyOn(Date, "now").mockReturnValue(opens);
        if (change === "unavailable install lock") {
          writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
          f.approve({ installLock: lock });
          unlinkSync(lock);
        }
      }
      return run();
    });
    const result = await f.relocate();
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped", epoch: 4 } } });
    expect(committed).toBe(true);
    expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
    expect(f.launches).toEqual([]);
  },
);

it("keeps a stopped arrival pending when its policy disappears before note publish", async () => {
  const f = await contextRelocateFixture({ stopped: true });
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind === "install") unlinkSync(join(f.box.root, "roam", "move-policy.json"));
    return reply;
  });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, home: { machineId: destination, state: "stopped", epoch: 4 },
    refusal: { code: "destination-policy-missing" } });
  expect(arrivalNotes(f.boxTranscript)).toEqual([]);
  expect(f.launches).toEqual([]);
  const before = f.calls.length;
  expect(await f.relocate(mac)).toMatchObject({ ok: false, step: "check", home: { machineId: destination, state: "stopped", epoch: 4 },
    refusal: { code: "start-pending" } });
  expect(f.calls.slice(before).every(({ input }) => input.kind !== "stop")).toBe(true);
  f.approve();
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped", epoch: 4 } } });
  expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
  expect(f.launches).toEqual([]);
});

it("expires a pending arrival confirmation only when the move clock advances", async ({ onTestFinished }) => {
  const f = await contextRelocateFixture();
  onTestFinished(() => { vi.useRealTimers(); });
  // Move wall timers independently. Disk and socket callbacks still run normally.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const entered = deferred(), release = deferred();
  const pending = { ok: false, refusal: { code: "start-pending", message: "Waiting for Pi", nextStep: "Retry relocate." } };
  const budget = f.config.limits.readyMs;
  let waiting = false, expired = false;
  const clock = f.runtime.options.clock, later = clock.later;
  vi.spyOn(clock, "later").mockImplementation((ms, fn) => later(ms, waiting && ms === budget ? () => { expired = true; fn(); } : fn));
  f.hooks(async (input, run) => {
    if (input.kind === "start") { waiting = true; return pending; }
    if (input.kind === "confirm") {
      entered.resolve();
      await release.promise;
    }
    return run();
  });
  const move = f.relocate();
  try {
    expect(await Promise.race([entered.promise.then(() => "held"), move])).toBe("held");
    await vi.advanceTimersByTimeAsync(budget);
    expect(expired).toBe(false);
    f.advance(budget - 1);
    expect(expired).toBe(false);
    f.advance(1);
    expect(expired).toBe(true);
    expect(await move).toMatchObject({ ...pending, home: { machineId: destination, epoch: 3, state: "running" } });
  } finally { release.resolve(); await move; }
});

it("refuses an enrolled old destination before first home, Stop or folder claims", async () => {
  const f = await contextRelocateFixture();
  f.oldBox();
  expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required",
    nextStep: "Upgrade the destination box to a release that supports context-only moves, then retry." } });
  expect(await f.runtime.homes.read(id)).toBeNull();
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.map(({ input }) => input.kind)).toEqual(["hello"]);
  expect(f.project.prepare("SELECT state FROM roam_sessions WHERE session_id=?").get(id)).toBeUndefined();
});

it("refuses a first move with an unproved project binding", async () => {
  const f = await contextRelocateFixture();
  f.hub.db.prepare("UPDATE session_bindings SET worktree_root=? WHERE session_id=?").run(f.cwd, id);
  expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "source-binding-unproved" } });
  expect(await f.runtime.homes.read(id)).toBeNull();
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls.filter(({ input }) => input.kind === "stop" || input.kind === "destination")).toEqual([]);
});

it("refuses an unregistered native project even when its DB contains the session", async () => {
  const f = await contextRelocateFixture();
  f.hub.db.prepare("DELETE FROM projects WHERE project_key=?").run(f.bound);
  expect(await f.relocate()).toMatchObject({ ok: false, refusal: { code: "source-binding-unproved" } });
  expect(await f.runtime.homes.read(id)).toBeNull();
  expect(f.arrivalExists()).toBe(false);
  expect(f.calls).toEqual([]);
});

it.each(["missing", "replaced", "old source"] as const)("refuses a return before Stop when the original folder is %s", async fault => {
  const f = await contextRelocateFixture({ stopped: true });
  const moved = await f.relocate();
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
  if (fault === "old source") f.oldBox();
  else {
    renameSync(f.cwd, `${f.cwd}-original`);
    if (fault === "replaced") mkdirSync(f.cwd);
  }
  const before = f.calls.length;
  const result = await f.relocate(mac);
  if (fault === "old source") expect(result).toMatchObject({ ok: false, refusal: { code: "source-upgrade-required", nextStep: expect.stringContaining("arrival.invalid") } });
  else expect(result).toMatchObject({ ok: false, refusal: { code: "return-folder-missing", message: expect.stringContaining(f.cwd) } });
  expect(await f.runtime.homes.read(id)).toEqual(moved.ok && moved.value.home);
  expect(f.calls.slice(before).filter(({ input }) => input.kind === "stop" || input.kind === "destination")).toEqual([]);
  expect(existsSync(f.cwd)).toBe(fault !== "missing");
});

function expectCompletedMove(root: string, home: StoppedHome, disposition: "relocated" | "undone") {
  const db = openDb(join(root, "roam", "journal.db"), { fileMustExist: true, checkpointOnClose: false });
  try {
    const result = { moveId: home.moveId, home, disposition };
    const row = db.prepare("SELECT kind,result_json FROM roam_operations WHERE operation_id=?").get(home.moveId) as { kind: string; result_json: string | null };
    expect(row.kind).toBe("relocate-v0");
    expect(row.result_json && JSON.parse(row.result_json)).toEqual({ result });
    const actions = db.prepare("SELECT action,result_json FROM roam_operation_actions WHERE operation_id=? AND action='done'").all(home.moveId) as { action: string; result_json: string }[];
    expect(actions.map(action => ({ action: action.action, result: JSON.parse(action.result_json) }))).toEqual([{ action: "done", result: { result } }]);
    const incomplete = db.prepare("SELECT operation_id FROM roam_operations WHERE result_json IS NULL ORDER BY operation_id").all() as { operation_id: string }[];
    expect(incomplete.map(row => row.operation_id)).not.toContain(home.moveId);
  } finally { db.close(); }
}

function expectCleanArrival(folder: string) {
  for (const name of [".git", ".pi", ".spider", "auth.json"]) expect(existsSync(join(folder, name)), name).toBe(false);
  expect(readdirSync(folder)).toEqual([]);
}

it("returns to the original Mac folder without replacing its Pi settings", async () => {
  const f = await contextRelocateFixture();
  const config = f.runtime.options.config;
  config.intercom = { ...config.intercom, machineAlias: hubAlias };
  const path = ".pi/settings.json";
  mkdirSync(join(f.cwd, ".pi"));
  const originalSettings = join(f.cwd, path), originalTranscript = readFileSync(f.file);
  writeFileSync(originalSettings, "{}\n");
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running", epoch: 3 } } });
  expectCleanArrival(f.arrival);
  mkdirSync(join(f.arrival, ".pi"));
  writeFileSync(join(f.arrival, path), '{"quietStartup":true}\n');
  const continued = await continueOnBox(f);
  const reply = await f.relocate(mac);
  expect(reply).toMatchObject({ ok: true, value: { disposition: "relocated", home: { machineId: mac, state: "running", epoch: 5 } } });
  await expectContinuedReturn(f, originalTranscript, continued.leaf);
  expect(readFileSync(originalSettings, "utf8")).toBe("{}\n");
  for (const name of [".git", ".spider", "auth.json"]) expect(existsSync(join(f.cwd, name)), name).toBe(false);
  expect(readFileSync(join(f.arrival, path), "utf8")).toBe('{"quietStartup":true}\n');
  expect(f.membership(false)).toEqual({ epoch: 5, state: "active" });
  expect(f.launches).toEqual([destination, mac]);
});

describe("visited box", () => {
  let visited: Awaited<ReturnType<typeof snapshotVisitedBox>>;
  let close: (() => void) | undefined;
  afterAll(() => close?.());
  beforeAll(async () => { visited = await snapshotVisitedBox(fn => { close = fn; }); });

  it.each([true, false])("automatically starts without importing an ordinary file edit (existing arrival=%s)", async revisit => {
    const f = await contextRelocateFixture({ baseline: revisit ? visited.home : undefined });
    const ino = revisit ? lstatSync(f.arrival, { bigint: true }).ino : undefined;
    writeFileSync(join(f.cwd, "source-only.txt"), "local edit\n");
    const epoch = revisit ? 7 : 3;
    expect(await f.relocate()).toMatchObject({ ok: true, value: { disposition: "relocated", terminal: "fixture-terminal",
      home: { machineId: destination, epoch, state: "running" } } });
    expect(f.membership(true)).toEqual({ epoch, state: "active" });
    if (revisit) expect(lstatSync(f.arrival, { bigint: true }).ino).toBe(ino);
    expect(f.launches).toEqual([destination]);
    expect(readdirSync(f.arrival)).toEqual([]);
    expect(readFileSync(join(f.cwd, "source-only.txt"), "utf8")).toBe("local edit\n");
  });

  it("refuses a revisit when the required override's fallback name is disallowed", async () => {
    const f = await contextRelocateFixture({ baseline: visited.home });
    const returned = await f.runtime.homes.read(id);
    expect(returned).toMatchObject({ machineId: mac, epoch: 5 });
    f.approve({ requireOverride: [{ hubAnchor: ["bound-context"] }] });
    expect(await f.relocate()).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-name-unsafe" } });
    expect(await f.runtime.homes.read(id)).toEqual(returned);
    expect(f.membership(false)).toEqual({ epoch: 5, state: "active" });
    expect(f.launches).toEqual([]);
  });

  it("set-home publishes a previously visited box's running assignment before activation", async () => {
    const f = await contextRelocateFixture({ baseline: visited.home });
    const assignment = await f.runtime.services.setHome({ sessionId: id, destinationMachine: destination, force: true,
      confirmation: `reassign ${id} to ${destination}; source will not run` });
    expect(assignment, JSON.stringify(assignment)).toMatchObject({ ok: true, value: { machineId: destination, state: "running", epoch: 6 } });
    expect(await f.target.homes.read(id)).toEqual(assignment.ok && assignment.value);
    expect(f.membership(true)).toEqual({ epoch: 6, state: "active" });
    expect(f.launches).toEqual([]);
  });

  const blockedWindows = [
    { days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", offset: "+00:00" },
    { days: [0, 1, 2, 3, 4, 5, 6], start: "23:59", end: "00:00", offset: "+00:00" },
  ];
  const policyFile = (f: Awaited<ReturnType<typeof contextRelocateFixture>>) => join(f.box.root, "roam", "move-policy.json");
  it.each([
    ["required override", "destination-name-unsafe"],
    ["protected folder", "destination-name-unsafe"],
    ["blocked window", "destination-window-blocked"],
    ["raised floor", "destination-space-low"],
    ["missing policy", "destination-policy-missing"],
  ] as const)("allows return but refuses arrival with a %s", async (change, code) => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    if (change === "required override") {
      const repoKey = f.withPiStores(true, (_wt, repo) => repo.prepare("SELECT store_key FROM roam_meta").pluck().get() as string);
      f.approve({ requireOverride: [{ repoKey: repoKey.slice("repo:".length) }] });
    } else if (change === "protected folder") f.approve({ protectedEntries: [f.arrival] });
    else if (change === "blocked window") f.approve({ blockedWindows });
    else if (change === "raised floor") f.approve({ freeBytesFloor: Number.MAX_SAFE_INTEGER });
    else unlinkSync(policyFile(f));
    const returned = await f.relocate(mac);
    expect(returned).toMatchObject({ ok: true, value: { home: { machineId: mac, epoch: 5, state: "running" } } });
    expect(await f.relocate()).toMatchObject({ ok: false, step: "check", refusal: { code } });
    expect(await f.runtime.homes.read(id)).toEqual(returned.ok && returned.value.home);
    expect(f.launches).toEqual([mac]);
  });

  it.each(["finish", "undo"] as const)("can %s an in-flight return after the box approves a new policy", async action => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    f.hooks(async (input, run) => input.kind === "capture"
      ? { ok: false, refusal: { code: "transfer-failed", message: "Capture interrupted", nextStep: "Retry relocate." } }
      : run());
    expect(await f.relocate(mac)).toMatchObject({ ok: false, step: "pull-source", home: { machineId: destination, epoch: 4, state: "moving" } });
    f.approve({ protectedEntries: [f.arrival], blockedWindows });
    f.hooks(undefined);
    const target = action === "finish" ? mac : destination;
    expect(await f.relocate(target)).toMatchObject({ ok: true, value: { disposition: action === "finish" ? "relocated" : "undone",
      home: { machineId: target, epoch: 5, state: "running" } } });
    expect(f.launches).toEqual([target]);
  });

  it("won't leave a box below the 2 GiB floor on its roaming filesystem", async () => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    const current = await f.target.homes.read(id);
    const request = { version: 1, kind: "source", hubMachineId: mac,
      moveId: "v0-00000000-0000-4000-8000-000000000003", source: current };
    const statfs = fs.statfsSync;
    let freeBytes = 2n * 1024n ** 3n - 1n;
    vi.spyOn(fs, "statfsSync").mockImplementation(((path: string, options?: { bigint?: boolean }) =>
      path === f.box.root && options?.bigint ? { bavail: freeBytes, bsize: 1n } : statfs(path)) as typeof statfs);
    expect(await f.boxCall(request)).toMatchObject({ ok: false, refusal: { code: "source-space-low" } });
    freeBytes++;
    expect(await f.boxCall(request)).toMatchObject({ ok: true });
  });

  it.each(["folder", "transcript"] as const)("still proves the source %s when there is no policy file", async changed => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    unlinkSync(policyFile(f));
    if (changed === "folder") {
      renameSync(f.arrival, `${f.arrival}-original`);
      mkdirSync(f.arrival, { mode: 0o700 });
    } else unlinkSync(f.boxTranscript);
    const home = await f.runtime.homes.read(id);
    expect(await f.relocate(mac)).toMatchObject({ ok: false, step: "check", refusal: { code: "home-conflict" } });
    expect(await f.runtime.homes.read(id)).toEqual(home);
    expect(f.launches).toEqual([]);
  });

  it("refuses to stop a return if the selected box transcript was replaced", async () => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    const bytes = readFileSync(f.boxTranscript);
    f.hooks(async (input, run) => {
      if (input.kind === "stop") {
        renameSync(f.boxTranscript, `${f.boxTranscript}.original`);
        writeFileSync(f.boxTranscript, bytes, { mode: 0o600, flag: "wx" });
      }
      return run();
    });
    expect(await f.relocate(mac)).toMatchObject({ ok: false, step: "stop-source", home: { machineId: destination, epoch: 4, state: "moving" },
      refusal: { code: "home-conflict", message: "The box's source folder or transcript no longer matches the move decision." } });
    expect(f.membership(true)).toEqual({ epoch: 3, state: "active" });
    expect(f.launches).toEqual([]);
  });

  it("reports missing ionice and still runs the departure in the one-shot agent", async () => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    const file = join(f.box.root, "spider.db");
    await f.box.db.raw.backup(file);
    bindFreshFixtureCopy(file);
    writeFileSync(join(f.box.root, "roam", "config.json"), JSON.stringify({ ...f.config, role: "box", machineId: destination, peers: [] }),
      { mode: 0o600, flag: "wx" });
    const lowerPriority = vi.spyOn(priority, "lowerBoxDeparturePriority").mockReturnValue("ionice-missing");
    const open = coreRuntime.openLocalCore;
    vi.spyOn(coreRuntime, "openLocalCore").mockImplementation(root => {
      expect(lowerPriority).toHaveBeenCalledOnce();
      return open(root);
    });
    const moveId = "v0-00000000-0000-4000-8000-000000000005";
    expect(await f.runBoxAgent({ version: 1, kind: "source", hubMachineId: mac, moveId, source: await f.target.homes.read(id) }))
      .toMatchObject({ ok: true, value: { placement: { file: f.boxTranscript, cwd: f.arrival } } });
    expect(readFileSync(join(f.box.root, "roam", "leave-events.log"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line)))
      .toEqual([{ at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), sessionId: id, moveId,
        event: "priority-degraded", priorityIssue: "ionice-missing" }]);
  });

  it.skipIf(process.platform !== "linux")("leaves under a held install lock and logs one line per leave step", async () => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    const lockPath = join(f.boxHome, "install.lock");
    writeFileSync(lockPath, "", { mode: 0o600 });
    f.approve({ installLock: lockPath });
    const owner = spawn("/usr/bin/flock", ["--no-fork", "-n", lockPath, "/bin/sh", "-c", "printf 'locked\\n'; read -r line || :"],
      { stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(owner, "close");
    const lines = createInterface({ input: owner.stdout });
    f.onClose(async () => { lines.close(); owner.stdin.end(); await exited; });
    expect(await Promise.race([once(lines, "line"), exited])).toEqual(["locked"]);
    const log = join(f.box.root, "roam", "leave-events.log");
    const moveId = "v0-00000000-0000-4000-8000-000000000004";
    const entry = (moveId: string) => ({ at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), sessionId: id, moveId,
      event: "install-lock-held", lockPath });
    const readLog = () => readFileSync(log, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    expect(await f.boxCall({ version: 1, kind: "source", hubMachineId: mac, moveId, source: await f.target.homes.read(id) }))
      .toMatchObject({ ok: true });
    expect(readLog()).toEqual([entry(moveId)]);
    expect(lstatSync(log).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(f.box.root, "roam")).mode & 0o777).toBe(0o700);
    f.writeBoxMemory();
    const returned = await f.relocate(mac);
    expect(returned).toMatchObject({ ok: true, value: { home: { machineId: mac, epoch: 5 } } });
    if (!returned.ok || !returned.value.moveId) throw new Error("Return did not commit");
    const left = f.calls.filter(({ input }) => ["source", "stop", "capture"].includes(input.kind) || input.kind === "data" && input.move);
    expect(left.filter(({ input }) => input.kind === "data").map(({ input }) => input.kind === "data" && input.operation.kind))
      .toEqual(expect.arrayContaining(["inventory", "export", "split", "release-export"]));
    const records = [entry(moveId), ...left.map(() => entry(returned.value.moveId!))];
    expect(readLog()).toEqual(records);
    expect(owner.exitCode).toBeNull();
    expect(await f.relocate()).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-install-locked" } });
    expect(readLog()).toEqual(records);
  });

  it("starts in an unchanged returning folder with a large local package tree", async () => {
    const f = await contextRelocateFixture({ baseline: visited.away });
    const packages = join(f.cwd, ".pi/npm/node_modules");
    mkdirSync(packages, { recursive: true });
    for (let i = 0; i < 3_100; i++) writeFileSync(join(packages, `fixture-package-${i}.txt`), "fixture\n");
    expect(await f.relocate(mac)).toMatchObject({ ok: true, value: { home: { state: "running", machineId: mac, epoch: 5 }, terminal: "fixture-terminal" } });
    expect(f.launches).toEqual([mac]);
    expect(readdirSync(packages)).toHaveLength(3_100);
    expect(readdirSync(f.arrival)).toEqual([]);
  });
});

it.each([false, true])("leaves the arrival empty with tracked Pi settings and a working extension=%s", async changed => {
  const f = await contextRelocateFixture();
  await f.git(f.cwd, "init", "-b", "main");
  mkdirSync(join(f.cwd, ".pi"));
  writeFileSync(join(f.cwd, ".pi/settings.json"), "{}\n");
  await f.git(f.cwd, "add", ".pi/settings.json");
  await f.git(f.cwd, "commit", "-m", "Fixture config");
  await f.git(f.cwd, "config", "core.autocrlf", "false");
  const path = ".pi/extensions/y.ts";
  if (changed) {
    mkdirSync(join(f.cwd, ".pi/extensions"));
    writeFileSync(join(f.cwd, path), "// fixture only\n");
  }
  const gitConfig = readFileSync(join(f.cwd, ".git/config"));
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running" }, terminal: "fixture-terminal" } });
  expect(existsSync(join(f.arrival, changed ? path : ".pi/settings.json"))).toBe(false);
  expectCleanArrival(f.arrival);
  expect(f.launches).toEqual([destination]);
  expect(readFileSync(join(f.cwd, ".git/config"))).toEqual(gitConfig);
  expect(readFileSync(join(f.cwd, ".pi/settings.json"), "utf8")).toBe("{}\n");
  if (changed) expect(readFileSync(join(f.cwd, path), "utf8")).toBe("// fixture only\n");
});

it("completes via the CLI without copying new Pi settings or requiring config review", async () => {
  const f = await contextRelocateFixture();
  const path = ".pi/settings.json";
  mkdirSync(join(f.cwd, ".pi"));
  writeFileSync(join(f.cwd, path), '{"quietStartup":true}\n');
  const server = await serveV0Control(f.hub.root, f.runtime.services);
  f.onClose(() => server.close());
  const client = requestV0Services(f.hub.root);
  const out: string[] = [], err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line), confirmation: async () => null };
  const command = { kind: "relocate", session: id, machine: destination } as const;
  expect(await runV0Control(command, f.config, [{ id, name: null }], client, io, { json: true })).toBe(0);
  const reply = JSON.parse(out.join(""));
  expect(reply).toMatchObject({ ok: true, value: { disposition: "relocated", home: { machineId: destination, state: "running", epoch: 3 },
    terminal: "fixture-terminal" } });
  expect(await f.runtime.homes.read(id)).toEqual(reply.value.home);
  expect(existsSync(join(f.arrival, path))).toBe(false);
  expectCleanArrival(f.arrival);
  expect(f.membership(true)).toEqual({ epoch: 3, state: "active" });
  expect(await f.runtime.stopSession({ operationId: "fixture-stop", sessionId: id, machineId: destination, homeEpoch: 3, mode: "graceful" }))
    .toMatchObject({ outcome: "complete", homeEpoch: 4, homeState: "stopped" });
  const observedAt = f.runtime.options.clock.now();
  expect(await client.sessionStatus({ sessionId: id })).toEqual({ sessionId: id, machineId: destination,
    homeEpoch: 4, homeState: "stopped", status: "stopped", reason: null, observedAt });
  out.length = 0;
  const wall = vi.spyOn(Date, "now").mockReturnValue(observedAt);
  try { expect(await runSessionAction({ kind: "start", session: id }, f.config, f.hub.db, client, io, false)).toBe(0); }
  finally { wall.mockRestore(); }
  expect(out.join("").replace(/^Operation [0-9a-f-]{36}\./, "Operation <id>.")).toBe(
    `Operation <id>. Session ${id}: Running. Home ${destination}, state running, epoch 5. Last observation ${new Date(observedAt).toISOString()} (0 seconds ago).\n`);
  expect(err).toEqual([]);
  expect(await client.sessionStatus({ sessionId: id })).toMatchObject({ status: "running", homeEpoch: 5 });
  expect(f.membership(true)).toEqual({ epoch: 5, state: "active" });
  expect(f.launches).toEqual([destination, destination]);
  expectCleanArrival(f.arrival);
});

it("does not report a copied Pi config hold after a later Stop record", async () => {
  const f = await contextRelocateFixture();
  mkdirSync(join(f.cwd, ".pi"));
  writeFileSync(join(f.cwd, ".pi/settings.json"), "{}\n");
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { state: "running", epoch: 3 } } });
  expectCleanArrival(f.arrival);
  const request = { sessionId: id, machineId: destination, mode: "graceful" } as const;
  expect(await f.runtime.stopSession({ ...request, operationId: "first-stop", homeEpoch: 3 })).toMatchObject({ outcome: "complete", homeEpoch: 4 });
  expect(await f.runtime.stopSession({ ...request, operationId: "second-stop", homeEpoch: 4 })).toMatchObject({ outcome: "complete", homeEpoch: 4 });
  expect(f.stopStore.current(id)).toMatchObject({ action: "stop", committed: { state: "stopped", epoch: 4 } });
  const result = await f.runtime.sessionStatus(id);
  expect(result).toEqual({ sessionId: id, machineId: destination, homeEpoch: 4, homeState: "stopped",
    status: "stopped", reason: null, observedAt: f.runtime.options.clock.now() });
  expect(f.launches).toEqual([destination]);
  expectCleanArrival(f.arrival);
});

it("directs a running move back to its managed source after a publication rollback", async () => {
  const f = await contextRelocateFixture();
  const outbound = await f.relocate();
  expect(outbound).toMatchObject({ ok: true });
  let refused = false;
  f.hooks(async (input, run) => {
    if (input.kind === "home" && !refused && (await f.target.homes.read(id))?.state === "moving") {
      refused = true;
      throw new Error("Lost moving-home reply");
    }
    return run();
  });
  const nextStep = `Run spider roam relocate ${id} arrival.invalid to finish undoing this move, then retry.`;
  const failed = await f.relocate(mac);
  expect(failed).toMatchObject({ ok: false, step: "mark-moving", refusal: {
    code: "sync-failed", message: "The peer home could not be read back.", nextStep,
  } });
  expect(f.membership(true)).toEqual({ epoch: 3, state: "active" });
  expect(await f.relocate(mac)).toMatchObject({ ok: false, step: "check", moveId: null, refusal: { code: "move-in-progress", nextStep } });
  const restored = await f.relocate();
  expect(restored).toMatchObject({ ok: true, value: { disposition: "undone", home: { machineId: destination, epoch: 5, state: "running" } } });
  if (!restored.ok) throw new Error("Expected the managed source to finish the undo");
  expect(f.membership(true)).toEqual({ epoch: 5, state: "active" });
  expect(await f.moveJournal.load(restored.value.moveId!)).toMatchObject({ result: { disposition: "undone", home: restored.value.home } });
});

it("reactivates an undone context move only after restoring the source home", async () => {
  const f = await contextRelocateFixture();
  f.hooks(async (input, run) => input.kind === "install" ? { ok: false, refusal: {
    code: "install-failed", message: "Fixture interrupted install", nextStep: "Undo the move.",
  } } : run());
  expect(await f.relocate()).toMatchObject({ ok: false, step: "install-destination", home: { state: "moving", epoch: 2 } });
  // Undo the interrupted arrival without any permission for a new arrival on the box.
  unlinkSync(join(f.box.root, "roam", "move-policy.json"));
  const compare = f.runtime.homes.compareAndSwap;
  let fenceChecked = false;
  f.runtime.homes.compareAndSwap = async (...args) => {
    if (args[1].machineId === mac && args[1].state === "running") {
      expect(f.membership(false)).toEqual({ epoch: 1, state: "frozen" });
      fenceChecked = true;
    }
    return compare(...args);
  };
  expect(await f.relocate(mac)).toMatchObject({ ok: true, value: { disposition: "undone", home: { machineId: mac, state: "running", epoch: 3 } } });
  expect(fenceChecked).toBe(true);
  expect(f.membership(false)).toEqual({ epoch: 3, state: "active" });
  expect(f.launches).toEqual([mac]);
  expect(arrivalNotes(f.file)).toEqual([]);
  expect(arrivalNotes(f.boxTranscript)).toEqual([]);
});

it.each(["install", "lost commit reply", "undo", "rollback"] as const)("keeps stopped through install, undo, and rollback: %s", async action => {
  const f = await contextRelocateFixture({ stopped: true });
  const original = (await f.runtime.homes.read(id))!;
  f.holdArrivalObservation();
  if (action === "rollback") {
    const read = f.runtime.homes.read;
    f.runtime.homes.read = async sid => {
      const home = await read(sid);
      if (home?.state === "moving") { f.runtime.homes.read = read; throw new Error("Lost local moving-home read-back"); }
      return home;
    };
  }
  if (action === "undo" || action === "lost commit reply") f.faultAtCommit(action === "undo" ? "before" : "after");
  let reply = await f.relocate();
  const machineId = action === "undo" || action === "rollback" ? mac : destination;
  const arrivalEpoch = original.epoch + 2, movingEpoch = original.epoch + 1;
  if (action === "undo") {
    expect(reply).toMatchObject({ ok: false, step: "commit-home", home: { machineId: mac, epoch: movingEpoch, state: "moving" } });
    reply = await f.relocate(mac);
  }
  if (action === "rollback") expect(reply).toMatchObject({ ok: false, step: "mark-moving", home: { machineId, epoch: arrivalEpoch, state: "stopped" } });
  if (action === "lost commit reply") expect(reply).toMatchObject({ ok: false, step: "commit-home", home: { machineId, epoch: arrivalEpoch, state: "stopped" } });
  const committed = await f.runtime.homes.read(id);
  expect(committed).toMatchObject({ machineId, epoch: arrivalEpoch, state: "stopped" });
  if (committed?.state !== "stopped" || !committed.moveId) throw new Error("Expected a stopped home");
  expect(f.stopStore.current(id)).toMatchObject({ action: "relocate", mode: "graceful", expected: { epoch: movingEpoch, state: "moving" }, committed });
  if (machineId === destination) {
    const checkpoint = await f.moveJournal.load(committed.moveId);
    expect(checkpoint!.installed).not.toBeNull();
    const file = checkpoint!.installed!.placement.file;
    const bytes = readFileSync(file, "utf8");
    expect(bytes.slice(bytes.indexOf("\n") + 1).startsWith(f.body)).toBe(true);
    expect(arrivalNotes(file)).toHaveLength(action === "install" ? 1 : 0);
    expect(readdirSync(f.arrival)).toEqual([]);
    expect(f.membership(true)).toEqual({ epoch: arrivalEpoch, state: "frozen" });
    expect(f.membership(false)).toEqual({ epoch: original.epoch, state: "frozen" });
    if (action === "install") {
      expect(reply).toMatchObject({ ok: true, value: { disposition: "relocated", stop: { status: "stop-pending", homeEpoch: arrivalEpoch } } });
      if (reply.ok) expect(reply.value).not.toHaveProperty("terminal");
    }
    expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stop-pending", homeEpoch: arrivalEpoch });
    f.observeArrival();
  } else {
    if (action === "undo") expect(reply).toMatchObject({ ok: true, value: { disposition: "undone", home: committed } });
    if (action === "rollback") {
      expect(f.artifactKinds()).toHaveLength(0);
      expect(await f.moveJournal.load(committed.moveId)).toMatchObject({ result: null });
    }
    expect(f.membership(false)).toEqual({ epoch: arrivalEpoch, state: "frozen" });
  }
  if (action === "install" || action === "undo") expectCompletedMove(f.hub.root, committed, action === "undo" ? "undone" : "relocated");
  if (action === "lost commit reply") expect(await f.moveJournal.load(committed.moveId)).toMatchObject({ result: null });
  if (machineId === mac) expect(arrivalNotes(f.file)).toEqual([]);
  const transferCount = f.calls.filter(({ input }) => ["artifact", "install"].includes(input.kind)).length;
  const repeat = await f.relocate(machineId);
  expect(repeat).toMatchObject({ ok: true, value: { home: committed, disposition: action === "lost commit reply" ? "relocated" : "already-home",
    stop: { homeEpoch: arrivalEpoch, status: "stopped" } } });
  if (repeat.ok) expect(repeat.value).not.toHaveProperty("terminal");
  expect(f.calls.filter(({ input }) => ["artifact", "install"].includes(input.kind))).toHaveLength(transferCount);
  expect(f.launches).toEqual([]);
  expectCompletedMove(f.hub.root, committed, machineId === mac ? "undone" : "relocated");
  if (machineId === destination) {
    expect(arrivalNotes(f.boxTranscript)).toMatchObject([{ details: { moveId: committed.moveId, sessionId: id, epoch: arrivalEpoch } }]);
    expect(await f.moveJournal.load(committed.moveId)).toMatchObject({
      completed: ["check", "mark-moving", "stop-source", "pull-source", "push-destination", "install-destination", "commit-home"],
      terminal: null, result: { moveId: committed.moveId, home: committed, disposition: "relocated" },
    });
  }
});

it.each(["receipt", "stale", "older", "displaced"] as const)("requires source proof before copying a stopped home: %s", async evidence => {
  const f = await contextRelocateFixture({ stopped: true });
  const home = (await f.runtime.homes.read(id))!;
  const record = f.stopStore.current(id);
  if (home.state !== "stopped" || !record || record.action === "start") throw new Error("Expected a stopped source");
  if (evidence === "displaced") {
    f.stopStore.write({ ...record, action: "force", displaced: [source] });
    expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stop-pending", reason: `Stopped on ${mac}. ${source} may still be running.` });
  } else {
    const observe = f.runtime.adapters.stop.observe;
    f.runtime.adapters.stop.observe = async (...args) => {
      const result = await observe(...args);
      if (!result.ok) return result;
      const obs = result.value;
      if (evidence === "receipt") return { ok: false, refusal: { code: "home-unavailable", message: "Missing proof", nextStep: "Retry Stop." } };
      if (evidence === "older") return { ok: true, value: { ...obs, observedAt: (obs.observedAt ?? 0) - 1 } };
      return { ok: true, value: { ...obs, home: { ...home, epoch: home.epoch - 1 } } };
    };
    expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "stopped" });
  }
  expect(await f.relocate()).toMatchObject({ ok: false, step: "check", home, moveId: null, refusal: { code: "stop-pending" } });
  expect(await f.runtime.homes.read(id)).toEqual(home);
  expect(f.artifactKinds()).toHaveLength(0);
  expect(f.launches).toEqual([]);
  expect(f.membership(false)).toEqual({ epoch: home.epoch, state: "frozen" });
  expect(f.arrivalExists()).toBe(false);
});
