import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { main } from "../cli";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import type { AgentPorts, Peer, RoamConfig, SessionRowReleaseArgs, SessionRowReleaseCommit, SessionRowReleaseRequest,
  SessionRowReleaseResult, Transport } from "../contracts";
import { exchangeSessionRowRelease, SESSION_ROW_RELEASE_CONTROL_BYTES, sessionRowReleaseDigest, sessionRowReleaseWorkBinding } from "../session-row-activation";
import type { SessionRowReleaseStorePorts } from "../stores";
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

function fixture({ loseReply = false, replyBytes = DEFAULT_LIMITS.replyBytes } = {}) {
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
