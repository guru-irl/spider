import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { scratchDbPath } from "@spider/db-core/testutil";
import { HerdrError } from "@spider/herdr/client/parse";
import { ARTIFACT_PEER_SLOT_BUSY, createManifestPages, handleArtifactRequest, pullArtifact, retryMoveArtifact, stageArtifact, transferArtifact } from "../artifacts";
import { DEFAULT_LIMITS, type CallOptions, type Peer, type Transport } from "../contracts";
import { openJournal } from "../journal";
import { manifestDigest, openStaging } from "../staging";
import { unexpectedBootstrapProbe } from "./transport-fixture";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const hubId = "00000000-0000-4000-8000-000000000001";
const boxId = "00000000-0000-4000-8000-000000000002";

it.each(["push", "pull"] as const)("%s moves use a bounded window while background transfers stay serial", async direction => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-window")), "window-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  const bytes = Buffer.from("abcdefghijklmnop");
  writeFileSync(source, bytes);
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, retryDelaysMs: [] };
  const outgoing = direction === "push" ? join(root, "outgoing") : join(peerRoot, "roam", "staging");
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const remoteStore = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const remoteJournal = openJournal(join(root, "remote-journal.db"));
  let active = 0, peak = 0, completed = 0;
  const wait = async () => {
    active++; peak = Math.max(peak, active);
    try { await new Promise<void>(resolve => setTimeout(resolve, 100)); completed++; }
    finally { active--; }
  };
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options: CallOptions) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string };
      if (request.action === "chunk") await wait();
      return handleArtifactRequest(request, options.stdin, { store: remoteStore, journal: remoteJournal, machineId: boxId, limits });
    },
    async read(_peer, file) { await wait(); return readFileSync(file); },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  const run = async (movePriority: boolean) => {
    peak = 0; completed = 0;
    const journal = openJournal(join(root, `local-${movePriority}.db`));
    const ports = { transport, journal, limits, root: direction === "push" ? outgoing : join(root, `incoming-${movePriority}`),
      operationId: `window-${movePriority}`, movePriority };
    let result: Awaited<ReturnType<typeof transferArtifact>> | undefined;
    const task = direction === "push" ? transferArtifact(peer, manifest, ports) : pullArtifact(peer, manifest, ports);
    void task.then(value => { result = value; });
    let ticks = 0;
    while (!result && ticks < 25) { await vi.advanceTimersByTimeAsync(100); ticks++; }
    expect(result?.code).toBe(0);
    expect(readFileSync(result!.value!.file)).toEqual(bytes);
    return { peak, ticks, completed };
  };
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const background = await run(false);
    // Use a fresh receiver for the move so the inventory cannot reuse the first transfer.
    if (direction === "push") remoteStore.discard(manifest.id, () => true);
    const move = await run(true);
    expect(background).toEqual({ peak: 1, ticks: 16, completed: 16 });
    expect(move).toEqual({ peak: 8, ticks: 2, completed: 16 });
  } finally { remoteStore.close(); }
});


