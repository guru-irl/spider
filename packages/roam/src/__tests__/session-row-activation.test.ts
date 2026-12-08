import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { main } from "../cli";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import type { AgentPorts, SessionRowReleaseArgs, SessionRowReleaseCommit, SessionRowReleaseResult } from "../contracts";
import type { SessionRowReleaseStorePorts } from "../stores";
import pinned from "./fixtures/session-row-release.json";

const { context, requests, replies } = pinned;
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
    stdin: Buffer.from(text), v0: { sessionRowRelease: binding },
  });
  return { exit, stderr, reply: JSON.parse(stdout) as unknown };
}

function fixture({ loseReply = false, replyBytes = DEFAULT_LIMITS.replyBytes } = {}) {
  const root = privateRoot();
  const file = join(root, "private-effects.sqlite");
  function db<T>(use: (db: DatabaseSync) => T): T {
    const handle = new DatabaseSync(file);
    try { return use(handle); } finally { handle.close(); }
  }
  db(handle => handle.exec(`CREATE TABLE steps (work TEXT, step INTEGER, receipt TEXT NOT NULL, PRIMARY KEY (work, step));`));
  let dispatched: string[] = [];
  const observations: string[] = [];
  const admission = {
    ...context,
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
    async readPin(key) { observations.push(key); return context.linkedStores.find(pin => pin.storeKey === key) ?? null; },
    async readHome(sessionId) { return context.home.sessionId === sessionId ? context.home : null; },
    async readStep(_target, request, index) {
      if (!("step" in request)) return null;
      const row = db(handle => handle.prepare("SELECT receipt FROM steps WHERE work=? AND step=?").get(request.step.workId, index));
      return row ? JSON.parse(String(row.receipt)) as SessionRowReleaseCommit : null;
    },
    async execute(input: SessionRowReleaseArgs, target) {
      dispatched.push(input.requestDigest);
      const known = byDigest.get(input.requestDigest);
      if (!known) throw new Error("No admitted fixture work at this digest");
      const expected = requests[known.key as RequestName].operation.args;
      expect(input).toEqual(expected);
      expect(target).toEqual(known.value.target);
      if ("step" in input.request && "receiptDigest" in known.value) {
        const { step } = input.request;
        // A real committed effect survives the lost reply and the next handle open.
        db(handle => handle.prepare("INSERT INTO steps VALUES(?,?,?)").run(step.workId, step.index, JSON.stringify(known.value)));
        if (loseReply) { loseReply = false; throw new Error("Lost acknowledgement"); }
      }
      return known.value as SessionRowReleaseResult;
    },
  } satisfies SessionRowReleaseStorePorts };
  return { root, binding, admission, observations, calls: () => dispatched, resetCalls: () => { dispatched = []; },
    committed: () => db(handle => handle.prepare("SELECT count(*) AS n FROM steps").get()?.n ?? 0),
    send: (name: RequestName) => invoke(root, requests[name], binding) };
}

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
