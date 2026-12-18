import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import * as coreLayout from "@spider/db-core/roam/layout";
import type { Json } from "@spider/db-core/roam/types";
import { main } from "../cli";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import type { AgentPorts, Peer, RoamConfig, SessionRowReleaseArgs, SessionRowReleaseCommit, SessionRowReleaseRequest,
  SessionRowReleaseResult, Transport } from "../contracts";
import * as release from "../session-row-activation";
import { exchangeSessionRowRelease, parseSessionRowReleaseRequest, SESSION_ROW_RELEASE_CONTROL_BYTES, sessionRowReleaseDigest, sessionRowReleaseWorkBinding } from "../session-row-activation";
import type { SessionRowReleaseStorePorts } from "../stores";
import { assertCompatibleConsumers, type DiagnosticMachine, type SessionRowFleetPorts } from "../diagnostics";
import * as controls from "../production-controls";
import type { SessionRowFleetSource } from "../remote-observations";
import type { ProcessProbe } from "@spider/herdr/sessions/lease";
import pinned from "./fixtures/session-row-release.json";

const { context, requests, replies } = pinned;
type StoreProof = Awaited<ReturnType<SessionRowReleaseStorePorts["readPin"]>>;
type HomeProof = Awaited<ReturnType<SessionRowReleaseStorePorts["readHome"]>>;
type StepProof = NonNullable<Awaited<ReturnType<SessionRowReleaseStorePorts["readStep"]>>>;
type RequestName = keyof typeof requests;
const unreachable = (): never => { throw new Error("The release path opened a legacy store or journal"); };

