import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as hc from "@spider/herdr/client/hc";
import * as liveness from "../../../herdr/src/client/liveness";
import { HerdrError } from "@spider/herdr/client/parse";
import { createTransport } from "../transport";
import { createV0SyncTransport, guardV0PeerTransport } from "../relocate/remote";
import { openDb } from "@spider/db-core";
import { openJournal } from "../journal";
import { revokeMachine } from "../revocation";
import { createSync } from "../sync";
import { network, BOX } from "./sync-fixture";
import type { CallOptions, Peer, Transport } from "../contracts";

afterEach(() => vi.restoreAllMocks());

const machineId = "00000000-0000-4000-8000-000000000002";
const otherId = "00000000-0000-4000-8000-000000000003";
type RequestTransport = Transport & { request?: (peer: Peer, argv: readonly string[], options: CallOptions) => Promise<Buffer> };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "enrolled-request-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const box = join(root, "box"), marker = join(root, "agent-ran"), bodyFile = join(root, "agent-body");
  mkdirSync(join(box, "roam"), { recursive: true });
  const identity = join(box, "roam", "machine.json"), cli = join(root, "old agent.mjs");
  writeFileSync(identity, JSON.stringify({ machineId }));
  // This older CLI knows only the existing --global-root roam agent --v0 form.
  writeFileSync(cli, `import {writeFileSync} from 'node:fs';
    if (JSON.stringify(process.argv.slice(2, 6)) !== JSON.stringify(['--global-root', ${JSON.stringify(box)}, 'roam', 'agent']) || process.argv.length !== 7) process.exit(9);
    writeFileSync(${JSON.stringify(marker)}, 'started');
    const chunks=[]; for await (const chunk of process.stdin) chunks.push(chunk);
    writeFileSync(${JSON.stringify(bodyFile)}, Buffer.concat(chunks));
    const outcome={code:0,operationId:'op-1',value:{ok:true}};
    console.log(JSON.stringify(process.argv[6] === '--v0' ? {ok:true,value:{version:1,outcome}} : outcome));`);
  const peer: Peer = { machineId, alias: "remote.fixture.invalid", node: process.execPath, pi: process.execPath,
    cli, core: "/fixture/hc", globalRoot: box };
  let coreId = "remote-core", dropped = false, dropAfterCall = false, beforeCall: (() => void) | undefined;
  let afterCall: ((command: string) => void) | undefined, beforeObserve: (() => void | Promise<void>) | undefined;
  const commands: string[][] = [], limits: number[] = [];
  vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, args) => {
    if (args[0] === "server") return { core: { id: "local-core" }, version: "0.1.16" };
    if (args[0] === "machine") await beforeObserve?.();
    if (args[0] === "machine") return { machines: dropped ? [] : [{ name: peer.alias, id: coreId, state: "connected" }] };
    throw new Error("unexpected local command");
  });
  vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, args, _env, options) => {
    const command = args.slice(args.indexOf("--") + 1);
    commands.push([...command]); limits.push(options.timeoutMs);
    beforeCall?.();
    const result = await new Promise<{ code: number | null; out: Buffer; err: string }>((done, reject) => {
      const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      child.stdout.on("data", chunk => stdout.push(Buffer.from(chunk)));
      child.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)));
      child.on("error", reject);
      child.stdin.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error); });
      child.on("close", code => done({ code, out: Buffer.concat(stdout), err: Buffer.concat(stderr).toString("utf8") }));
      child.stdin.end(options.stdin);
    });
    if (dropAfterCall) dropped = true;
    afterCall?.(command[0]);
    if (result.code !== 0) {
      let code = "cli-exit";
      try { code = JSON.parse(result.err).error.kind; } catch { /* same fallback as hc */ }
      throw new HerdrError(code, "remote command failed");
    }
    if (result.out.length > options.maxBytes) throw new HerdrError("reply-too-large", "reply exceeds cap");
    return result.out;
  });
  const enrolled = [peer];
  const raw = createTransport({ binary: peer.core, env: { HC_SOCKET: join(root, "hc.sock") }, enrolled });
  const transport = createV0SyncTransport(raw) as RequestTransport;
  const operation = { id: "op-1", machineId, expectedEpoch: null, kind: "stores", args: {} };
  const request = async () => {
    const argv = ["roam", "agent", JSON.stringify(operation)], options = { timeoutMs: 10_000, maxBytes: 4096 };
    if (transport.request) return transport.request(peer, argv, options);
    return transport.exec(await transport.resolve(peer), argv, options);
  };
  const requestBody = (stdin: Buffer) => raw.request!(peer, ["roam", "agent", "--v0"], { timeoutMs: 10_000, maxBytes: 4096, stdin });
  const legacyRequest = () => raw.request!(peer, ["roam", "agent", JSON.stringify(operation)], { timeoutMs: 10_000, maxBytes: 4096 });
  return { request, requestBody, legacyRequest, raw, changeCore: (id: string) => { coreId = id; }, forget: () => { enrolled.length = 0; },
    enroll: (next: Peer) => { enrolled.splice(0, enrolled.length, next); }, limits,
    name: (id: string) => writeFileSync(identity, JSON.stringify({ machineId: id })),
    afterCall: (fn?: (command: string) => void) => { afterCall = fn; }, beforeObserve: (fn?: () => void | Promise<void>) => { beforeObserve = fn; }, peer, identity, cli, marker, bodyFile, commands,
    dropAfterCall: () => { dropAfterCall = true; }, beforeCall: (fn: () => void) => { beforeCall = fn; } };
}