it("the existing receiver accepts concurrent chunk processes", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-process")), "receive-")); roots.push(root);
  const source = join(root, "source"), sourceRoot = join(root, "source-staging"), receiveRoot = join(root, "receive-staging");
  const bytes = Buffer.from("abcdefgh"); writeFileSync(source, bytes);
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1 };
  const manifest = await stageArtifact(source, "session", limits, { root: sourceRoot });
  const pages = createManifestPages(manifest, limits);
  const operation = { id: "receive-parallel", machineId: boxId, expectedEpoch: null, kind: "artifact-transfer" as const,
    args: { artifactId: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength, sha256: manifest.sha256,
      manifestDigest: manifestDigest(manifest), head: pages.head, pageCount: pages.pages.length } };
  const journalPath = join(root, "remote-journal.db");
  const journal = openJournal(journalPath), store = openStaging(receiveRoot, hubId, limits);
  const dispatch = async (action: string, index?: number, payload?: Buffer) => JSON.parse((await handleArtifactRequest(
    { operation, action, ...(index === undefined ? {} : { index }) }, payload, { store, journal, machineId: boxId, limits })).toString());
  try {
    expect((await dispatch("begin")).code).toBe(0);
    for (const [index, page] of pages.pages.entries()) expect((await dispatch("page", index, page)).code).toBe(0);
    expect((await dispatch("manifest")).code).toBe(0);
    const script = `
      import fs from 'node:fs';
      import { registerHooks } from 'node:module';
      import { pathToFileURL } from 'node:url';
      registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL?.endsWith('.ts') && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[cm]?[jt]s$/.test(specifier)) return next(specifier + '.ts', context);
        return next(specifier, context);
      } });
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      const { handleArtifactRequest } = await import(pathToFileURL(input.artifacts).href);
      const { openStaging } = await import(pathToFileURL(input.staging).href);
      const { openJournal } = await import(pathToFileURL(input.journal).href);
      process.stdout.write('ready\\n');
      while (!fs.existsSync(input.go)) await new Promise(resolve => setTimeout(resolve, 5));
      const store = openStaging(input.root, input.hubId, input.limits);
      try {
        const reply = await handleArtifactRequest({ operation: input.operation, action: 'chunk', index: input.index },
          Buffer.from([input.byte]), { store, journal: openJournal(input.journalPath), machineId: input.boxId, limits: input.limits });
        process.stdout.write(reply.toString());
      } finally { store.close(); }
    `;
    const go = join(root, "go");
    const children = [...bytes].map((byte, index) => {
      const proc = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
        env: { ...process.env, NODE_NO_WARNINGS: "1" }, stdio: ["pipe", "pipe", "pipe"],
      });
      let ready!: () => void, fail!: (error: Error) => void;
      const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
      const result = new Promise<string>((resolve, reject) => {
        let output = "", errors = "";
        proc.stdout.on("data", data => { output += data; if (output.includes("ready\n")) ready(); });
        proc.stderr.on("data", data => { errors += data; });
        proc.on("error", error => { fail(error); reject(error); });
        proc.on("close", code => {
          if (code === 0) resolve(output.slice(output.indexOf("\n") + 1));
          else { const error = new Error(errors || String(code)); fail(error); reject(error); }
        });
      });
      void result.catch(() => {});
      proc.stdin.end(JSON.stringify({ operation, index, byte, go, root: receiveRoot, hubId, boxId, limits, journalPath,
        artifacts: join(process.cwd(), "packages/roam/src/artifacts.ts"), staging: join(process.cwd(), "packages/roam/src/staging.ts"),
        journal: join(process.cwd(), "packages/roam/src/journal.ts") }));
      return { started, result, proc };
    });
    try {
      await Promise.all(children.map(child => child.started));
      writeFileSync(go, "go");
      const replies = await Promise.all(children.map(child => child.result));
      expect(replies.map(reply => JSON.parse(reply).code)).toEqual(Array(8).fill(0));
      expect(store.missing(manifest)).toEqual([]);
      expect(readFileSync(store.assemble(manifest))).toEqual(bytes);
    } finally { for (const child of children) child.proc.kill(); }
  } finally { store.close(); }
}, 30_000);


it.each(["push", "pull"] as const)("%s stops starting chunks after a refusal and holds its lease", async direction => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-refusal")), "refusal-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  writeFileSync(source, Buffer.from("abcdefghijklmnop"));
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, retryDelaysMs: [0] };
  const outgoing = direction === "push" ? join(root, "outgoing") : join(peerRoot, "roam", "staging");
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const store = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const journal = openJournal(join(root, "remote-journal.db"));
  const gates: ((mode: "ok" | "refuse" | "error") => void)[] = [];
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options: CallOptions) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string };
      if (request.action !== "chunk") return handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits });
      return new Promise<Buffer>((resolve, reject) => gates.push(mode => {
        if (mode === "error") reject(new Error("connection lost"));
        else if (mode === "refuse") resolve(Buffer.from(JSON.stringify({ code: 1, reason: "refused" })));
        else void handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits }).then(resolve, reject);
      }));
    },
    async read(_peer, file) {
      return new Promise<Buffer>((resolve, reject) => gates.push(mode => {
        if (mode === "error") reject(new Error("connection lost"));
        else resolve(mode === "refuse" ? Buffer.from("wrong") : readFileSync(file));
      }));
    },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  const localJournal = openJournal(join(root, "local-journal.db"));
  const ports = { transport, journal: localJournal, limits, root: direction === "push" ? outgoing : join(root, "local"), movePriority: true };
  const run = (operationId: string) => direction === "push" ? transferArtifact(peer, manifest, { ...ports, operationId })
    : pullArtifact(peer, manifest, { ...ports, operationId });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const transfer = run("refused-first");
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(8);
    gates[0]("refuse");
    await vi.advanceTimersByTimeAsync(0);
    gates[1]("error");
    await vi.advanceTimersByTimeAsync(1);
    expect(gates).toHaveLength(8);
    expect((await run("still-busy")).code).toBe(3);
    expect(gates).toHaveLength(8);
    for (const release of gates.slice(2)) release("ok");
    expect((await transfer).code).toBe(1);
    expect(gates).toHaveLength(8);
  } finally {
    for (const release of gates) release("refuse");
    await transfer;
    store.close();
  }
});