function privateRoot() {
  const root = mkdtempSync(join(tmpdir(), "session-row-release-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function invoke(root: string, request: unknown, binding?: { agent: AgentPorts; store: SessionRowReleaseStorePorts }, legacy = false) {
  const text = typeof request === "string" ? request : JSON.stringify(request);
  let stdout = "";
  let stderr = "";
  const argv = ["--global-root", root, "roam", "agent", legacy ? text : "--v0"];
  const exit = await main(argv, { out: value => { stdout += value; }, err: value => { stderr += value; } }, {
    stdin: Buffer.isBuffer(request) ? request : Buffer.from(text), v0: { sessionRowRelease: binding },
  });
  return { exit, stderr, reply: stdout ? JSON.parse(stdout) as unknown : null };
}

function fixture({ loseReply = false, replyBytes = DEFAULT_LIMITS.replyBytes, afterCommit = () => {} } = {}) {
  const root = privateRoot();
  const file = join(root, "private-effects.sqlite");
  function db<T>(use: (db: DatabaseSync) => T): T {
    const handle = new DatabaseSync(file);
    try { return use(handle); } finally { handle.close(); }
  }
  db(handle => handle.exec(`CREATE TABLE steps (store TEXT, release TEXT, action TEXT, work TEXT, step INTEGER, proof TEXT NOT NULL,
    PRIMARY KEY (store, release, action, work, step));`));
  let dispatched: string[] = [];
  const observations: string[] = [];
  const admission = {
    ...context, sessionRowReleaseV1: 1 as 1 | null, releaseId: requests.seed0.operation.args.releaseId,
    requestDigests: new Set(Object.values(requests).map(input => input.operation.args.requestDigest)),
  };
  const byDigest = new Map(Object.entries(replies).filter(([key]) => key !== "feedHeld" && key !== "wrongStream")
    .map(([key, reply]) => [reply.value.outcome.value.requestDigest, { key, value: reply.value.outcome.value }]));
  const agent: AgentPorts = {
    root, openStore: unreachable, journal: { begin: unreachable, record: unreachable, read: unreachable },
    config: { enabled: true, role: "box", machineId: context.machineId, hubMachineId: context.hubMachineId, peers: [], discoveryRoots: [],
      coreUnit: "core", syncMs: 120_000, intercom: disabledIntercom(), limits: { ...DEFAULT_LIMITS, replyBytes } },
  };
  const binding = { agent, store: {
    async readAdmission() { return admission; },
    async readPin(key) { observations.push(key); return (context.linkedStores.find(pin => pin.storeKey === key) ?? null) as StoreProof; },
    async readHome(sessionId) { return (context.home.sessionId === sessionId ? context.home : null) as HomeProof; },
    async readStep(target, { request, releaseId }, index) {
      if (!("step" in request)) return null;
      const row = db(handle => handle.prepare("SELECT proof FROM steps WHERE store=? AND release=? AND action=? AND work=? AND step=?")
        .get(target.storeKey, releaseId, request.action, request.step.workId, index));
      return row ? JSON.parse(String(row.proof)) as StepProof : null;
    },
    async execute(input: SessionRowReleaseArgs, target, remaining): Promise<SessionRowReleaseResult> {
      remaining();
      dispatched.push(input.requestDigest);
      const known = byDigest.get(input.requestDigest);
      if (!known) throw new Error("No admitted fixture work at this digest");
      const expected = requests[known.key as RequestName].operation.args;
      expect(input).toEqual(expected);
      expect(target).toEqual(known.value.target);
      if ("step" in input.request && "receiptDigest" in known.value) {
        const { step } = input.request;
        // A real committed effect survives the lost reply and the next handle open.
        const proof = { workBinding: sessionRowReleaseWorkBinding(input), receipt: known.value as SessionRowReleaseCommit };
        db(handle => handle.prepare("INSERT INTO steps VALUES(?,?,?,?,?,?)")
          .run(target.storeKey, input.releaseId, input.request.action, step.workId, step.index, JSON.stringify(proof)));
        if (loseReply) { loseReply = false; throw new Error("Lost acknowledgement"); }
        afterCommit();
        const saved = await this.readStep(target, input, step.index);
        if (!saved) throw new Error("Missing fixture receipt after commit");
        return saved.receipt;
      }
      return known.value as SessionRowReleaseResult;
    },
  } satisfies SessionRowReleaseStorePorts };
  return { root, binding, admission, observations, calls: () => dispatched, resetCalls: () => { dispatched = []; },
    committed: () => db(handle => handle.prepare("SELECT count(*) AS n FROM steps").get()?.n ?? 0),
    send: (name: RequestName) => invoke(root, requests[name], binding) };
}

it("hashes integer-like keys in the approved UTF-16 order", () => {
  // Independent SHA-256 of the contract domain and {"10":3,"2":1,"a":"é","z":2}.
  expect(sessionRowReleaseDigest("request", { z: 2, "10": 3, "2": 1, a: "é" }))
    .toBe("d67c5c31f7e24db07ac262eacb6f18494026b4b5de81cda0242adef74639f254");
});

// Pinned copy of B1's layout.ts encoder before the inactive core branch lands.
// The integrated suite also compares the actual core export when it is present.
function releaseJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(releaseJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${releaseJson(value[key])}`).join(",")}}`;
}

it("matches the core encoder byte for byte on every approved release vector", () => {
  const integrated = (coreLayout as typeof coreLayout & { releaseJson?: (value: Json) => string }).releaseJson;
  if ("prepareStore" in coreLayout) expect(integrated).toBeTypeOf("function");
  const b2 = (release as typeof release & { sessionRowReleaseCanonicalJson?: (value: unknown) => string }).sessionRowReleaseCanonicalJson;
  const vectors: { name: string; domain: string; value: Json; hash?: string }[] = [
    { name: "UTF-16 key order", domain: "request", value: { z: 2, "10": 3, "2": 1, a: "é", "𐀀": 4, "Ａ": 5 } },
    { name: "context", domain: "fixture", value: context },
    ...Object.entries(pinned.fixtureRows).map(([name, value]) => ({ name, domain: "history", value: value as unknown as Json })),
    ...pinned.cases.map(value => ({ name: value.name, domain: "case", value: value as unknown as Json })),
  ];
  for (const [name, request] of Object.entries(requests)) {
    const { requestDigest, ...body } = request.operation.args;
    vectors.push({ name, domain: "envelope", value: request });
    vectors.push({ name, domain: "request", value: body, hash: requestDigest });
    if ("frame" in body.request && "inputDigest" in body.request) {
      vectors.push({ name, domain: "frame", value: body.request.frame as Json, hash: body.request.inputDigest });
    }
  }
  for (const [name, reply] of Object.entries(replies)) {
    const { value } = reply.value.outcome;
    vectors.push({ name, domain: "reply", value: reply });
    if ("receiptDigest" in value && typeof value.receiptDigest === "string") {
      const { receiptDigest, ...body } = value;
      vectors.push({ name, domain: "receipt", value: body, hash: receiptDigest });
    }
  }
  for (const { name, domain, value, hash } of vectors) {
    const coreBytes = Buffer.from(releaseJson(value));
    if (integrated) expect(Buffer.from(integrated(value)), `${domain}:${name}:core`).toEqual(coreBytes);
    expect(b2?.(value), `${domain}:${name}`).toBe(coreBytes.toString("utf8"));
    if (hash) expect(sessionRowReleaseDigest(domain, value), `${domain}:${name}:digest`).toBe(hash);
  }
});

it("dispatches the pinned enrolled seed to the exact linked store and returns its progress receipt", async () => {
  // On the pinned base the real v0 CLI rejects the unknown operation kind before any dispatch.
  const f = fixture();
  expect(await f.send("seed0")).toEqual({ exit: 0, stderr: "", reply: replies.seed0 });
  expect(f.calls()).toEqual([requests.seed0.operation.args.requestDigest]);
  expect(f.committed()).toBe(1);
});

it.each([
  ["wrongMachine", 2, "session-row-release-invalid"],
  ["wrongStore", 0, "store-changed"],
  ["wrongStream", 0, "store-changed"],
  ["wrongInstance", 0, "store-changed"],
  ["wrongEpoch", 0, "home-changed"],
  ["wrongPredecessor", 0, "step-conflict"],
] as const)("refuses %s without dispatching effects", async (name, code, reason) => {
  const f = fixture();
  const { reply } = await f.send(name);
  expect(reply).toMatchObject({ ok: true, value: { outcome: { code,
    ...(code ? { reason, value: null } : { value: { status: "held", code: reason } }),
  } } });
  expect(f.calls()).toEqual([]);
  expect(f.committed()).toBe(0);
});

it.each([
  ["missing capability", { sessionRowReleaseV1: null }, 1, "session-row-release-denied"],
  ["untrusted caller", { authenticatedCaller: context.machineId }, 1, "session-row-release-denied"],
  ["stale authority", { freshAuthority: false }, 0, "authority-stale"],
  ["incompatible consumer", { compatible: false }, 0, "unsupported-consumer"],
] as const)("refuses %s before reading or writing a store", async (_case, patch, code, reason) => {
  const f = fixture();
  Object.assign(f.admission, patch);
  const { reply } = await f.send("seed0");
  expect(reply).toMatchObject({ ok: true, value: { outcome: { code,
    ...(code ? { reason, value: null } : { value: { status: "held", code: reason } }),
  } } });
  expect(f.observations).toEqual([]);
  expect(f.calls()).toEqual([]);
  expect(f.committed()).toBe(0);
});

it("reads back a committed seed after a lost acknowledgement and resumes only its predecessor", async () => {
  const f = fixture({ loseReply: true });
  expect((await f.send("seed0")).reply).toMatchObject({ value: { outcome: { code: 3, value: null } } });
  expect(f.committed()).toBe(1);
  f.resetCalls();
  expect((await f.send("seed0")).reply).toEqual(replies.seed0);
  expect((await f.send("wrongPredecessor")).reply).toMatchObject({ value: { outcome: { value: { status: "held", code: "step-conflict" } } } });
  expect(f.calls()).toEqual([]);
  expect(f.committed()).toBe(1);
  expect((await f.send("seed1")).reply).toEqual(replies.seed1);
  expect((await f.send("seed1")).reply).toEqual(replies.seed1);
  expect(f.calls()).toEqual([requests.seed1.operation.args.requestDigest]);
  expect(f.committed()).toBe(2);
});

it.each(["prepare", "deactivate", "inspect", "backup", "restore", "verify"] as const)("preserves the approved %s exchange", async name => {
  const f = fixture();
  if (name === "deactivate") f.admission.releaseId = requests.deactivate.operation.args.releaseId;
  expect((await f.send(name)).reply).toEqual(replies[name]);
  expect(f.calls()).toEqual([requests[name].operation.args.requestDigest]);
});

it("rejects a different digest at the same committed restore step", async () => {
  const f = fixture();
  expect((await f.send("restore")).reply).toEqual(replies.restore);
  f.resetCalls();
  expect((await f.send("changedRestoreStep")).reply).toMatchObject({ value: { outcome: { value: { status: "held", code: "step-conflict" } } } });
  expect(f.calls()).toEqual([]);
  expect(f.committed()).toBe(1);
});

it("rejects duplicate fields and a changed epoch without a fresh digest before store access", async () => {
  const f = fixture();
  const duplicate = JSON.stringify(requests.seed0).replace('"expectedEpoch":null', '"expectedEpoch":null,"expectedEpoch":null');
  const changed = structuredClone(requests.seed0);
  changed.operation.args.request.home.homeEpoch++;
  for (const input of [duplicate, changed]) {
    expect((await invoke(f.root, input, f.binding)).reply).toMatchObject({ value: { outcome: { code: 2, value: null } } });
  }
  expect(f.observations).toEqual([]);
  expect(f.calls()).toEqual([]);
});

const seedText = JSON.stringify(requests.seed0);
it.each([
  ["extra field", () => ({ ...requests.seed0, extra: true })],
  ["non-integer epoch", () => seedText.replace('"homeEpoch":7', '"homeEpoch":7.0000000000000000001')],
  ["negative zero", () => seedText.replace('"index":0', '"index":-0')],
  ["oversized control request", () => seedText.padEnd(SESSION_ROW_RELEASE_CONTROL_BYTES + 1)],
] as const)("rejects %s before reading a store", async (_name, input) => {
  const f = fixture();
  expect((await invoke(f.root, input(), f.binding)).reply).toMatchObject({ value: { outcome: {
    code: 2, reason: "session-row-release-invalid", value: null,
  } } });
  expect(f.observations).toEqual([]);
  expect(f.calls()).toEqual([]);
});

function redigest<T extends { operation: { id: string; args: { requestDigest: string; request: object } } }>(input: T): T {
  const { requestDigest: _, ...body } = input.operation.args;
  const request = body.request as { frame?: unknown; inputDigest?: string };
  if (request.frame) request.inputDigest = sessionRowReleaseDigest("frame", request.frame);
  input.operation.args.requestDigest = sessionRowReleaseDigest("request", body);
  input.operation.id = `p-${input.operation.args.requestDigest}`;
  return input;
}

function alterRestore(to: (r: typeof requests.restore.operation.args.request) => void) {
  const input = structuredClone(requests.restore);
  to(input.operation.args.request);
  return redigest(input);
}

const sampleMessage = requests.restore.operation.args.request.frame.page.rows[0]!;
function messages(texts: readonly string[]) {
  return texts.map((text, i) => ({ ...sampleMessage, seq: 4 + i, part: i,
    row_key: `${sampleMessage.entry_at}:${sampleMessage.entry_id}:${i}`, text }));
}

it.each([
  ["a frame over 256 KiB", () => alterRestore(r => {
    r.frame.page.rows = messages(Array.from({ length: 3 }, () => "é".repeat(45_000)));
    r.frame.page.through = 6;
  })],
  ["a record over 128 KiB", () => alterRestore(r => { r.frame.page.rows[0]!.text = "é".repeat(65_536); })],
  ["257 rows", () => alterRestore(r => {
    r.frame.page.rows = messages(Array.from({ length: 257 }, () => "a"));
    r.frame.page.through = 260;
  })],
  ["step 16,384", () => alterRestore(r => { r.step.index = 16_384; Object.assign(r.step, { previousReceiptDigest: "1".repeat(64) }); })],
  ["version 2", () => {
    const input = structuredClone(requests.seed0);
    input.operation.args.version = 2;
    return redigest(input);
  }],
  ["no instance digest on a later page", () => {
    const input = structuredClone(requests.inspect);
    Object.assign(input.operation.args.request.page, { after: 4 });
    return redigest(input);
  }],
  ["a conversation entry ID over 512 UTF-8 bytes", () => alterRestore(r => {
    const row = r.frame.page.rows[0]!;
    row.entry_id = "é".repeat(257);
    row.row_key = `${row.entry_at}:${row.entry_id}:${row.part}`;
  })],
  ["a conversation entry timestamp over 512 UTF-8 bytes", () => alterRestore(r => {
    const row = r.frame.page.rows[0]!;
    row.entry_at = "é".repeat(257);
    row.row_key = `${row.entry_at}:${row.entry_id}:${row.part}`;
  })],
  ["a conversation row key over 512 UTF-8 bytes", () => alterRestore(r => {
    const row = r.frame.page.rows[0]!;
    row.entry_id = "é".repeat(250);
    row.row_key = `${row.entry_at}:${row.entry_id}:${row.part}`;
  })],
] as const)("rejects %s with valid digests before store access", async (_name, mutate) => {
  const f = fixture();
  const input = mutate();
  f.admission.requestDigests.add(input.operation.args.requestDigest);
  expect((await invoke(f.root, input, f.binding)).reply).toMatchObject({ value: { outcome: { code: 2, value: null } } });
  expect(f.observations).toEqual([]);
  expect(f.calls()).toEqual([]);
});

it("rejects 257 inspection proof items even when the store read succeeds", async () => {
  const f = fixture();
  const input = structuredClone(requests.inspect);
  input.operation.args.request.page.limit = 256;
  redigest(input);
  f.admission.requestDigests.add(input.operation.args.requestDigest);
  const result = structuredClone(replies.inspect.value.outcome.value);
  result.requestDigest = input.operation.args.requestDigest;
  result.proof.items = Array.from({ length: 257 }, () => result.proof.items[0]!);
  f.binding.store.execute = async () => result as SessionRowReleaseResult;
  expect((await invoke(f.root, input, f.binding)).reply).toMatchObject({ value: { outcome: { code: 3, value: null } } });
  expect(f.observations).not.toEqual([]);
  expect(f.committed()).toBe(0);
});

function frameRequest(frame: object, target: object, scope: object, source?: object) {
  const base = requests.restore;
  const basis = base.operation.args.request.basis;
  return redigest({ ...base, operation: { ...base.operation, args: { ...base.operation.args, target,
    request: { ...base.operation.args.request, frame, basis: { scope, sourceCut: { ...basis.sourceCut, ...(source && { source }) } } },
  } } });
}

function contentRequest(useWorktree: boolean, overrides: { source?: string; hash?: string } = {}) {
  const target = useWorktree ? requests.seed0.operation.args.target : requests.restore.operation.args.target;
  return frameRequest({ family: "content", rows: [{ sourceIdentityDigest: "1".repeat(64), occurrence: 1,
    source: "Fixture guide", hash: "fixture-hash", heading: null, chunk: "Text", is_code: 0, created_at: 1, ...overrides }] },
  target, { kind: "repo-content", homesDigest: "2".repeat(64), recipientsDigest: "3".repeat(64) }, { ...target, machineId: context.hubMachineId });
}

it.each([true, false])("routes repo-scoped content only to the worktree store (worktree=%s)", worktree => {
  const input = contentRequest(worktree);
  expect(parseSessionRowReleaseRequest(JSON.stringify(input)) !== null).toBe(worktree);
});

it.each([
  ["an oversized hash", { hash: "é".repeat(257) }], ["an absolute path", { source: "/fixture/private-guide" }],
  ["a home path", { source: "~/fixture-guide" }], ["a file URI", { source: "file:fixture-guide" }],
  ["an HTTP URL", { source: " HTTPS://example.invalid/a?b=c#part" }], ["a drive path", { source: "C:\\fixture-guide" }],
  ["a query", { source: "Fixture guide?query" }], ["a fragment", { source: "Fixture guide#fragment" }],
] as const)("refuses content with %s", async (_name, overrides) => {
  const f = fixture();
  // Exercise both target shapes: the valid worktree control below prevents a
  // store-kind refusal from disguising a missing row validation check.
  for (const worktree of [false, true]) {
    const input = contentRequest(worktree, overrides);
    f.admission.requestDigests.add(input.operation.args.requestDigest);
    expect((await invoke(f.root, input, f.binding)).reply).toMatchObject({ value: { outcome: { code: 2, value: null } } });
  }
  expect(f.observations).toEqual([]);
});

it.each([
  ["mismatched key", "github:example/fixture/2", "https://github.com/example/fixture/pull/1"],
  ["noncanonical URL", "github:example/fixture/1", "https://github.com/Example/Fixture/pull/1"],
  ["URL over 512 bytes", `github:${"p".repeat(485)}/fixture/1`, `https://github.com/${"p".repeat(485)}/fixture/pull/1`],
])("rejects a tracked PR with %s before store access", async (_name, key, url) => {
  const f = fixture();
  const input = frameRequest({ family: "status_pull_requests", rows: [{ session_id: context.home.sessionId,
    key, url, generation: requests.seed0.operation.args.releaseId }] }, requests.seed0.operation.args.target, requests.restore.operation.args.request.basis.scope);
  f.admission.requestDigests.add(input.operation.args.requestDigest);
  expect((await invoke(f.root, input, f.binding)).reply).toMatchObject({ value: { outcome: { code: 2, value: null } } });
  expect(f.observations).toEqual([]);
});

it("refuses undecodable stdin before runtime selection", async () => {
  const f = fixture();
  const input = Buffer.concat([Buffer.from(seedText), Buffer.from([0xff])]);
  expect(await invoke(f.root, input, f.binding)).toMatchObject({ exit: 2, reply: { ok: false, refusal: { code: "invalid-arguments" } } });
  expect(f.observations).toEqual([]);
  expect(f.calls()).toEqual([]);
});

it("requires the original activation binding even with the right predecessor digest", async () => {
  const f = fixture();
  expect((await f.send("seed0")).reply).toEqual(replies.seed0);
  const changed = structuredClone(requests.seed1);
  const { requestDigest: _, ...body } = changed.operation.args;
  body.request.activationDigest = "0".repeat(64);
  changed.operation.args.requestDigest = sessionRowReleaseDigest("request", body);
  changed.operation.id = `p-${changed.operation.args.requestDigest}`;
  f.admission.requestDigests.add(changed.operation.args.requestDigest);
  f.resetCalls();
  expect((await invoke(f.root, changed, f.binding)).reply).toMatchObject({ value: { outcome: { value: { status: "held", code: "step-conflict" } } } });
  expect(f.calls()).toEqual([]);
  expect(f.committed()).toBe(1);
});

it("never treats an effect reply for another stream as proof of this request", async () => {
  const f = fixture();
  f.binding.store.execute = async () => replies.wrongStream.value.outcome.value as SessionRowReleaseResult;
  expect((await f.send("seed0")).reply).toMatchObject({ value: { outcome: { code: 3, value: null } } });
  expect(f.committed()).toBe(0);
});

it("refuses before store access when a committed reply cannot fit the configured limit", async () => {
  const f = fixture({ replyBytes: 512 });
  const { reply } = await f.send("seed0");
  expect(reply).toMatchObject({ value: { outcome: { code: 2, value: null } } });
  expect(f.observations).toEqual([]);
  expect(f.calls()).toEqual([]);
});

it("fits a small seed reply below the old fixed allowance on both ends", async () => {
  const f = fixture({ replyBytes: 3000 });
  const { config, transport, request } = outbound(f);
  expect(await exchangeSessionRowRelease(config, transport, request, async () => true)).toEqual(replies.seed0.value.outcome);
  expect(f.committed()).toBe(1);
});

it("accounts for two JSON-escaped store keys before dispatching a seed", async () => {
  const f = fixture({ replyBytes: 4096 });
  const input = structuredClone(requests.seed0);
  const storeKey = `worktree:${'"\\'.repeat(248)}:main`;
  input.operation.args.target.storeKey = storeKey;
  input.operation.args.request.seedCut.source.storeKey = storeKey;
  input.operation.args.request.home.sessionId = "a".repeat(256);
  redigest(input);
  f.admission.requestDigests.add(input.operation.args.requestDigest);
  expect((await invoke(f.root, input, f.binding)).reply).toMatchObject({ value: { outcome: { code: 2, value: null } } });
  expect(f.observations).toEqual([]);
  expect(f.committed()).toBe(0);
});

it("measures the complete reply against the current limit after a read-back", async () => {
  const wireBytes = Buffer.byteLength(`${JSON.stringify(replies.seed0)}\n`);
  const f = fixture({ afterCommit() { f.binding.agent.config.limits.replyBytes = wireBytes - 1; } });
  const result = await f.send("seed0");
  expect(result.reply).toMatchObject({ value: { outcome: { code: 3, reason: "session-row-release-reconcile", value: null } } });
  expect(f.committed()).toBe(1);
  f.binding.agent.config.limits.replyBytes = DEFAULT_LIMITS.replyBytes;
  expect((await f.send("seed0")).reply).toEqual(replies.seed0);
  expect(f.committed()).toBe(1);
});

it("keeps a read-back seed receipt when the deadline passes during the store effect", async () => {
  let tick = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => tick);
  onTestFinished(() => now.mockRestore());
  const f = fixture({ afterCommit() { tick = 30_001; } });
  expect((await f.send("seed0")).reply).toEqual(replies.seed0);
  expect(f.committed()).toBe(1);
});

it("refuses an unbound production request without opening a runtime or target", async () => {
  const root = privateRoot();
  expect((await invoke(root, requests.seed0)).reply).toMatchObject({ value: { outcome: {
    code: 1, reason: "session-row-release-unbound", value: null,
  } } });
  expect(readdirSync(root)).toEqual([]);
});

it("does not accept the release kind in legacy argv or open the legacy runtime", async () => {
  const root = privateRoot();
  expect(await invoke(root, requests.seed0.operation, undefined, true)).toEqual({ exit: 2, stderr: "Invalid agent request.\n", reply: null });
  expect(readdirSync(root)).toEqual([]);
});

it("rechecks authority at the effect boundary after looking up a step", async () => {
  const f = fixture();
  f.binding.store.readStep = async () => { f.admission.freshAuthority = false; return null; };
  expect((await f.send("seed0")).reply).toMatchObject({ value: { outcome: { value: { status: "held", code: "authority-stale" } } } });
  expect(f.calls()).toEqual([]);
  expect(f.committed()).toBe(0);
});

it("returns a safe feed collision without making it a commit receipt", async () => {
  const f = fixture();
  f.binding.store.execute = async () => replies.feedHeld.value.outcome.value as SessionRowReleaseResult;
  expect((await f.send("inspect")).reply).toEqual(replies.feedHeld);
  expect(f.committed()).toBe(0);
});

function outbound(replica: ReturnType<typeof fixture>) {
  const peer: Peer = { machineId: context.machineId, alias: "fixture-peer", node: "/fixture/node", pi: "/fixture/pi",
    cli: "/fixture/spider", core: "fixture-core", globalRoot: replica.root };
  const config: RoamConfig = { ...replica.binding.agent.config, role: "hub", machineId: context.hubMachineId, peers: [peer] };
  const request = requests.seed0 as SessionRowReleaseRequest;
  const sent: unknown[] = [];
  const transport: Transport = {
    async resolve(enrolled) { expect(enrolled).toEqual(peer); return enrolled; },
    async exec(handle, argv, { stdin, maxBytes, timeoutMs }) {
      expect(handle).toEqual(peer);
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      expect(maxBytes).toBeLessThanOrEqual(512 * 1024);
      expect(timeoutMs).toBeLessThanOrEqual(30_000);
      const input: unknown = JSON.parse(stdin!.toString("utf8"));
      sent.push(input);
      return Buffer.from(JSON.stringify((await invoke(replica.root, input, replica.binding)).reply));
    },
    bootstrapProbe: unreachable, run: unreachable, read: unreachable, write: unreachable,
  };
  return { config, transport, request, sent };
}

it("sends the exact private stdin request to the enrolled box and reads its receipt", async () => {
  const f = fixture();
  const { config, transport, request, sent } = outbound(f);
  expect(await exchangeSessionRowRelease(config, transport, request, async () => true)).toEqual(replies.seed0.value.outcome);
  expect(sent).toEqual([requests.seed0]);
  expect(f.committed()).toBe(1);
});

it("sends nothing to an incompatible peer or from a box role", async () => {
  const f = fixture();
  const { config, transport, request, sent } = outbound(f);
  await expect(exchangeSessionRowRelease(config, transport, request, async () => false)).rejects.toThrow();
  await expect(exchangeSessionRowRelease(f.binding.agent.config, transport, request, async () => true)).rejects.toThrow();
  expect(sent).toEqual([]);
  expect(f.committed()).toBe(0);
});

it("rejects a self-consistent reply for another stream on the sender", async () => {
  const f = fixture();
  const { config, transport, request } = outbound(f);
  transport.exec = async () => Buffer.from(JSON.stringify(replies.wrongStream));
  await expect(exchangeSessionRowRelease(config, transport, request, async () => true)).rejects.toThrow();
  expect(f.committed()).toBe(0);
});

it("treats an older box's invalid-arguments reply as a refusal, not a receipt", async () => {
  const f = fixture();
  const { config, transport, request } = outbound(f);
  transport.exec = async () => Buffer.from(JSON.stringify({ ok: false, refusal: {
    code: "invalid-arguments", message: "Invalid private v0 request.", nextStep: "Use the private v0 agent protocol.",
  } }));
  await expect(exchangeSessionRowRelease(config, transport, request, async () => true)).rejects.toThrow("Invalid release reply envelope");
  expect(f.committed()).toBe(0);
});

it("delivers an admitted hold to the sender without a receipt digest", async () => {
  const f = fixture();
  const { config, transport } = outbound(f);
  transport.exec = async () => Buffer.from(JSON.stringify(replies.feedHeld));
  const result = await exchangeSessionRowRelease(config, transport, requests.inspect as SessionRowReleaseRequest, async () => true);
  expect(result).toEqual(replies.feedHeld.value.outcome);
  expect(result.value).not.toHaveProperty("receiptDigest");
  expect(f.committed()).toBe(0);
});

it("keeps the sender's verified receipt when the deadline passes during exec", async () => {
  let tick = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => tick);
  onTestFinished(() => now.mockRestore());
  const f = fixture();
  const { config, transport, request } = outbound(f);
  const exec = transport.exec;
  transport.exec = async (...args) => {
    const reply = await exec(...args);
    tick = 30_001;
    return reply;
  };
  expect(await exchangeSessionRowRelease(config, transport, request, async () => true)).toEqual(replies.seed0.value.outcome);
  expect(f.committed()).toBe(1);
});