it("checks a new core on its own once, then runs one remote command per request", async () => {
  const f = fixture();
  await f.request();
  expect(f.commands.map(command => command[0])).toEqual(["cat", "/usr/bin/env"]);
  f.commands.length = 0;
  const response = await f.request();
  expect(JSON.parse(response.toString())).toMatchObject({ code: 0, operationId: "op-1", value: { ok: true } });
  expect(f.commands).toHaveLength(1);
  expect(existsSync(f.marker)).toBe(true);
  expect(JSON.parse(readFileSync(f.bodyFile, "utf8"))).toEqual({ version: 1, kind: "data", operation: {
    id: "op-1", machineId, expectedEpoch: null, kind: "stores", args: {},
  } });
});

it.each([["first", 0], ["later", 1]] as const)("sends no body to a wrong machine behind a new core on the %s request", async (_name, before) => {
  const f = fixture();
  for (let i = 0; i < before; i++) await f.request();
  rmSync(f.marker, { force: true }); rmSync(f.bodyFile, { force: true }); f.commands.length = 0;
  f.changeCore("replacement-core");
  writeFileSync(f.identity, JSON.stringify({ machineId: otherId }));
  await expect(f.request()).rejects.toMatchObject({ code: "machine-mismatch" });
  expect(f.commands.map(command => command[0])).toEqual(["cat"]);
  expect(existsSync(f.marker)).toBe(false);
});

it("sends nothing to a machine removed while its identity is checked", async () => {
  const f = fixture();
  f.beforeCall(f.forget);
  await expect(f.request()).rejects.toMatchObject({ code: "machine-not-enrolled" });
  expect(f.commands.map(command => command[0])).toEqual(["cat"]);
  expect(existsSync(f.marker)).toBe(false);
});

it("sends nothing when the route moves to another machine during the identity read", async () => {
  const f = fixture();
  f.afterCall(command => { if (command === "cat") { f.changeCore("wrong-core"); f.name(otherId); } });
  await expect(f.request()).rejects.toMatchObject({ code: expect.stringMatching(/core-changed|machine-mismatch/) });
  expect(new Set(f.commands.map(command => command[0]))).toEqual(new Set(["cat"]));
  expect(existsSync(f.marker)).toBe(false);
});

it("never accepts a core that did not name the machine itself", async () => {
  const f = fixture();
  f.changeCore("wrong-core");
  f.beforeCall(() => { f.changeCore("remote-core"); f.name(machineId); f.beforeCall(() => {}); });
  await f.request().catch(() => {});
  rmSync(f.marker, { force: true }); f.commands.length = 0;
  f.changeCore("wrong-core"); f.name(otherId);
  await expect(f.request()).rejects.toMatchObject({ code: "machine-mismatch" });
  expect(new Set(f.commands.map(command => command[0]))).toEqual(new Set(["cat"]));
  expect(existsSync(f.marker)).toBe(false);
});

it.each([["first", 0], ["later", 1]] as const)("asks the guard again right before the %s request is sent", async (_name, before) => {
  const f = fixture(); let revoked = false;
  const guarded = guardV0PeerTransport(() => f.raw, () => { if (revoked) throw new Error("machine-revoked"); });
  const send = (beforeSend?: () => void) => guarded.request!(f.peer, ["roam", "agent", "--v0"],
    { timeoutMs: 10_000, maxBytes: 4096, stdin: Buffer.from("{}"), ...(beforeSend && { beforeSend }) });
  for (let i = 0; i < before; i++) await send();
  rmSync(f.marker, { force: true });
  await expect(send(() => { throw new Error("caller-refused"); })).rejects.toThrow("caller-refused");
  f.beforeObserve(() => { revoked = true; });
  await expect(send()).rejects.toThrow("machine-revoked");
  expect(existsSync(f.marker)).toBe(false);
});

