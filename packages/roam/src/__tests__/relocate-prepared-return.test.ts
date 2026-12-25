import { arrivalNotes, contextRelocateFixture, mac as fixtureHub, destination as fixtureBox, id as fixtureId } from "./fixtures/stopped-relocate";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pullArtifact, stageArtifact } from "../artifacts";
import { DEFAULT_LIMITS, type Peer, type Transport } from "../contracts";
import { openJournal } from "../journal";
import { parseContextCapture, parseContextPlan, sessionArtifactForMove } from "../relocate/journal";
import { finalizeArrivalNote, inspectSession, installSession, stageSession } from "../session-file";
import * as preparedReturn from "../relocate/prepared-transcript";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseAgentRequest } from "../relocate/remote";
import type { PreparedRefV1 } from "../relocate/types";

const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const departure = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const moveId = "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const sessionId = "parked-session";
const boxHome = { sessionId, machineId: box, state: "stopped", epoch: 3, moveId: departure, updatedAt: 1, destination: null };
const placement = (machineId: string, cwd: string) => ({ version: 1, sessionId, machineId, cwd, file: `${cwd}/session.jsonl`,
  historyMachine: hub, nativeOrigin: null, logicalPath: ["project"], stores: ["worktree:repo:checkout", "repo:repo"] });
const returnPlan = {
  version: 1, moveId, source: boxHome, sourcePlacement: placement(box, "/box/project"),
  destinationPlacement: placement(hub, "/hub/project"), startedAt: 2,
};
const base = { kind: "parked", scope: { moveId, departure, sessionId, historyMachine: hub, sourceMachine: box, sourceEpoch: 3, destinationMachine: hub,
  route: "a".repeat(64) }, generation: "b".repeat(64), bodyBytes: 120, bodySha256: "c".repeat(64) };

it("binds the prepared capture request to the exact return while leaving legacy capture intact", () => {
  const request = { version: 1, kind: "capture", hubMachineId: hub, plan: returnPlan };
  expect(parseAgentRequest(request)).toEqual(request);
  const prepared = { ...request, plan: { ...returnPlan, preparedBase: base } };
  expect(() => parseAgentRequest(prepared)).not.toThrow();
  expect(() => parseAgentRequest({ ...prepared, plan: { ...prepared.plan, preparedBase: { ...base, scope: { ...base.scope, sourceEpoch: 2 } } } })).toThrow();
  expect(() => parseAgentRequest({ ...prepared, hubMachineId: box })).toThrow();
});

const stamp = "2026-01-02T03:04:05.000Z";
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const entry = (id: string, parentId: string | null, content = id) => line({ type: "message", id, parentId,
  timestamp: stamp, message: { role: "user", content, timestamp: 1 } });
const body = entry("first", null) + entry("abandoned", "first") + entry("selected", "first");
const oldNote = line({ type: "custom_message", customType: "spider-roam-arrival", id: "old-note", parentId: "selected",
  content: "An earlier arrival", display: true, timestamp: stamp });
const limits = { ...DEFAULT_LIMITS, chunkBytes: 271, retryDelaysMs: [] };
const header = (cwd: string) => line({ type: "session", version: 3, id: sessionId, timestamp: stamp, cwd });

function files(cleanup: (fn: () => void) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "parked-return-")));
  cleanup(() => rmSync(root, { force: true, recursive: true }));
  const destination = placement(hub, join(root, "original-hub-project"));
  const source = placement(box, join(root, "box"));
  mkdirSync(destination.cwd); mkdirSync(source.cwd);
  writeFileSync(destination.file, header(destination.cwd) + body, { mode: 0o600 });
  return { root, destination, source, sourceRoot: join(root, "remote", "roam", "staging"), destinationRoot: join(root, "staging") };
}