it.each(["push", "pull"] as const)("%s retains its peer lease until every timed-out call settles", async direction => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-timeout")), "timeout-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  writeFileSync(source, Buffer.from("abcdefghijklmnop"));
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, fileMs: 100, transferMs: 1000, retryDelaysMs: [] };
  const outgoing = direction === "push" ? join(root, "outgoing") : join(peerRoot, "roam", "staging");
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const store = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const journal = openJournal(join(root, "remote-journal.db"));
  const late: (() => void)[] = [];
  let stall = true;
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options: CallOptions) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string };
      if (request.action === "chunk" && stall) return new Promise<Buffer>(resolve => late.push(() => resolve(Buffer.from("late"))));
      return handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits });
    },
    async read(_peer, file) {
      if (stall) return new Promise<Buffer>(resolve => late.push(() => resolve(readFileSync(file))));
      return readFileSync(file);
    },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  const localJournal = openJournal(join(root, "local-journal.db"));
  const ports = { transport, journal: localJournal, limits, root: direction === "push" ? outgoing : join(root, "local"), movePriority: true };
  const run = (operationId: string) => direction === "push" ? transferArtifact(peer, manifest, { ...ports, operationId })
    : pullArtifact(peer, manifest, { ...ports, operationId });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const transfer = run("timed-out");
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(late).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(100);
    expect((await transfer).code).toBe(3);
    stall = false;
    expect((await run("still-busy")).code).toBe(3);
    for (const release of late.slice(0, -1)) release();
    await vi.advanceTimersByTimeAsync(0);
    expect((await run("still-busy")).code).toBe(3);
    late.at(-1)!();
    await vi.advanceTimersByTimeAsync(0);
    expect((await run("still-busy")).code).toBe(0);
  } finally { for (const release of late) release(); await transfer; store.close(); }
});


it.each((["push", "pull"] as const).flatMap(direction => ["abcdefgh", "abcdefghijklmnop"].flatMap(text =>
  [[0], [0, 3, 7]].map(lost => ({ direction, text, lost })))))(
  "$direction retries after losing chunks $lost and reconciles a $text window", async ({ direction, text, lost }) => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-retry")), "retry-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  const bytes = Buffer.from(text); writeFileSync(source, bytes);
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, retryDelaysMs: [0] };
  const outgoing = direction === "push" ? join(root, "outgoing") : join(peerRoot, "roam", "staging");
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const store = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const journal = openJournal(join(root, "remote-journal.db"));
  const indexes: number[] = [], gates: (() => void)[] = [];
  const failing = new Set(lost);
  let gated = true, inventories = 0;
  const gate = () => gated ? new Promise<void>(resolve => gates.push(resolve)) : Promise.resolve();
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options: CallOptions) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string; index: number };
      if (request.action === "missing") inventories++;
      if (request.action === "chunk") {
        indexes.push(request.index); await gate();
        if (failing.delete(request.index)) throw new Error("connection lost");
      }
      return handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits });
    },
    async read(_peer, file) {
      const index = Number(file.slice(file.lastIndexOf("/") + 1).split("-")[0]);
      indexes.push(index); await gate();
      if (failing.delete(index)) throw new Error("connection lost");
      return readFileSync(file);
    },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  const ports = { transport, journal: openJournal(join(root, "local-journal.db")), limits,
    root: direction === "push" ? outgoing : join(root, "incoming"), movePriority: true, operationId: "retry-window" };
  const run = () => direction === "push" ? transferArtifact(peer, manifest, ports) : pullArtifact(peer, manifest, ports);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const transfer = run();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(indexes).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    gated = false;
    for (const release of gates) release();
    await vi.advanceTimersByTimeAsync(1);
    const result = await transfer;
    expect(result.code).toBe(0);
    expect(readFileSync(result.value!.file)).toEqual(bytes);
    expect(indexes.slice(0, 9)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 0]);
    expect(indexes.slice(9)).toEqual([...lost.slice(1), ...(text.length === 8 ? [] : [8, 9, 10, 11, 12, 13, 14, 15])]);
    if (direction === "push") expect(inventories).toBe(2);
  } finally { gated = false; for (const release of gates) release(); await transfer; store.close(); }
});