it("asks the caller before sending through a transport without one-trip requests", async () => {
  const f = fixture(), { request: _request, ...plain } = f.raw;
  const guarded = guardV0PeerTransport(() => plain, () => {});
  await expect(guarded.request!(f.peer, ["roam", "agent", "--v0"], { timeoutMs: 10_000, maxBytes: 4096, stdin: Buffer.from("{}"),
    beforeSend: () => { throw new Error("caller-refused"); } })).rejects.toThrow("caller-refused");
  expect(f.commands.map(command => command[0])).toEqual(["cat"]);
});

it("sends nothing when the request is aborted during the identity read", async () => {
  const f = fixture(), stop = new AbortController();
  f.afterCall(command => { if (command === "cat") stop.abort(); });
  await expect(f.raw.request!(f.peer, ["roam", "agent", "--v0"], { timeoutMs: 10_000, maxBytes: 4096, stdin: Buffer.from("{}"), signal: stop.signal }))
    .rejects.toMatchObject({ code: "cli-aborted" });
  expect(f.commands.map(command => command[0])).toEqual(["cat"]);
});

it("keeps a newer handle when an older identity refusal arrives late", async () => {
  const f = fixture(); await f.raw.resolve(f.peer); f.name(otherId);
  let release!: () => void, reached!: () => void;
  const waiting = new Promise<void>(done => { reached = done; }), held = new Promise<void>(done => { release = done; });
  f.afterCall(() => { f.afterCall(); f.beforeObserve(() => { f.beforeObserve(); reached(); return held; }); });
  const late = f.requestBody(Buffer.from("{}")).catch(error => error.code);
  await waiting;
  await expect(f.requestBody(Buffer.from("{}"))).rejects.toMatchObject({ code: "machine-mismatch" });
  f.name(machineId);
  const handle = await f.raw.resolve(f.peer);
  release(); await late;
  expect((await f.raw.read(handle, f.identity, { timeoutMs: 10_000, maxBytes: 4096 })).toString()).toContain(machineId);
});

it("limits the identity read and gives the agent only the time that is left", async () => {
  const f = fixture();
  f.afterCall(command => { if (command === "cat") { const until = performance.now() + 60; while (performance.now() < until); } });
  await f.raw.request!(f.peer, ["roam", "agent", "--v0"], { timeoutMs: 100_000, maxBytes: 4096, stdin: Buffer.from("{}") });
  expect(f.limits[0]).toBeLessThanOrEqual(30_000);
  expect(f.limits[1]).toBeLessThanOrEqual(99_940);
});

it("checks the identity again after the enrollment under the same name changes", async () => {
  const f = fixture(); await f.raw.resolve(f.peer); f.commands.length = 0;
  const replaced = { ...f.peer, machineId: otherId };
  f.enroll(replaced);
  await expect(f.raw.request!(replaced, ["roam", "agent", "--v0"], { timeoutMs: 10_000, maxBytes: 4096, stdin: Buffer.from("{}") }))
    .rejects.toMatchObject({ code: "machine-mismatch" });
  expect(f.commands.map(command => command[0])).toEqual(["cat"]);
});

it("does not repeat a request that was already sent when the core changes", async () => {
  const f = fixture(); await f.raw.resolve(f.peer); f.commands.length = 0;
  f.afterCall(() => { f.changeCore("restarted-core"); });
  await expect(f.request()).rejects.toMatchObject({ code: "core-changed" });
  expect(f.commands.map(command => command[0])).toEqual(["/usr/bin/env"]);
});

it("continues in the same request when the right machine has a new core", async () => {
  const f = fixture();
  await f.request(); f.commands.length = 0;
  f.changeCore("restarted-core");
  expect(JSON.parse((await f.request()).toString())).toMatchObject({ code: 0 });
  expect(f.commands.map(command => command[0])).toEqual(["cat", "/usr/bin/env"]);
});

it("keeps legacy agent requests working with one checked command", async () => {
  const f = fixture(); await f.raw.resolve(f.peer); f.commands.length = 0;
  expect(JSON.parse((await f.legacyRequest()).toString())).toMatchObject({ code: 0, operationId: "op-1" });
  expect(f.commands).toHaveLength(1);
  expect(existsSync(f.marker)).toBe(true);
});

it.each([
  ["wrong ID", "wrong", "machine-mismatch"],
  ["missing ID", "missing-id", "machine-mismatch"],
  ["unreadable ID", "unreadable", "cli-exit"],
  ["missing file", "missing-file", "cli-exit"],
] as const)("refuses %s before starting the agent or using the body", async (_label, change, code) => {
  const f = fixture(); await f.raw.resolve(f.peer); f.commands.length = 0;
  if (change === "wrong") writeFileSync(f.identity, JSON.stringify({ machineId: otherId }));
  if (change === "missing-id") writeFileSync(f.identity, "{}");
  if (change === "unreadable") chmodSync(f.identity, 0);
  if (change === "missing-file") rmSync(f.identity);
  await expect(f.request()).rejects.toMatchObject({ code });
  expect(f.commands).toHaveLength(1);
  expect(f.commands[0]).toContain("--v0");
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(f.bodyFile)).toBe(false);
});