async function frozen(f: ReturnType<typeof files>, sourceHeader: string, history: string) {
  writeFileSync(f.source.file, sourceHeader + history, { mode: 0o600 });
  const plan = parseContextPlan({ ...returnPlan, sourcePlacement: f.source, destinationPlacement: f.destination,
    preparedBase: { ...base, generation: preparedReturn.parkedGeneration(f.destination.file), bodyBytes: Buffer.byteLength(body), bodySha256: sha(body) } });
  const id = sessionArtifactForMove(plan.moveId);
  const session = await inspectSession(f.source.file, sessionId, undefined, limits);
  const captureLimits = Buffer.byteLength(sourceHeader) > 64 * 1024 ? { ...limits, chunkBytes: 128 * 1024 } : limits;
  const transcriptArtifact = await stageArtifact(f.source.file, "session", captureLimits, { root: f.sourceRoot, artifactId: id });
  return { plan, captured: parseContextCapture({ session: { ...session, artifactId: id }, transcriptArtifact,
    sourceCuts: f.source.stores.map(key => ({ key, sender: box, streamId: departure.slice(3), through: 42 })) }, plan) };
}

it.each(["new UTF-8 turn", "no new turn", "header only"])("sends only the source header and new body: %s", async mode => {
  const f = files(onTestFinished);
  const tail = mode === "new UTF-8 turn" ? oldNote + entry("new", "old-note", "retour 🌿") : mode === "no new turn" ? oldNote : "";
  const sourceHeader = header(f.source.cwd);
  expect(Buffer.byteLength(sourceHeader)).not.toBe(Buffer.byteLength(header(f.destination.cwd)));
  const { plan, captured } = await frozen(f, sourceHeader, body + tail);
  const prepared = await preparedReturn.capturePreparedDelta(plan, captured, f.sourceRoot, limits);
  // openJournal closes its SQLite connection after each synchronous call.
  const journal = openJournal(join(f.root, "journal.db"));
  const peer: Peer = { machineId: box, alias: "box.invalid", node: "/fixture/node", pi: "/fixture/pi", cli: "/fixture/cli", core: "/fixture/core",
    globalRoot: join(f.root, "remote") };
  const wire: Buffer[] = [];
  const transport: Transport = {
    async resolve(candidate) { expect(candidate).toEqual(peer); return peer; },
    async read(candidate, file, options) {
      expect(candidate).toBe(peer);
      expect(file.startsWith(join(f.sourceRoot, "outgoing", prepared.delta.id) + "/")).toBe(true);
      const bytes = readFileSync(file);
      expect(bytes.length).toBeLessThanOrEqual(options.maxBytes);
      wire.push(bytes);
      return bytes;
    },
    async exec() { throw new Error("unexpected exec"); }, async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); }, async bootstrapProbe() { throw new Error("unexpected probe"); },
  };
  const transfer = await pullArtifact(peer, prepared.delta, { root: f.destinationRoot, limits, transport, journal });
  expect(transfer.code).toBe(0);
  expect(Buffer.concat(wire)).toEqual(Buffer.from(sourceHeader + tail));
  expect(prepared.sourceHeaderBytes).toBe(Buffer.byteLength(sourceHeader));
  const full = await preparedReturn.rebuildPreparedArtifact(plan, captured, prepared, transfer.value!.file, f.destinationRoot, limits);
  expect(readFileSync(full, "utf8")).toBe(sourceHeader + body + tail);
  expect(await preparedReturn.rebuildPreparedArtifact(plan, captured, prepared, transfer.value!.file, f.destinationRoot, limits)).toBe(full);
  const staged = await stageSession({ source: { ...captured.session, file: full }, destinationCwd: f.destination.cwd,
    destinationParent: null, preserveBody: true, limits, segment: { version: 1, moveId, epoch: 5, previousMachine: box, nextMachine: hub,
      historyMachine: hub, parentRef: null } }, f.destinationRoot);
  journal.begin({ id: moveId, expectedEpoch: 3, machineId: hub, kind: "move", args: {} });
  const ports = { journal, limits, preserveBody: true, async ownership() { return { kind: "absent" } as const; },
    async withBothLocks<T>(_id: string, run: () => Promise<T>) { return run(); } };
  for (let attempt = 0; attempt < 2; attempt++) await installSession(staged, f.destination.file, ports);
  const note = { moveId, sessionId, epoch: 5, timestamp: stamp, text: "Back on the hub" };
  for (let attempt = 0; attempt < 2; attempt++) await finalizeArrivalNote({ ...note,
    manifest: { ...staged, file: f.destination.file }, cwd: f.destination.cwd, file: f.destination.file }, ports);
  const installed = readFileSync(f.destination.file, "utf8");
  const installedBody = installed.slice(installed.indexOf("\n") + 1);
  expect(installedBody.startsWith(body + tail)).toBe(true);
  expect(installedBody.slice((body + tail).length).trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(installedBody.slice((body + tail).length))).toMatchObject({ content: note.text });
});

