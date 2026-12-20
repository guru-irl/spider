import { workerPins, type Entry, type FleetRun, type Home, type Step, type TargetState } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { describe, expect, it } from "vitest";
import { actionId } from "../deploy-wire";
import { nextActions } from "../fleet-order";

const hub = "11111111-1111-4111-8111-111111111111" as Home["machine"];
const box = "22222222-2222-4222-8222-222222222222" as Home["machine"];
const homes: Home[] = [
  { sessionId: "00000000-0000-4000-8000-000000000001", machine: box, epoch: 1, owner: { pid: 10, birth: "a" }, role: "ordinary", build: "old" },
  { sessionId: "00000000-0000-4000-8000-000000000002", machine: hub, epoch: 1, owner: { pid: 20, birth: "b" }, role: "ordinary", build: "old" },
];
function fixture(): FleetRun {
  return {
    outcome: "active", sleepMs: 0, unknownMs: 0, directory: "/synthetic", spec: { version: 2, hub: hub, archiveSha256: "a".repeat(64), ...workerPins("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",{[hub]:"a".repeat(64),[box]:"b".repeat(64)}), rosterSha256: "a".repeat(64), drainBudgetMs: 120000, run: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", readyAt: 1000,
      releaseSha256: "a".repeat(64), schema: 1, runtime: "node", build: fixtureBuild, machines: [hub, box],
      homes, scopeSha256: "b".repeat(64), authoritySha256: "c".repeat(64),
      settings: { [hub]: "d".repeat(64), [box]: "e".repeat(64) } },
    specSha256: "f".repeat(64), revision: 0, deadline: 601000, lastAt: 1000,
    targets: [hub, box].map(target => ({ target, history: [], next: "preflight" })), next: ["preflight", "preflight"],
  };
}