const fixtureBuild = { builtAt: "2026-12-01T00:00:00.000Z", sha: "1".repeat(40), version: "1.2.3" };
const staleBuild = { ...fixtureBuild, sha: "2".repeat(40) };
const hubId = context.hubMachineId;
const boxId = context.machineId;
// The approved offline-peer vector is outside the committed transport subset.
const offlineId = "00000000-0000-4000-8000-000000000007";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const kinds = ["child", "hub", "other-writer", "supervisor", "top-level-pi", "usage"] as const;
const identity = (kind: typeof kinds[number], pid: number) => ({ kind, pid, startIdentity: `kernel-start-${pid}` });
const fleetFact = (kind: typeof kinds[number], pid: number) => ({ ...identity(kind, pid), build: fixtureBuild, artifactSha256: sha256(kind) });

function fleetFixture() {
  const roster = Array.from({ length: 8 }, (_, i) => {
    const machineId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
    return {
      archiveSha256: sha256(`${i}:archive`), build: fixtureBuild, cliSha256: sha256(`${i}:cli`),
      loadedArtifacts: Object.fromEntries(kinds.map(kind => [kind, sha256(kind)])),
      machineId, role: i === 0 ? "hub" as const : "box" as const, routeDigest: i === 0 ? null : sha256(`${i}:route`),
    };
  });
  // The fixture has exact canonical key order before the array is reversed for input.
  const projection = { hubMachineId: hubId, participants: roster, undoEvidenceManifestDigest: sha256("private evidence"), version: 1 };
  const approvedManifestDigest = sha256(`spider/roam/release-p/v1/manifest\n${JSON.stringify(projection)}`);
  const manifest = structuredClone({ ...projection, participants: [...roster].reverse() });
  const config: RoamConfig = { enabled: true, role: "hub", machineId: hubId, hubMachineId: hubId,
    peers: roster.slice(1).map(({ machineId }, i) => ({ machineId, alias: `fixture-${i + 1}`, node: "/fixture/node",
      pi: "/fixture/pi", cli: "/fixture/spider", core: "/fixture/core", globalRoot: "/fixture/global" })),
    discoveryRoots: [], coreUnit: "core", syncMs: 120_000, intercom: disabledIntercom(), limits: { ...DEFAULT_LIMITS } };
  const observations = new Map(roster.map(({ machineId, role, routeDigest, archiveSha256, cliSha256 }) => {
    const processes = role === "hub" ? [identity("hub", 10), identity("top-level-pi", 20), identity("top-level-pi", 21)]
      : [identity("supervisor", 30)];
    // These writers are found by the holder scan, not the service/process roster.
    const holders = role === "hub" ? [identity("usage", 40), identity("other-writer", 42)]
      : machineId === boxId ? [identity("child", 41)] : [];
    const registrations = [...processes, ...holders].flatMap(row => {
      const { kind, pid, startIdentity } = row;
      if (kind !== "top-level-pi" && kind !== "child" && kind !== "usage") return [];
      return [{ kind, pid, startIdentity, probe: { kind: "live", startIdentity } as ProcessProbe }];
    });
    const routeGeneration: string | null = routeDigest === null ? null : "route-1";
    const bootIdentity: string = "boot-1";
    const census = { complete: true, digest: sha256(`${machineId}:independent census`), processes, holders, registrations };
    const member = { machineId, role, routeDigest, routeGeneration, bootIdentity, archiveSha256, cliSha256,
      sessionRowReleaseV1: 1, censusDigest: census.digest, processes: [...processes, ...holders].map(row => fleetFact(row.kind, row.pid)) };
    return [machineId, { member, routeDigest, routeGeneration, bootIdentity, census }] satisfies [string, object];
  }));
  const hub = observations.get(hubId)!;
  const box = observations.get(boxId)!;
  const offline = new Set<string>();
  const revoked = new Set<string>();
  const resolved = new Map<string, Peer>();
  const transfers: { machineId: string; kind: string }[] = [];
  const transport: Transport = {
    async resolve(peer) {
      const enrolled = config.peers.find(row => row.machineId === peer.machineId);
      if (!enrolled || offline.has(peer.machineId)) throw new Error("private offline detail");
      expect(peer).toEqual(enrolled);
      const handle = Object.freeze({ ...peer });
      resolved.set(peer.machineId, handle);
      return handle;
    },
    async exec(handle, argv) {
      // A proved route is an opaque handle, not a newly resolved or copied peer.
      expect(handle).toBe(resolved.get(handle.machineId));
      transfers.push({ machineId: handle.machineId, kind: argv[2]! });
      return Buffer.alloc(0);
    },
    bootstrapProbe: unreachable, run: unreachable, read: unreachable, write: unreachable,
  };
  let tick = 100;
  let generation = 1;
  const source = {
    manifest, approvedManifestDigest, transport, now: () => tick,
    readConfig: () => config,
    isRevoked: (machineId: string) => revoked.has(machineId),
    async observe({ machineId, peer }: Pick<DiagnosticMachine, "machineId" | "peer">) {
      if (peer) expect(peer).toBe(resolved.get(machineId));
      if (offline.has(machineId)) throw new Error("private offline detail");
      const value = observations.get(machineId);
      if (!value) return null;
      const observedGeneration = generation;
      return { ...structuredClone(value), isCurrent: () => generation === observedGeneration };
    },
  } satisfies SessionRowFleetSource;
  const advance = (ms: number) => { tick += ms; };
  const invalidate = () => { generation++; };
  return { source, config, manifest, approvedManifestDigest, observations, hub, box, offline, revoked, transport, transfers, advance, invalidate };
}