it.each(["same-size rewrite", "truncation", "oversize header"])("refuses the frozen source when the parked prefix is unproved: %s", async change => {
  const f = files(onTestFinished);
  const sourceHeader = change === "oversize header" ? header(f.source.cwd).trimEnd() + " ".repeat(64 * 1024) + "\n" : header(f.source.cwd);
  const history = change === "truncation" ? entry("first", null) : change === "same-size rewrite" ? body.replace('"content":"first"', '"content":"other"') : body;
  const { plan, captured } = await frozen(f, sourceHeader, history);
  await expect(preparedReturn.capturePreparedDelta(plan, captured, f.sourceRoot, limits)).rejects.toThrow(/prepared|parked/i);
});

it("does not rebuild from an atomic same-byte replacement of the pinned parked file", async () => {
  const f = files(onTestFinished);
  const { plan, captured } = await frozen(f, header(f.source.cwd), body + oldNote);
  const prepared = await preparedReturn.capturePreparedDelta(plan, captured, f.sourceRoot, limits);
  const delta = join(f.root, "delta");
  writeFileSync(delta, header(f.source.cwd) + oldNote, { mode: 0o600 });
  const replacement = join(f.root, "replacement");
  writeFileSync(replacement, readFileSync(f.destination.file), { mode: 0o600 });
  renameSync(replacement, f.destination.file);
  await expect(preparedReturn.rebuildPreparedArtifact(plan, captured, prepared, delta, f.destinationRoot, limits)).rejects.toThrow(/parked/i);
  expect(readFileSync(f.destination.file, "utf8")).toBe(header(f.destination.cwd) + body);
});

async function parkedFixture() {
  const f = await contextRelocateFixture({ stopped: true, siblingAgent: true });
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: fixtureBox, state: "stopped" } } });
  return f;
}

it("selects a committed parked return, preserves the store cut, and reconciles lost local receipts", async () => {
  const f = await parkedFixture();
  const source = await f.runtime.homes.read(fixtureId);
  if (!source?.moveId || source.state !== "stopped") throw new Error("Missing stopped departure");
  const prior = await f.moveJournal.load(source.moveId);
  if (prior?.plan.version !== 1) throw new Error("Missing context departure receipt");
  const plan = parseContextPlan({ version: 1, moveId, source, startedAt: f.now(),
    sourcePlacement: prior.plan.destinationPlacement, destinationPlacement: prior.plan.sourcePlacement });
  const options = f.runtime.options, route = preparedReturn.preparedRoute(options.config.peers[0]);
  expect(preparedReturn.selectParkedBase(plan, route, options)).toMatchObject({ bodyBytes: Buffer.byteLength(f.body) });
  const forced = parseContextPlan({ ...plan, source: { ...source, epoch: source.epoch + 1 } });
  expect(preparedReturn.selectParkedBase(forced, route, options)).toBeUndefined();
  const damagedJournal = { ...options.journal, read: (id: string) => options.journal.read(id).map(row =>
    row.action === "relocate-parked-departure" ? { ...row, result: { ...row.result, bodySha256: "e".repeat(64) } } : row) };
  expect(preparedReturn.selectParkedBase(plan, route, { ...options, journal: damagedJournal })).toBeUndefined();
  const boxBytes = readFileSync(f.boxTranscript, "utf8");
  const priorNote = arrivalNotes(f.boxTranscript)[0];
  const continuation = entry("continued", priorNote.id, "retour 🌿");
  writeFileSync(`${f.boxTranscript}.next`, boxBytes + continuation, { flag: "wx", mode: 0o600 });
  renameSync(`${f.boxTranscript}.next`, f.boxTranscript);
  f.writeBoxMemory();
  const journal = f.runtime.options.journal;
  const record = journal.record.bind(journal);
  let lose: string | null = "session-install-complete";
  const fault = vi.spyOn(journal, "record").mockImplementation((id, action, result) => {
    record(id, action, result);
    if (action === lose) { lose = null; throw new Error("lost receipt after durable record"); }
  });
  onTestFinished(() => fault.mockRestore());
  expect(await f.relocate(fixtureHub)).toMatchObject({ ok: false });
  const requests = f.calls.map(call => call.input);
  expect(requests.findLast(input => input.kind === "source")).toMatchObject({ preparedTail: 1 });
  const request = requests.findLast(input => input.kind === "capture");
  expect(request).toMatchObject({ plan: { preparedBase: { kind: "parked", bodyBytes: Buffer.byteLength(f.body) } } });
  lose = "relocate-arrival-finalized";
  expect(await f.relocate(fixtureHub)).toMatchObject({ ok: false });
  expect(await f.relocate(fixtureHub)).toMatchObject({ ok: true, value: { home: { machineId: fixtureHub, state: "stopped" } } });
  expect(f.calls.filter(call => call.input.kind === "capture" && call.input.plan.source.sessionId === fixtureId)).toHaveLength(1);
  if (request?.kind !== "capture") throw new Error("Missing return capture request");
  const pull = journal.read(`${request.plan.moveId}-pull-session`).find(row => row.action === "done");
  expect(pull?.result.artifactId).toBe(`tail-${sessionArtifactForMove(request.plan.moveId)}`);
  expect(readFileSync(f.file, "utf8")).toContain(boxBytes.slice(boxBytes.indexOf("\n") + 1) + continuation);
  expect(arrivalNotes(f.file)).toHaveLength(2);
  expect(f.repo.prepare("SELECT uuid FROM memory WHERE uuid='box-memory'").get()).toBeDefined();
});