it("stops when a receiver forgets every acknowledged chunk", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-forget")), "forget-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer"), outgoing = join(root, "outgoing");
  writeFileSync(source, "abcdefghijklmnop");
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, retryDelaysMs: [0] };
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const store = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const journal = openJournal(join(root, "remote-journal.db"));
  let inventories = 0, lost = false;
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string; index: number };
      if (request.action === "missing") {
        if (++inventories > 2) throw new Error("extra inventory");
        return Buffer.from(JSON.stringify({ code: 0, reason: "chunk inventory", state: "pending",
          missing: manifest.chunks.map(chunk => chunk.index), next: null }));
      }
      const reply = await handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits });
      if (request.action === "chunk" && request.index === 0 && !lost) { lost = true; throw new Error("lost reply"); }
      return reply;
    },
    async read() { throw new Error("unexpected read"); },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  try {
    const result = await transferArtifact(peer, manifest, { transport, journal: openJournal(join(root, "local-journal.db")),
      limits, root: outgoing, movePriority: true });
    expect(result).toMatchObject({ code: 3, reason: "Artifact chunks need reconciliation" });
    expect(inventories).toBe(2);
  } finally { store.close(); }
});

it.each(["push", "pull"] as const)("%s stops when a chunk never arrives", async direction => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-never")), "never-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  writeFileSync(source, "abcdefghijklmnop");
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, retryDelaysMs: [0] };
  const outgoing = direction === "push" ? join(root, "outgoing") : join(peerRoot, "roam", "staging");
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const store = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const journal = openJournal(join(root, "remote-journal.db"));
  let failures = 0;
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string; index: number };
      if (request.action === "chunk" && request.index === 0) { failures++; throw new Error("connection lost"); }
      return handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits });
    },
    async read(_peer, file) {
      if (file.slice(file.lastIndexOf("/") + 1).startsWith("0-")) { failures++; throw new Error("connection lost"); }
      return readFileSync(file);
    },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  const ports = { transport, journal: openJournal(join(root, "local-journal.db")), limits,
    root: direction === "push" ? outgoing : join(root, "incoming"), movePriority: true };
  try {
    const result = await (direction === "push" ? transferArtifact(peer, manifest, ports) : pullArtifact(peer, manifest, ports));
    expect(result.code).toBe(3);
    expect(failures).toBe(2);
  } finally { store.close(); }
});

it.each(["push", "pull"] as const)("%s move continues past the total budget while chunks are confirmed", async direction => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-progress")), "progress-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  const bytes = Buffer.from("abcdefghijklmnop"); writeFileSync(source, bytes);
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, transferMs: 150, fileMs: 1000, retryDelaysMs: [] };
  const outgoing = direction === "push" ? join(root, "outgoing") : join(peerRoot, "roam", "staging");
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const store = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const journal = openJournal(join(root, "remote-journal.db"));
  const wait = () => new Promise<void>(resolve => setTimeout(resolve, 100));
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options: CallOptions) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string };
      if (request.action === "chunk") await wait();
      return handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits });
    },
    async read(_peer, file) { await wait(); return readFileSync(file); },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  const ports = { transport, journal: openJournal(join(root, "local-journal.db")), limits,
    root: direction === "push" ? outgoing : join(root, "incoming"), movePriority: true };
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const transfer = direction === "push" ? transferArtifact(peer, manifest, ports) : pullArtifact(peer, manifest, ports);
  try {
    await vi.advanceTimersByTimeAsync(0);
    now = 100; await vi.advanceTimersByTimeAsync(100);
    now = 200; await vi.advanceTimersByTimeAsync(100);
    const result = await transfer;
    expect(result.code).toBe(0);
    expect(readFileSync(result.value!.file)).toEqual(bytes);
  } finally { vi.restoreAllMocks(); store.close(); }
});