type FleetFixture = ReturnType<typeof fleetFixture>;
// Healthy legacy checks cannot witness omissions or a supervisor's loaded build.
// Keep them available so the pinned implementation can proceed, then fail at the effect assertion.
function strictWithLegacyControls(f: FleetFixture): SessionRowFleetPorts {
  const legacy = {
    targetBuild: { ...fixtureBuild, dirty: false },
    listPresence: async () => [], probeProcess: unreachable, usageWorker: async () => null, probeUsage: unreachable,
    bundledSqlite: async () => "3.45.1", sqliteCli: async () => "3.45.1", listExecutables: async () => [], executable: async () => true,
    stores: unreachable,
  };
  const { now, readConfig, manifest, approvedManifestDigest, observe, transport } = f.source;
  return {
    ...legacy, mode: "session-row-release", now, readConfig, manifest, approvedManifestDigest,
    async observe(machine: DiagnosticMachine) {
      const peer = machine.peer ? await transport.resolve(machine.peer) : null;
      const observation = await observe({ machineId: machine.machineId, peer });
      return observation && { ...observation, peer };
    },
  };
}

it.each<[string, (f: FleetFixture) => void]>([
  ["an offline enrolled box", f => { f.offline.add(offlineId); }],
  ["an omitted enrolled box", f => { f.observations.delete(offlineId); }],
  ["an unknown process start", f => { f.hub.census.registrations[0]!.probe = { kind: "unknown" }; }],
  ["an omitted top-level Mac Pi that does not hold a DB", f => { f.hub.member.processes.splice(2, 1); }],
  ["a loaded N supervisor under a P pointer", f => { f.box.member.processes[0]!.build = staleBuild; }],
  ["a stale loaded usage worker", f => { f.hub.member.processes[3]!.build = staleBuild; }],
  ["an omitted child DB writer", f => { f.box.member.processes.pop(); }],
  ["a wrong selected CLI hash", f => { f.box.member.cliSha256 = sha256("wrong cli"); }],
  ["a wrong installed archive hash", f => { f.box.member.archiveSha256 = sha256("wrong archive"); }],
  ["a wrong loaded artifact with the right stamp", f => { f.box.member.processes[0]!.artifactSha256 = sha256("wrong supervisor"); }],
  ["a stale process start for a reused PID", f => { f.box.member.processes[0]!.startIdentity = "kernel-start-old"; }],
  ["an omitted loaded hub", f => { f.hub.member.processes.shift(); f.hub.census.processes.shift(); }],
  ["an unproved holder census", f => { f.hub.census.complete = false; }],
  ["a digest that does not bind the independent census", f => { f.box.member.censusDigest = sha256("presence only"); }],
  ["a live registration absent from the census", f => { f.hub.census.processes.pop(); f.hub.member.processes.splice(2, 1); }],
  ["a holder record omitted on both sides of presence", f => { f.hub.census.registrations.pop(); f.hub.member.processes.splice(3, 1); }],
  ["a duplicate process", f => { f.box.member.processes.push(f.box.member.processes[0]!); }],
  ["a truncated process roster forced over its limit", f => { f.hub.census.holders = Array.from({ length: 513 }, (_, i) => identity("other-writer", i + 100)); }],
  ["a changed connection generation", f => { f.box.routeGeneration = "route-2"; }],
  ["an unrelated boot", f => { f.box.bootIdentity = "boot-2"; }],
])("fleet proof refuses %s before restore, activation, or transfer", async (_name, change) => {
  const f = fleetFixture();
  change(f);
  const effects: string[] = [];
  const attempt = assertCompatibleConsumers(f.config, strictWithLegacyControls(f)).then(() => { effects.push("restore", "activate", "transfer"); });
  const result = await attempt.catch(error => error);
  expect(effects).toEqual([]);
  expect(result).toEqual(expect.objectContaining({ message: expect.stringMatching(/^unsupported-consumer/) }));
});