it.each([true, false])("selects a Stop transition only with a matching operation binding: %s", async bound => {
  const f = await parkedFixture();
  const source = await f.runtime.homes.read(fixtureId);
  if (!source?.moveId || source.state !== "stopped") throw new Error("Missing stopped departure");
  const prior = await f.moveJournal.load(source.moveId);
  if (prior?.plan.version !== 1) throw new Error("Missing context departure receipt");
  const stopped = { ...source, epoch: source.epoch + 1 };
  const operationId = "subsequent-stop";
  f.stopStore.write({ action: "stop", operationId, expected: source, committed: stopped, contactReason: null,
    mode: "graceful", displaced: [], observations: [] },
    { action: "stop", committed: stopped, request: { operationId, sessionId: fixtureId, machineId: source.machineId,
      homeEpoch: bound ? source.epoch : source.epoch - 1, mode: "graceful" } });
  const plan = parseContextPlan({ version: 1, moveId, source: stopped, startedAt: f.now(),
    sourcePlacement: prior.plan.destinationPlacement, destinationPlacement: prior.plan.sourcePlacement });
  const options = f.runtime.options, route = preparedReturn.preparedRoute(options.config.peers[0]);
  const selected = preparedReturn.selectParkedBase(plan, route, options);
  if (bound) expect(selected).toMatchObject({ bodyBytes: Buffer.byteLength(f.body) });
  else expect(selected).toBeUndefined();
});

it("sends the legacy source request to a capable peer without a parked receipt", async () => {
  const f = await contextRelocateFixture({ stopped: true, siblingAgent: true });
  const journal = f.runtime.options.journal;
  const record = journal.record.bind(journal);
  // Model a departure made before the hub recorded parked transcripts.
  const omitReceipt = vi.spyOn(journal, "record").mockImplementation((id, action, result) => {
    if (action !== "relocate-parked-departure") record(id, action, result);
  });
  onTestFinished(() => omitReceipt.mockRestore());
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: fixtureBox, state: "stopped" } } });
  const source = await f.runtime.homes.read(fixtureId);
  if (!source?.moveId || source.state !== "stopped") throw new Error("Missing stopped departure");
  const probeMove = parseContextPlan(returnPlan).moveId;
  const result = await f.runtime.adapters.ports.check({ sessionId: fixtureId, destinationMachine: fixtureHub }, source, probeMove);
  expect(result).toMatchObject({ ok: true });
  expect(f.calls.map(call => call.input).findLast(input => input.kind === "source")).toEqual({
    version: 1, kind: "source", hubMachineId: fixtureHub, moveId: probeMove, source, logicalPath: ["src", "arrival"],
  });
});

