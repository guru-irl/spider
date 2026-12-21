import { describe, expect, it } from "vitest";
import { nextActions } from "../fleet-order";
import type { Entry, FleetRun, Home, Step, TargetState } from "../fleet-record";

const hub = "11111111-1111-4111-8111-111111111111" as Home["machine"];
const box = "22222222-2222-4222-8222-222222222222" as Home["machine"];
const homes: Home[] = [
  { sessionId: "alpha", machine: box, epoch: 1, owner: { pid: 10, birth: "a" }, role: "ordinary", build: "old" },
  { sessionId: "beta", machine: hub, epoch: 1, owner: { pid: 20, birth: "b" }, role: "ordinary", build: "old" },
];
function fixture(): FleetRun {
  return {
    directory: "/synthetic", spec: { version: 1, run: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", readyAt: 1000,
      releaseSha256: "a".repeat(64), schema: 1, runtime: "node", build: "new", machines: [hub, box],
      homes, scopeSha256: "b".repeat(64), authoritySha256: "c".repeat(64),
      settings: { [hub]: "d".repeat(64), [box]: "e".repeat(64) } },
    specSha256: "f".repeat(64), revision: 0, deadline: 601000, lastAt: 1000,
    targets: [hub, box].map(target => ({ target, history: [], next: "preflight" })), next: ["preflight", "preflight"],
  };
}