it("pins the exact approved roster, observations, and positively verified exits", async () => {
  const f = fleetFixture();
  f.hub.census.registrations.push({ kind: "top-level-pi", pid: 99, startIdentity: "exited-pi", probe: { kind: "absent" } });
  const proof = await assertCompatibleConsumers(f.config, strictWithLegacyControls(f));
  expect(proof.round.manifestDigest).toBe(f.approvedManifestDigest);
  expect(proof.round.members.map(row => row.machineId)).toEqual([...f.observations.keys()]);
  expect(proof.round.members[0]!.processes.map(row => row.pid)).toEqual([10, 20, 21, 40, 42]);
  expect(proof.peer(boxId)).toEqual(f.config.peers[0]);
});

it.each<[string, (f: FleetFixture) => void]>([
  ["the controller's digest does not match", f => { f.manifest.undoEvidenceManifestDigest = sha256("new evidence"); }],
  ["an enrolled machine was omitted", f => { f.config.peers = f.config.peers.slice(0, -1); }],
  ["a duplicate configured machine replaced a member", f => { f.config.peers = [...f.config.peers.slice(0, -1), f.config.peers[0]!]; }],
  ["an unapproved machine replaced a member", f => { f.config.peers = [...f.config.peers.slice(0, -1), { ...f.config.peers.at(-1)!, machineId: "00000000-0000-4000-8000-000000000009" }]; }],
  ["the caller is not the hub", f => { f.config.role = "box"; }],
  ["roaming is disabled", f => { f.config.enabled = false; }],
])("does not start a fleet probe if %s", async (_name, change) => {
  const f = fleetFixture();
  change(f);
  await expect(controls.createSessionRowFleetGate(f.source).enter()).rejects.toThrow(/^unsupported-consumer/);
  expect(f.transfers).toEqual([]);
});