it.each(["session", "machine"])("does not probe a parked departure for a different %s", async mismatch => {
  const f = await parkedFixture();
  const original = await f.runtime.homes.read(fixtureId);
  if (!original?.moveId || original.state !== "stopped") throw new Error("Missing stopped departure");
  expect(preparedReturn.hasParkedDeparture(original, f.runtime.options)).toBe(true);
  const otherMachine = "22222222-2222-4222-8222-222222222222";
  const source = mismatch === "session" ? { ...original, sessionId: "another-session" as typeof fixtureId }
    : { ...original, machineId: otherMachine };
  if (mismatch === "machine") f.config.peers = [...f.config.peers, { ...f.config.peers[0], machineId: otherMachine, alias: "other.invalid" }];
  let observed: unknown;
  const spy = vi.spyOn(f.runtime.options.transport, "exec").mockImplementation(async (peer, _argv, call) => {
    const input = JSON.parse(call.stdin!.toString());
    if (input.kind === "hello") return Buffer.from(JSON.stringify({ ok: true, value: {
      version: 1, machineId: peer.machineId, pi: true, spider: true, contextOnlyMove: 1, preparedTail: 1,
    } }));
    observed = input;
    return Buffer.from(JSON.stringify({ ok: false, refusal: { code: "home-conflict", message: "fixture refusal", nextStep: "retry" } }));
  });
  onTestFinished(() => spy.mockRestore());
  await f.runtime.adapters.ports.check({ sessionId: source.sessionId, destinationMachine: fixtureHub }, source, parseContextPlan(returnPlan).moveId);
  expect(observed).toEqual({ version: 1, kind: "source", hubMachineId: fixtureHub, moveId, source,
    ...(mismatch === "machine" && { logicalPath: ["src", "arrival"] }) });
});

it("ignores a malformed unrequested observation and pulls the full transcript", async () => {
  const f = await contextRelocateFixture({ stopped: true, siblingAgent: true });
  const journal = f.runtime.options.journal;
  const record = journal.record.bind(journal);
  const omitReceipt = vi.spyOn(journal, "record").mockImplementation((id, action, result) => {
    if (action !== "relocate-parked-departure") record(id, action, result);
  });
  onTestFinished(() => omitReceipt.mockRestore());
  expect(await f.relocate()).toMatchObject({ ok: true });
  f.hooks(async (input, run) => {
    const result = await run();
    if (input.kind !== "source") return result;
    expect(input).not.toHaveProperty("preparedTail");
    const reply = result as { ok: true; value: Record<string, unknown> };
    return { ...reply, value: { ...reply.value, preparedSource: { size: "invalid", headerBytes: 1 } } };
  });
  const result = await f.relocate(fixtureHub);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: fixtureHub } } });
  const request = f.calls.map(call => call.input).findLast(input => input.kind === "capture");
  if (request?.kind !== "capture") throw new Error("Missing return capture");
  expect(request.plan.preparedBase).toBeUndefined();
  const pull = journal.read(`${request.plan.moveId}-pull-session`).find(row => row.action === "done");
  expect(pull?.result.artifactId).toBe(sessionArtifactForMove(request.plan.moveId));
  expect(arrivalNotes(f.file)).toHaveLength(2);
});

it("uses the legacy request and full artifact when the source has no prepared capability", async () => {
  const f = await parkedFixture();
  f.hooks(async (input, run) => {
    const result = await run();
    if (input.kind !== "hello") return result;
    const reply = result as { ok: true; value: Record<string, unknown> };
    const { preparedTail: _unsupported, ...value } = reply.value;
    return { ...reply, value };
  });
  const result = await f.relocate(fixtureHub);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: fixtureHub } } });
  const requests = f.calls.map(call => call.input);
  expect(requests.findLast(input => input.kind === "source")).not.toHaveProperty("preparedTail");
  expect(requests.findLast(input => input.kind === "capture")).not.toHaveProperty("plan.preparedBase");
  expect(arrivalNotes(f.file)).toHaveLength(2);
});