const steps: Step[] = ["preflight", "backup", "delivery", "pause", "stop", "install", "verify", "resume", "adoption"];
function progressed(target: Home["machine"], next: Step | "done", session = "beta"): TargetState {
  const end = next === "done" ? steps.length : steps.indexOf(next);
  const history: Entry[] = steps.slice(0, end).map((step, index) => {
    const action = `${target.slice(0, 8)}-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const intent = { target, action, step, ...(step === "adoption" ? { session } : {}) };
    return { intent, intentAt: 1100 + index, revision: index + 1,
      result: { ...intent, kind: "success", digest: "a".repeat(64) } };
  });
  return { target, next, history };
}
function withStates(run: FleetRun, targets: TargetState[]): FleetRun {
  let revision = 0;
  const revised = targets.map(t => ({ ...t, history: t.history.map(e => ({ ...e, revision: ++revision })) }));
  const lastAt = Math.max(run.lastAt, ...revised.flatMap(t => t.history.map(e => e.intentAt)));
  return { ...run, revision, lastAt, targets: revised, next: revised.map(t => t.next) };
}

describe("fleet scheduling", () => {
  it("schedules independent swapped homes together, not a fixed hub first", () => {
    const actions = nextActions(fixture(), homes, 2000);
    expect(actions.map(a => a.target).sort()).toEqual([hub, box].sort());
    expect(actions.map(a => a.step)).toEqual(["preflight", "preflight"]);
    expect(new Set(actions.map(a => a.operationId)).size).toBe(2);
    expect(actions).toEqual(nextActions(fixture(), homes, 2000));
  });

  it("rejects missing, duplicate, moved and changed-epoch homes", () => {
    const run = fixture();
    const cases = [homes.slice(1), [...homes, homes[0]],
      [{ ...homes[0], machine: hub }, homes[1]],
      [{ ...homes[0], epoch: 2 }, homes[1]]];
    for (const observed of cases) expect(nextActions(run, observed, 2000)).toEqual([]);
  });

  it("rejects duplicate owners but accepts an explicitly absent home", () => {
    const run = fixture();
    const extra: Home = { ...homes[1], sessionId: "extra" };
    const duplicateRun = { ...run, spec: { ...run.spec, homes: [...homes, extra] } };
    expect(nextActions(duplicateRun, [...homes, extra], 2000)).toEqual([]);
    const samePidOtherMachine = [{ ...homes[0], owner: homes[1].owner }, homes[1]];
    const validRun = { ...run, spec: { ...run.spec, homes: samePidOtherMachine } };
    expect(nextActions(validRun, samePidOtherMachine, 2000)).toHaveLength(2);
    const absent = [{ ...homes[0], owner: null }, homes[1]];
    const original = { ...run, spec: { ...run.spec, homes: absent } };
    expect(nextActions(original, absent, 2000).map(a => a.target).sort()).toEqual([hub, box].sort());
  });

  it("does not infer absence from a missing observation or accept an unexpected owner", () => {
    const run = fixture();
    expect(nextActions(run, homes.slice(0, 1), 2000)).toEqual([]);
    const changed = [{ ...homes[0], owner: { pid: 99, birth: "new" } }, homes[1]];
    expect(nextActions(run, changed, 2000).map(a => a.target)).not.toContain(box);
  });

  it("does not issue effects after expiry or clock rewind", () => {
    const run = fixture();
    expect(nextActions(run, homes, run.deadline)).toEqual([]);
    expect(nextActions(run, homes, run.lastAt - 1)).toEqual([]);
  });

  it("leaves an uncertain or failed install fenced without blocking an unrelated machine", () => {
    const run = fixture();
    const install = progressed(hub, "install");
    const intent = { target: hub, action: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", step: "install" as const };
    const failed: Entry = { intent, intentAt: 1200, revision: 6,
      result: { ...intent, kind: "failed", reason: "explicit-failure" } };
    for (const result of [failed, { ...failed, result: null }]) {
      const target = { ...install, history: [...install.history, result], next: result.result ? "hold" as const : "observe" as const };
      expect(nextActions(withStates(run, [target, progressed(box, "preflight")]), homes, 2000)
        .map(a => a.target)).toEqual([box]);
    }
    const misleading = { ...install, history: [...install.history, failed], next: "resume" as const };
    const stopped = [homes[0], { ...homes[1], owner: null }];
    expect(nextActions(withStates(run, [misleading, progressed(box, "preflight")]), stopped, 2000)
      .map(a => a.target)).toEqual([box]);
  });

  it("waits for the stopped owner to be absent before install", () => {
    const run = withStates(fixture(), [progressed(hub, "install"), progressed(box, "preflight")]);
    expect(nextActions(run, homes, 2000).map(a => a.target)).toEqual([box]);
    const stopped = [homes[0], { ...homes[1], owner: null }];
    expect(nextActions(run, stopped, 2000).map(a => a.target).sort()).toEqual([hub, box].sort());
  });

  it("allows a target with no homes to complete machine-level adoption", () => {
    const run = fixture();
    const empty = { ...run, spec: { ...run.spec, homes: [homes[0]] } };
    const states = withStates(empty, [progressed(hub, "adoption"), progressed(box, "preflight")]);
    const actions = nextActions(states, [homes[0]], 2000);
    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: hub, step: "adoption" }),
      expect.objectContaining({ target: box, step: "preflight" }),
    ]));
    expect(actions.find(a => a.target === hub)?.session).toBeUndefined();
  });

  it("waits for all target homes before requesting adoption proof", () => {
    const gamma: Home = { sessionId: "gamma", machine: hub, epoch: 1,
      owner: { pid: 30, birth: "c" }, role: "ordinary", build: "old" };
    const run = fixture();
    const initial = { ...run, spec: { ...run.spec, homes: [...homes, gamma] } };
    const states = withStates(initial, [progressed(hub, "adoption"), progressed(box, "preflight")]);
    const census = [homes[0], { ...homes[1], owner: { pid: 21, birth: "b2" }, build: "new" },
      { ...gamma, owner: null }];
    expect(nextActions(states, census, 2000).map(a => a.target)).toEqual([box]);
  });

  it("adopts each session at most once and defers the controller proof", () => {
    const gamma: Home = { sessionId: "gamma", machine: hub, epoch: 1,
      owner: { pid: 30, birth: "c" }, role: "controller", build: "old" };
    const run = fixture();
    const initial = { ...run, spec: { ...run.spec, homes: [...homes, gamma] } };
    const adopted = progressed(hub, "done", "beta");
    const hubNext: TargetState = { ...adopted, next: "adoption" };
    const census = [homes[0], { ...homes[1], owner: { pid: 21, birth: "b2" }, build: "new" },
      { ...gamma, owner: { pid: 31, birth: "c2" }, build: "new" }];
    const pending = withStates(initial, [hubNext, progressed(box, "preflight")]);
    expect(nextActions(pending, census, 2000).map(a => a.target)).toEqual([box]);
    const done = withStates(initial, [hubNext, progressed(box, "done", "alpha")]);
    const current = [{ ...census[0], owner: { pid: 11, birth: "a2" }, build: "new" }, ...census.slice(1)];
    const actions = nextActions(done, current, 2000);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ target: hub, step: "adoption", session: "gamma" });
  });
});