it.each(["restore", "apply"])("%s admits no effect when an enrolled box is offline at entry", async phase => {
  const f = fleetFixture();
  f.offline.add(offlineId);
  const effects: string[] = [];
  const attempt = async () => {
    const boundary = await controls.createSessionRowFleetGate(f.source).enter();
    return boundary(() => { effects.push(phase); });
  };
  await expect(attempt()).rejects.toThrow(/^unsupported-consumer/);
  expect(effects).toEqual([]);
  expect(f.transfers).toEqual([]);
});

it.each(["restore", "apply"])("%s re-proves the loaded fleet before every effect slice", async phase => {
  const f = fleetFixture();
  const gate = controls.createSessionRowFleetGate(f.source);
  const boundary = await gate.enter();
  const effects: string[] = [];
  const first = await boundary(proof => { effects.push(phase); return proof.round.roundId; });
  const second = await boundary(proof => { effects.push(phase); return proof.round.roundId; });
  expect(first).not.toBe(second);
  f.box.member.processes[0]!.build = staleBuild;
  await expect(boundary(() => { effects.push(phase); })).rejects.toThrow(/^unsupported-consumer/);
  expect(effects).toEqual([phase, phase]);
  expect(f.transfers).toEqual([]);
});

it("holds the admitted effect if a precise P process is replaced between rounds", async () => {
  const f = fleetFixture();
  const gate = controls.createSessionRowFleetGate(f.source);
  const beforeRestart = await gate.enter();
  f.box.census.processes[0]!.startIdentity = "kernel-start-replacement";
  f.box.member.processes[0]!.startIdentity = "kernel-start-replacement";
  f.box.member.censusDigest = f.box.census.digest = sha256("new independently observed census");
  const effects: string[] = [];
  await expect(beforeRestart(() => { effects.push("before restart"); })).rejects.toThrow(/^unsupported-consumer/);
  const afterRestart = await gate.enter();
  await afterRestart(() => { effects.push("fresh admission"); });
  expect(effects).toEqual(["fresh admission"]);
});

