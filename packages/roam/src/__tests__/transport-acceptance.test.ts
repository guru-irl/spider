import { expect, it, onTestFinished, vi } from "vitest";
import childProcess, { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import nodeFs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { join, resolve, sep } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { migrate, openDb } from "@spider/db-core";
import { createExportPolicy } from "@spider/db-core/roam/event-policy";
import { exportBatch } from "@spider/db-core/roam/export";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { stageArtifact, transferArtifact } from "../artifacts";
import { main } from "../cli";
import { DEFAULT_LIMITS, type Operation, type Peer } from "../contracts";
import { openJournal } from "../journal";
import { createTransport } from "../transport";

vi.mock("@spider/herdr/client/hc", async importOriginal => {
  const actual = await importOriginal<typeof import("@spider/herdr/client/hc")>();
  return { ...actual, async invokeCli(...args: Parameters<typeof actual.invokeCli>) {
    if (args[1][0] === "server") return { core: { id: "local-core" }, version: "0.1.16" };
    if (args[1][0] === "machine") return { machines: [{ name: "-box-1.invalid", id: "remote-core", state: "connected" }] };
    return actual.invokeCli(...args);
  } };
});

const HUB = "00000000-0000-4000-8000-000000000001";
const BOX = "00000000-0000-4000-8000-000000000002";

it("A8 chunk transport composes with durable apply", async () => {
  const root = mkdtempSync(join(resolve(".spider/scratch"), "transport-accept-"));
  const server = createServer(connection => connection.end());
  const inFlight = new Set<Promise<void>>();
  let source: ReturnType<typeof openDb> | undefined;
  let restoreMocks: (() => void) | undefined;
  onTestFinished(async () => {
    try {
      await Promise.allSettled([...inFlight]);
      if (server.listening) await new Promise<void>(done => server.close(() => done()));
      source?.close();
    } finally {
      restoreMocks?.();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const hub = join(root, "hub"), box = join(root, "box"), socket = join(root, "hc.sock");
  for (const [dir, id, role] of [[hub, HUB, "hub"], [box, BOX, "box"]] as const) {
    mkdirSync(dir); mkdirSync(join(dir, "roam"), { mode: 0o700 });
    writeFileSync(join(dir, "roam", "machine.json"), JSON.stringify({ machineId: id }), { mode: 0o600 });
    writeFileSync(join(dir, "roam", "config.json"), JSON.stringify({ enabled: false, role, machineId: id,
      hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
    const db = openDb(join(dir, "spider.db"));
    try {
      migrate(db, "global", { machineId: id, globalRoot: dir });
      if (id === HUB) db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('memory-a','insight',?,1)").run("portable");
      enableMemoryCapture(db, "global");
    } finally { db.close(); }
  }
  // This case reads committed files and rows, not crash recovery. Keep flushes outside its root real.
  const owned = new Set<number>();
  const open = nodeFs.openSync, close = nodeFs.closeSync, sync = nodeFs.fsyncSync;
  const openSpy = vi.spyOn(nodeFs, "openSync").mockImplementation(((path, flags, mode) => {
    const fd = open(path, flags, mode);
    if (typeof path === "string" && (resolve(path) === root || resolve(path).startsWith(root + sep))) owned.add(fd);
    return fd;
  }) as typeof nodeFs.openSync);
  const closeSpy = vi.spyOn(nodeFs, "closeSync").mockImplementation(fd => { owned.delete(fd); close(fd); });
  const syncSpy = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => { if (!owned.has(fd)) sync(fd); });
  restoreMocks = () => { syncSpy.mockRestore(); closeSpy.mockRestore(); openSpy.mockRestore(); syncBuiltinESMExports(); };
  syncBuiltinESMExports();
  const cli = join(root, "cli.mjs"), hc = join(root, "hc"), alias = "-box-1.invalid";
  const calls: string[][] = [];
  // Model hc's routing and pipes, but run the real CLI entry point without a process per request.
  const spy = vi.spyOn(childProcess, "spawn").mockImplementation(((command: string, args: readonly string[]) => {
    if (command !== hc || args[0] !== "exec" || !args.includes(`--on=${alias}`)) throw new Error("Unfenced hc request");
    calls.push([...args]);
    const end = args.indexOf("--"), remote = args.slice(end + 1);
    if (end < 0) throw new Error("Missing remote command");
    const input: Buffer[] = [];
    let closed = false;
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(),
      stdin: new Writable({ write(chunk: Buffer, _encoding, done) { input.push(Buffer.from(chunk)); done(); } }),
      kill: () => {
        if (!closed) { closed = true; child.stdout.end(); child.stderr.end(); child.emit("close", null, "SIGTERM"); }
        return true;
      },
    });
    child.stdin.once("finish", () => {
      if (closed) return;
      const task = (async () => {
        let code = 0;
        try {
          if (remote[0] === "cat") {
            if (remote.at(-1) !== join(box, "roam", "machine.json")) throw new Error("Unfenced identity path");
            child.stdout.write(readFileSync(remote.at(-1)!));
          } else {
            if (remote[0] !== "/usr/bin/env" || remote[1] !== `SPIDER_ROAM_PI=${process.execPath}` ||
                remote[2] !== process.execPath || remote[3] !== cli || remote[4] !== "--global-root" || remote[5] !== box) {
              throw new Error("Unfenced CLI command");
            }
            code = await main(remote.slice(4), {
              out: text => { if (!closed) child.stdout.write(text); }, err: text => { if (!closed) child.stderr.write(text); },
            }, { stdin: Buffer.concat(input) });
          }
        } catch (error) { if (!closed) child.stderr.write(String(error)); code = 1; }
        if (!closed) { closed = true; child.stdout.end(); child.stderr.end(); child.emit("close", code, null); }
      })();
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    });
    queueMicrotask(() => child.emit("spawn"));
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  const restoreFs = restoreMocks;
  restoreMocks = () => { spy.mockRestore(); restoreFs(); };
  const env = { ...process.env, HOME: hub, SPIDER_GLOBAL_ROOT: hub, HC_SOCKET: socket };
  const peer: Peer = { machineId: BOX, alias, node: process.execPath, pi: process.execPath, cli, core: hc, globalRoot: box };
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(socket, done); });
  source = openDb(join(hub, "spider.db"));
  const batch = await exportBatch(source, { after: 0, targetBytes: 16_384, batchId: "batch-1" },
    createExportPolicy((_file, machineId) => ({ machineId, reference: "unavailable" })));
  const limits = { ...DEFAULT_LIMITS, chunkBytes: Math.ceil(statSync(batch.file).size / 2), retryDelaysMs: [] };
  const staging = join(hub, "roam", "staging");
  const manifest = await stageArtifact(batch.file, "batch", limits, { root: staging, artifactId: "artifact-1" });
  expect(manifest.chunks).toHaveLength(2);
  const transport = createTransport({ binary: hc, env, enrolled: [peer] });
  const journal = openJournal(join(hub, "roam", "journal.db"));
  const sent = await transferArtifact(peer, manifest, { transport, journal, limits, root: staging, operationId: "transfer-1" });
  expect(sent.code, sent.reason).toBe(0);
  const receivedDigest = createHash("sha256").update(readFileSync(sent.value!.file)).digest("hex");
  expect(receivedDigest).toBe(batch.sha256);
  const operation: Operation = { id: "import-1", machineId: BOX, expectedEpoch: null, kind: "import", args: {
    storeKey: "global", sourceMachine: HUB, transferId: "transfer-1", artifactId: manifest.id, sha256: manifest.sha256, header: { ...batch.header },
  } };
  const handle = await transport.resolve(peer);
  const invoke = async (value: Operation) => JSON.parse((await transport.exec(handle, ["roam", "agent", JSON.stringify(value)],
    { timeoutMs: 3000, maxBytes: limits.replyBytes })).toString("utf8"));
  const applied = await invoke(operation);
  expect(applied).toMatchObject({ code: 0, value: { through: batch.header.through, sha256: batch.sha256 } });
  expect(await invoke(operation)).toEqual(applied);
  const receipt = await invoke({ id: "receipt-1", machineId: BOX, expectedEpoch: null, kind: "receipt",
    args: { storeKey: "global", sourceMachine: HUB, batchId: batch.header.batchId } });
  expect(receipt).toMatchObject({ code: 0, value: { through: batch.header.through, sha256: batch.sha256 } });
  const restarted = openDb(join(box, "spider.db"));
  try {
    expect(restarted.prepare("SELECT uuid,content FROM global_memory").all()).toEqual([{ uuid: "memory-a", content: "portable" }]);
    expect(restarted.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(HUB, batch.header.senderStream))
      .toEqual({ last_seq: batch.header.through });
    expect(restarted.prepare("SELECT count(*) AS count FROM roam_receipts").get()).toEqual({ count: 1 });
  } finally { restarted.close(); }
  expect(calls.filter(args => args[0] === "exec").every(args => args.includes(`--on=${alias}`))).toBe(true);
  expect(calls.some(args => args.includes("--stdin") && args.includes("receive"))).toBe(true);
}, 5000);