it("waiting for a move peer slot does not consume the chunk inactivity budget", async () => {
  const limits = { ...DEFAULT_LIMITS, transferMs: 150, fileMs: 1000, retryDelaysMs: [100] };
  let now = 0;
  const seen: number[] = [];
  vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const result = await retryMoveArtifact(async attempt => {
      seen.push(attempt.transferMs);
      if (seen.length === 1) now += 1_000; // A long attempt made progress before the slot became busy.
      return { code: seen.length === 1 ? 3 : 0, reason: seen.length === 1 ? ARTIFACT_PEER_SLOT_BUSY : "complete",
        operationId: "retry", home: null, epoch: null, repairCommand: null, value: seen.length === 1 ? null : { file: "/done" } };
    }, limits, { now: () => now, later(ms, callback) { now += ms; callback(); return () => {}; } });
    expect(result.code).toBe(0);
    expect(seen).toEqual([150, 150]);
  } finally { vi.restoreAllMocks(); }
});


it.each(["push", "pull"] as const)("%s reconstructs correctly when chunks finish out of order", async direction => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-order")), "order-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  const bytes = Buffer.from("abcdefghijklmnop"); writeFileSync(source, bytes);
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, retryDelaysMs: [] };
  const outgoing = direction === "push" ? join(root, "outgoing") : join(peerRoot, "roam", "staging");
  const manifest = await stageArtifact(source, "session", limits, { root: outgoing });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const store = openStaging(join(peerRoot, "roam", "staging"), hubId, limits);
  const journal = openJournal(join(root, "remote-journal.db")), gates: (() => void)[] = [];
  const wait = () => new Promise<void>(resolve => gates.push(resolve));
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async exec(_peer, argv, options: CallOptions) {
      const request = JSON.parse(argv[argv.length - 1]) as { action: string };
      if (request.action === "chunk") await wait();
      return handleArtifactRequest(request, options.stdin, { store, journal, machineId: boxId, limits });
    },
    async read(_peer, file) { await wait(); return readFileSync(file); },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  const ports = { transport, journal: openJournal(join(root, "local-journal.db")), limits,
    root: direction === "push" ? outgoing : join(root, "incoming"), movePriority: true };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const transfer = direction === "push" ? transferArtifact(peer, manifest, ports) : pullArtifact(peer, manifest, ports);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(8);
    for (const release of gates.slice(0, 8).reverse()) release();
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(16);
    for (const release of gates.slice(8).reverse()) release();
    const result = await transfer;
    expect(result.code).toBe(0);
    expect(readFileSync(result.value!.file)).toEqual(bytes);
  } finally { for (const release of gates) release(); await transfer; store.close(); }
});


it("reports a failed peer command correctly when other pull chunks finish", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-peer-failure")), "peer-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  writeFileSync(source, "abcdefgh");
  const limits = { ...DEFAULT_LIMITS, chunkBytes: 1, retryDelaysMs: [] };
  const manifest = await stageArtifact(source, "session", limits, { root: join(peerRoot, "roam", "staging") });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  const gates: ((fail: boolean) => void)[] = [];
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async read(_peer, file) { return new Promise<Buffer>((resolve, reject) => gates.push(fail => {
      if (fail) reject(new HerdrError("cli-exit", "private peer diagnostic", { exitCode: 124 }));
      else resolve(readFileSync(file));
    })); },
    async exec() { throw new Error("unexpected exec"); },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const task = pullArtifact(peer, manifest, { transport, journal: openJournal(join(root, "journal.db")), limits,
    root: join(root, "incoming"), movePriority: true });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(8);
    gates[0](true);
    for (const release of gates.slice(1)) release(false);
    expect(await task).toMatchObject({ code: 1, reason: "Peer command failed (exit 124)" });
  } finally { for (const release of gates) release(false); await task; }
});


it("does not revive an expired pull budget when a chunk arrives late", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("artifact-late")), "late-")); roots.push(root);
  const source = join(root, "source"), peerRoot = join(root, "peer");
  writeFileSync(source, "x");
  const limits = { ...DEFAULT_LIMITS, transferMs: 150, fileMs: 1000, retryDelaysMs: [] };
  const manifest = await stageArtifact(source, "session", limits, { root: join(peerRoot, "roam", "staging") });
  const peer: Peer = { machineId: boxId, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: peerRoot };
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const transport: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe,
    async resolve(value) { return value; },
    async read(_peer, file) { now = 151; return readFileSync(file); },
    async exec() { throw new Error("unexpected exec"); },
    async run() { throw new Error("unexpected run"); },
    async write() { throw new Error("unexpected write"); },
  };
  try {
    expect(await pullArtifact(peer, manifest, { transport, journal: openJournal(join(root, "journal.db")), limits,
      root: join(root, "incoming"), movePriority: true })).toMatchObject({ code: 3, reason: "Artifact transfer deadline expired" });
  } finally { vi.restoreAllMocks(); }
});