it.each(["request", "send"])("reconnect re-proves the peer before a session-row %s", async kind => {
  const f = fleetFixture();
  const gate = controls.createSessionRowFleetGate(f.source);
  const transfer = () => gate.transfer(boxId, peer => f.transport.exec(peer, ["roam", "agent", kind], { timeoutMs: 1000, maxBytes: 1024 }));
  await transfer();
  f.offline.add(boxId);
  await expect(transfer()).rejects.toThrow(/^unsupported-consumer/);
  f.offline.delete(boxId);
  f.box.routeGeneration = f.box.member.routeGeneration = "reconnected";
  f.box.member.sessionRowReleaseV1 = 0;
  await expect(transfer()).rejects.toThrow(/^unsupported-consumer/);
  expect(f.transfers).toEqual([{ machineId: boxId, kind }]);
  f.box.member.sessionRowReleaseV1 = 1;
  await transfer();
  expect(f.transfers).toEqual([{ machineId: boxId, kind }, { machineId: boxId, kind }]);
});

it("rejects a revoked or differently resolved peer before issuing a session-row request", async () => {
  const f = fleetFixture();
  const gate = controls.createSessionRowFleetGate(f.source);
  const transfer = () => gate.transfer(boxId, peer => f.transport.exec(peer, ["roam", "agent", "request"], { timeoutMs: 1000, maxBytes: 1024 }));
  f.revoked.add(boxId);
  await expect(transfer()).rejects.toThrow(/^unsupported-consumer/);
  f.revoked.delete(boxId);
  const resolve = f.transport.resolve;
  f.transport.resolve = async peer => peer.machineId === boxId ? { ...peer, cli: "/different/cli" } : resolve(peer);
  await expect(transfer()).rejects.toThrow(/^unsupported-consumer/);
  expect(f.transfers).toEqual([]);
});