it("still accepts a parked transcript recorded with its device number", () => {
  const { file } = files(onTestFinished).destination;
  const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(file, { bigint: true });
  const saved = { ...base, generation: sha([dev, ino, size, mtimeNs, ctimeNs].join(":")), bodyBytes: Buffer.byteLength(body), bodySha256: sha(body) } as PreparedRefV1;
  preparedReturn.assertParkedGeneration(file, saved);
  preparedReturn.assertParkedBody(file, saved);
  writeFileSync(file, header("/changed") + body);
  expect(() => preparedReturn.assertParkedGeneration(file, saved)).toThrow("generation changed");
  expect(() => preparedReturn.assertParkedBody(file, saved)).toThrow("generation changed");
});

it("never sends Stop after a pinned parked generation changes and still permits undo", async () => {
  const f = await parkedFixture();
  const parked = readFileSync(f.file);
  let replaced = false;
  f.hooks(async (input, run) => {
    const result = await run();
    if (input.kind === "home" && !replaced) {
      replaced = true;
      writeFileSync(`${f.file}.replacement`, parked, { flag: "wx", mode: 0o600 });
      renameSync(`${f.file}.replacement`, f.file);
    }
    return result;
  });
  const result = await f.relocate(fixtureHub);
  expect(replaced).toBe(true);
  expect(result).toMatchObject({ ok: false, step: "stop-source", home: { state: "moving" } });
  expect(f.calls.filter(call => call.input.kind === "stop")).toHaveLength(0);
  expect(await f.relocate(fixtureBox)).toMatchObject({ ok: true, value: { disposition: "undone", home: { machineId: fixtureBox, state: "stopped" } } });
  expect(readFileSync(f.file)).toEqual(parked);
  expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
});

it("permits undo after the enrolled source route changes", async () => {
  const f = await parkedFixture();
  const parked = readFileSync(f.file);
  let replaced = false;
  f.hooks(async (input, run) => {
    const result = await run();
    if (input.kind === "home" && !replaced) {
      replaced = true;
      writeFileSync(`${f.file}.replacement`, parked, { flag: "wx", mode: 0o600 });
      renameSync(`${f.file}.replacement`, f.file);
    }
    return result;
  });
  expect(await f.relocate(fixtureHub)).toMatchObject({ ok: false, step: "stop-source", home: { state: "moving" } });
  expect(replaced).toBe(true);
  f.config.peers = f.config.peers.map(peer => ({ ...peer, alias: "changed.invalid" }));
  expect(await f.relocate(fixtureBox)).toMatchObject({ ok: true, value: { disposition: "undone", home: { machineId: fixtureBox, state: "stopped" } } });
  expect(f.calls.filter(call => call.input.kind === "stop")).toHaveLength(1);
  expect(readFileSync(f.file)).toEqual(parked);
  expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
});

it("does not fall back to a full pull when the frozen source has diverged", async () => {
  const f = await parkedFixture();
  const original = readFileSync(f.file);
  let rewritten = false;
  f.hooks(async (input, run) => {
    if (input.kind === "capture" && !rewritten) {
      rewritten = true;
      const bytes = readFileSync(f.boxTranscript, "utf8");
      const changed = bytes.replace("same session history", "edit session history");
      expect(changed).not.toBe(bytes);
      expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(bytes));
      writeFileSync(`${f.boxTranscript}.changed`, changed, { flag: "wx", mode: 0o600 });
      renameSync(`${f.boxTranscript}.changed`, f.boxTranscript);
    }
    return run();
  });
  const result = await f.relocate(fixtureHub);
  expect(result).toMatchObject({ ok: false, step: "pull-source", home: { state: "moving" } });
  const request = f.calls.map(call => call.input).findLast(input => input.kind === "capture");
  if (!rewritten || request?.kind !== "capture") throw new Error("Did not reach the frozen source");
  expect(request.plan.preparedBase).toBeDefined();
  expect(f.runtime.options.journal.read(`${request.plan.moveId}-pull-session`)).toEqual([]);
  expect(readFileSync(f.file)).toEqual(original);
});