const steps: Step[] = ["preflight", "stage", "pause", "stop", "install", "verify", "resume", "health", "restart", "adoption", "finish"];
function progressed(target: Home["machine"], next: Step | "done", session?:string): TargetState {
  const end = next === "done" ? steps.length : steps.indexOf(next);
  const history: Entry[] = steps.slice(0, end).map((step, index) => {
    const action = actionId(fixture().spec.run,target,step,fixture().specSha256,index);
    const intent = { target, action, step, ...(session && (step === "adoption" || step === "restart") ? { session } : {}) };
    return { intent, ordinal:index,nonce:hub,intentAt: 1100 + index, revision: index + 1,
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

  it("rejects duplicate owners but never schedules a stopped home", () => {
    const run = fixture();
    const extra: Home = { ...homes[1], sessionId: "extra" };
    const duplicateRun = { ...run, spec: { ...run.spec, homes: [...homes, extra] } };
    expect(nextActions(duplicateRun, [...homes, extra], 2000)).toEqual([]);
    const samePidOtherMachine = [{ ...homes[0], owner: homes[1].owner }, homes[1]];
    const validRun = { ...run, spec: { ...run.spec, homes: samePidOtherMachine } };
    expect(nextActions(validRun, samePidOtherMachine, 2000)).toHaveLength(2);
    const absent = [{ ...homes[0], owner: null }, homes[1]];
    const original = { ...run, spec: { ...run.spec, homes: absent } };
    expect(nextActions(original, absent, 2000).map(a => a.target)).not.toContain(box);
  });

  it("does not infer absence from a missing observation or accept an unexpected owner", () => {
    const run = fixture();
    expect(nextActions(run, homes.slice(0, 1), 2000)).toEqual([]);
    const changed = [{ ...homes[0], owner: { pid: 99, birth: "new" } }, homes[1]];
    expect(nextActions(run, changed, 2000).map(a => a.target)).not.toContain(box);
  });

  it("allows overtime but refuses clock rewind", () => {
    const run = fixture();
    expect(nextActions(run, homes, run.deadline)).toHaveLength(2);
    expect(nextActions(run, homes, run.lastAt - 1)).toEqual([]);
  });

  it("gates stage and pause globally and the hub behind the boxes", () => {
    const plan = (a: Step, b: Step) => nextActions(withStates(fixture(), [progressed(hub,a),progressed(box,b)]),homes,2000);
    expect(plan("stage","preflight").map(a => a.step)).toEqual(["preflight"]);
    const mixed = plan("stage","pause");
    const stopsBeforeAllStages = mixed.filter(a => a.step === "pause" || a.step === "stop").length;
    expect(stopsBeforeAllStages).toBe(0);
    expect(mixed.map(a => a.target)).toEqual([hub]);
    expect(plan("pause","pause").map(a => a.target)).toEqual([box]);
  });

  it("requires owner absence before install and a new build before adoption", () => {
    const plan = (step:Step, home:Home) => nextActions(withStates(fixture(), [progressed(hub,"pause"),progressed(box,step,"00000000-0000-4000-8000-000000000001")]), [home,homes[1]],2000);
    expect(plan("install",homes[0])).toEqual([]);
    expect(plan("install",{...homes[0],owner:null})).toMatchObject([{target:box,step:"install"}]);
    expect(plan("adoption",homes[0])).toEqual([]);
    expect(plan("adoption",{...homes[0],owner:{pid:10,birth:"new"},build:"dd8901f@2026-01-01T00:00:00.000Z v1.2.3"})).toMatchObject([{target:box,step:"adoption"}]);
    expect(plan("adoption",{...homes[0],owner:{pid:44,birth:"new"}})).toEqual([]);
    expect(plan("adoption",{...homes[0],owner:{pid:44,birth:"new"},build:"dd8901f@2026-01-01T00:00:00.000Z v1.2.3"})).toMatchObject([{target:box,step:"adoption",session:"00000000-0000-4000-8000-000000000001"}]);
  });

  it("keeps unrelated work eligible but never upgrades the hub past an unaccounted box", () => {
    const third = "33333333-3333-4333-8333-333333333333";
    const orig = fixture();
    const run = {...orig,spec:{...orig.spec,machines:[hub,box,third]}};
    const intent = {target:box,action:"a".repeat(64),step:"install" as const};
    for (const result of [null,{...intent,kind:"failed" as const,reason:"explicit-failure" as const}]) {
      const state = progressed(box,"install");
      const failed:TargetState = {...state,history:[...state.history,{intent,ordinal:4,nonce:hub,result,intentAt:1200,revision:6}],next:result ? "hold":"observe"};
      const plan = (next:Step|"done") => nextActions(withStates(run,[progressed(hub,"pause"),failed,progressed(third,next)]),homes,2000);
      expect(plan("resume")).toMatchObject([{target:third,step:"resume"}]);
      expect(plan("done").map(a => a.target)).toEqual(result ? [hub] : []);
    }
  });
});

it("orders the final hub restart after every other hub adoption", () => {
  const saved = {...homes[1],sessionId:"00000000-0000-4000-8000-000000000003",role:"controller" as const,owner:{pid:33,birth:"c"}};
  const run = fixture();
  run.spec = {...run.spec,homes:[saved,...homes]};
  const normal = {...homes[1],build:"dd8901f@2026-01-01T00:00:00.000Z v1.2.3",owner:{pid:22,birth:"b2"}};
  const stopped = {...saved,owner:null};
  const done = progressed(box,"done",homes[0].sessionId);
  const waiting = progressed(hub,"adoption",normal.sessionId);
  const check = (t:TargetState) => nextActions(withStates(run,[t,done]),[homes[0],normal,stopped],2000);
  expect(check(waiting)).toMatchObject([{step:"adoption",session:normal.sessionId}]);
  const adopted = progressed(hub,"finish",normal.sessionId);
  expect(check({...adopted,next:"restart"})).toMatchObject([{step:"restart",session:saved.sessionId}]);
});