it("expires a checked proof from the oldest observation, using monotonic time", async () => {
  const f = fleetFixture();
  const observe = f.source.observe;
  f.source.observe = async input => {
    const observation = await observe(input);
    if (input.machineId === offlineId) f.advance(2_000);
    return observation;
  };
  const boundary = await controls.createSessionRowFleetGate(f.source).enter();
  let effects = 0;
  await expect(boundary(proof => {
    f.advance(58_000);
    proof.assertCurrent();
    effects++;
    f.advance(1);
    proof.assertCurrent();
    effects++;
  })).rejects.toThrow(/^unsupported-consumer/);
  expect(effects).toBe(1);
});

it("rejects a finished observation that missed the capped proof deadline", async () => {
  const f = fleetFixture();
  const observe = f.source.observe;
  f.source.observe = async input => {
    const observation = await observe(input);
    if (input.machineId === offlineId) f.advance(30_001);
    return observation;
  };
  const gate = controls.createSessionRowFleetGate(f.source);
  await expect(gate.enter()).rejects.toThrow(/^unsupported-consumer/);
});

it.each<[string, (f: FleetFixture) => void]>([
  ["a route, boot or process invalidation", f => { f.invalidate(); }],
  ["a changed configuration", f => { f.config.syncMs++; }],
  ["a revocation", f => { f.revoked.add(boxId); }],
])("rechecks known %s immediately, even inside a fresh round", async (_name, change) => {
  const f = fleetFixture();
  const boundary = await controls.createSessionRowFleetGate(f.source).enter();
  let effects = 0;
  await expect(boundary(proof => {
    change(f);
    proof.assertCurrent();
    effects++;
  })).rejects.toThrow(/^unsupported-consumer/);
  expect(effects).toBe(0);
});