it("rejects an unenrolled identity without contacting the box", async () => {
  const f = fixture();
  await expect(f.raw.request!({ ...f.peer, machineId: otherId }, ["roam", "agent", "--v0"], { timeoutMs: 10_000, maxBytes: 4096 }))
    .rejects.toMatchObject({ code: "machine-not-enrolled" });
  expect(f.commands).toHaveLength(0);
  expect(existsSync(f.marker)).toBe(false);
});

it("refuses a replacement reached after the first route check", async () => {
  const f = fixture(); await f.raw.resolve(f.peer); f.commands.length = 0;
  f.beforeCall(() => writeFileSync(f.identity, JSON.stringify({ machineId: otherId })));
  await expect(f.request()).rejects.toMatchObject({ code: "machine-mismatch" });
  expect(f.commands).toHaveLength(1);
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(f.bodyFile)).toBe(false);
});

it("refuses a large body with the identity error without starting the agent", async () => {
  const f = fixture(); await f.raw.resolve(f.peer); f.commands.length = 0;
  writeFileSync(f.identity, JSON.stringify({ machineId: otherId }));
  await expect(f.requestBody(Buffer.alloc(1024 * 1024, 97))).rejects.toMatchObject({ code: "machine-mismatch" });
  expect(f.commands).toHaveLength(1);
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(f.bodyFile)).toBe(false);
});

it("uses the atomic request for sync data operations", async () => {
  const f = network();
  onTestFinished(() => f.close());
  f.peers[0].alias = "remote.fixture.invalid";
  const resolvePeer = f.transport.resolve.bind(f.transport), exec = f.transport.exec.bind(f.transport);
  let requests = 0;
  f.transport.request = async (peer, argv, options) => { requests++; return exec(await resolvePeer(peer), argv, options); };
  const sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport, journal: f.journal, clock: f.clock, stores: f.stores });
  const result = await sync.sync(BOX);
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(requests).toBeGreaterThan(0);
  expect(requests).toBe(f.calls.length);
});

it("sends no sync request to a machine revoked during its identity read", async () => {
  const f = network();
  onTestFinished(() => f.close());
  const root = mkdtempSync(join(tmpdir(), "revoked-request-")), file = join(root, "journal.db");
  openJournal(file);
  const db = openDb(file);
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const resolvePeer = f.transport.resolve.bind(f.transport), exec = f.transport.exec.bind(f.transport);
  f.transport.request = async (peer, argv, options) => {
    const handle = await resolvePeer(peer);
    revokeMachine(db, peer.machineId);
    options.beforeSend?.();
    return exec(handle, argv, options);
  };
  const sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport, journal: f.journal, clock: f.clock, stores: f.stores, revocationDb: db });
  const result = await sync.sync(BOX);
  expect(result.map(row => row.reason)).toContain("machine-revoked");
  expect(f.calls).toHaveLength(0);
});

it("discards a reply when the box disappears before the post-call route check", async () => {
  const f = fixture(); await f.raw.resolve(f.peer); f.commands.length = 0;
  f.dropAfterCall();
  await expect(f.request()).rejects.toMatchObject({ code: "machine-not-found" });
  expect(f.commands).toHaveLength(1);
  expect(existsSync(f.marker)).toBe(true);
});

it.each([
  ["fails", "process.exit(3)", "cli-exit"],
  ["replies with too much", "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('x'.repeat(5000)))", "reply-too-large"],
])("keeps other work with the machine when an agent %s", async (_name, source, code) => {
  const f = fixture(), held = await f.raw.resolve(f.peer);
  writeFileSync(f.cli, source);
  await expect(f.requestBody(Buffer.from("{}"))).rejects.toMatchObject({ code });
  expect((await f.raw.read(held, f.identity, { timeoutMs: 10_000, maxBytes: 4096 })).toString()).toContain(machineId);
});

it("stops other work with the machine after an identity refusal", async () => {
  const f = fixture(), held = await f.raw.resolve(f.peer);
  writeFileSync(f.identity, JSON.stringify({ machineId: otherId }));
  await expect(f.requestBody(Buffer.from("{}"))).rejects.toMatchObject({ code: "machine-mismatch" });
  await expect(f.raw.read(held, f.identity, { timeoutMs: 10_000, maxBytes: 4096 })).rejects.toMatchObject({ code: "peer-invalidated" });
});

it("reports a missing identity as a failed command", async () => {
  const f = fixture(); await f.raw.resolve(f.peer);
  rmSync(f.identity);
  await expect(f.requestBody(Buffer.from("{}"))).rejects.toMatchObject({ code: "cli-exit", details: { exitCode: 1 } });
});
