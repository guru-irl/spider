import { piSessionId } from "./deploy-session-fixture";
import { workerPins, openRun, type FleetSpec } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { linkSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test, expect, vi } from "vitest";
import { actionId, parseRequest, type Phase } from "../deploy-wire";
import { advance, foldReceipt } from "../fleet-step";

vi.mock("@spider/herdr/sessions/id-lock", () => ({ localBootId: async () => "00000000-0000-4000-8000-000000000009" }));

const runId = "00000000-0000-4000-8000-000000000001";
const targets = ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"];
const id = (target:string, step:Phase="preflight", ordinal=0) => actionId(runId,target,step,"a".repeat(64),ordinal);
const actions = targets.map(target => id(target));
const ok = { ok: true } as const;
function proofs(at = Date.now()) {
  return {census:{homes:[]},reservation:ok,authority:ok,compatibility:ok,
    sites:new Map(targets.map(target => [target,{at,inhibition:ok,routerHandoff:ok,reloadDrain:ok}]))};
}
function denied(key:string,reason:string) {
  const p = proofs(2000), failure = {ok:false,reason};
  if (key in p) return {...p,[key]:failure};
  for (const site of p.sites.values()) Object.assign(site,{[key]:failure});
  return p;
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "fleet-step-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "outbox"), { mode: 0o700 });
  let state: any = { directory, outcome:"active", spec: { version: 2, hub: targets[0], archiveSha256: "a".repeat(64), ...workerPins(runId,Object.fromEntries(targets.map(m=>[m,"a".repeat(64)]))), rosterSha256: "a".repeat(64), drainBudgetMs: 120000, run: runId, readyAt: 1000, releaseSha256: "b".repeat(64), schema: 1, runtime: "node", build: fixtureBuild, machines: targets, homes: [], scopeSha256: "c".repeat(64), authoritySha256: "d".repeat(64), settings: Object.fromEntries(targets.map(t => [t, "e".repeat(64)])) }, specSha256: "a".repeat(64), revision: 0, deadline: 601000, lastAt: 1000, targets: targets.map(target => ({ target, history: [], next: "preflight" })), next: ["preflight", "preflight"] };
  let crash = false;
  const ports: any = {
    now: () => 2000,
    preconditions: async () => proofs(2000),
    openRun: async () => structuredClone(state),
    transition: async (_dir: string, rev: number, event: any) => {
      if (state.revision !== rev) throw new Error("revision-conflict");
      const target = state.targets.find((t: any) => t.target === event.target);
      if (event.kind === "intent") target.history.push({ ordinal:target.history.length, nonce:"00000000-0000-4000-8000-000000000009", intent: { target: event.target, action: event.action, step: event.step }, intentAt: 2000, revision: rev + 1, result: null });
      else target.history.at(-1).result = event;
      target.next = event.kind === "unpublished" ? event.step : event.kind === "intent" || event.kind === "observe" ? "observe" : "hold";
      state.revision++; state.lastAt = 2000;
      if (crash) { crash = false; throw new Error("crash"); }
      return structuredClone(state);
    },
    nextActions: (run: any) => run.targets.filter((t: any) => t.next === "preflight").map((t: any) => ({ target: t.target, operationId: actions[targets.indexOf(t.target)], step: "preflight" })),
    readback: () => ({}), observeAction: async () => null,
    verifyReceipt: () => { throw new Error("unexpected"); },
  };
  return { directory, ports, read: () => structuredClone(state), crashAfterIntent: () => { crash = true; } };
}
test("recovers an interrupted intent without a duplicate instruction and advances another target", async () => {
  const f = fixture();
  f.crashAfterIntent();
  await expect(advance(f.read(), undefined, f.ports)).rejects.toThrow();
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([]);
  const result = await advance(f.read(), undefined, f.ports);
  expect(result.targets[0].history).toHaveLength(1);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([`${actions[1]}.json`]);
  expect(JSON.parse(readFileSync(join(f.directory, "outbox", `${actions[1]}.json`), "utf8"))).toMatchObject({ run: runId, target: targets[1], action: actions[1], step: "preflight" });
});

test("creates the private outbox when a new run has none", async () => {
  const f = fixture();
  rmSync(join(f.directory, "outbox"), { recursive: true });
  const run = await advance(f.read(), undefined, f.ports);
  expect(run.targets.map((t: any) => t.history.length)).toEqual([1, 1]);
  expect(readdirSync(join(f.directory, "outbox")).sort()).toEqual(actions.map(a => `${a}.json`).sort());
});

test("does not treat a non-boolean proof as an authorized reservation", async () => {
  const f = fixture();
  const base = f.ports.preconditions;
  f.ports.preconditions = async () => ({ ...await base(), reservation: { ok: "yes" } });
  const run = await advance(f.read(), undefined, f.ports);
  expect(run.refusal).toBe("reservation-lost");
  expect(run.revision).toBe(0);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([]);
});

test("an uncertain publication never overwrites an instruction or blocks an independent target", async () => {
  const f = fixture();
  writeFileSync(join(f.directory, "outbox", `${actions[0]}.json`), "previous", { mode: 0o600 });
  const run = await advance(f.read(), undefined, f.ports);
  expect(run.targets[0].history[0].result).toMatchObject({ kind: "observe", reason: "unknown-effect" });
  expect(readFileSync(join(f.directory, "outbox", `${actions[0]}.json`), "utf8")).toBe("previous");
  expect(readdirSync(join(f.directory, "outbox")).sort()).toEqual(actions.map(a => `${a}.json`).sort());
});

test.each(["reservation", "authority", "compatibility", "inhibition", "routerHandoff", "reloadDrain"]) ("preserves the refusal reason from %s", async key => {
  const f = fixture();
  f.ports.preconditions = async () => denied(key,"observation-missing");
  expect((await advance(f.read(), undefined, f.ports)).refusal).toBe("observation-missing");
});
test.each([
  ["reservation", "reservation-lost"], ["authority", "not-authorized"],
  ["compatibility", "incompatible"], ["inhibition", "observation-missing"],
  ["routerHandoff", "observation-missing"], ["reloadDrain", "observation-missing"],
])("refuses a failed %s check before any intent", async (key, reason) => {
  const f = fixture();
  f.ports.preconditions = async () => denied(key,"unverified");
  const run = await advance(f.read(), undefined, f.ports);
  expect(run.refusal).toBe(reason);
  expect(run.revision).toBe(0);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([]);
});
test.each(["preflight", "stage", "pause", "stop", "install", "verify", "resume", "health", "restart", "adoption", "finish"])("does not replay an interrupted %s intent", async step => {
  const f = fixture();
  const next = f.ports.nextActions;
  f.ports.nextActions = (run: any) => next(run).map((a: any) => ({ ...a, step,operationId:id(a.target,step as Phase) }));
  f.crashAfterIntent();
  await expect(advance(f.read(), undefined, f.ports)).rejects.toThrow();
  const run = await advance(f.read(), undefined, f.ports);
  expect(run.targets[0].history).toHaveLength(1);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([`${id(targets[1],step as Phase)}.json`]);
  await advance(f.read(), undefined, f.ports);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([`${id(targets[1],step as Phase)}.json`]);
});
test("refuses stale census even in overtime, and rewind without extending the window", async () => {
  const f = fixture();
  f.ports.preconditions = async () => proofs(2001);
  expect((await advance(f.read(), undefined, f.ports)).refusal).toBe("stale");
  f.ports.preconditions = async () => proofs(-118001);
  expect((await advance(f.read(), undefined, f.ports)).refusal).toBe("stale");
  f.ports.now = () => 601000;
  expect((await advance(f.read(), undefined, f.ports)).refusal).toBe("stale");
  f.ports.now = () => 999;
  expect((await advance(f.read(), undefined, f.ports)).refusal).toBe("clock-uncertain");
  expect(f.read().revision).toBe(0);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([]);
});
test("an unpublished intent is rolled back after authorization flaps, then can be retried", async () => {
  const f = fixture(), base = f.ports.preconditions, next = f.ports.nextActions;
  f.ports.nextActions = (run: any) => next(run).filter((a: any) => a.target === targets[0]);
  let calls = 0;
  f.ports.preconditions = async () => ({ ...await base(), authority: ++calls === 1 ? ok : { ok: false, reason: "not-authorized" } });
  const run = await advance(f.read(), undefined, f.ports);
  expect(run.refusal).toBe("not-authorized");
  expect(run.targets[0].history[0].result).toMatchObject({ kind: "unpublished" });
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([]);
  f.ports.preconditions = base;
  f.ports.nextActions = (state: any) => next(state).filter((a: any) => a.target === targets[0]).map((a: any) => ({ ...a, operationId: id(targets[0],"preflight",1) }));
  const retried = await advance(f.read(), undefined, f.ports);
  expect(retried.targets[0].history).toHaveLength(2);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([`${id(targets[0],"preflight",1)}.json`]);
});
test("a failure before publication permits a later retry", async () => {
  const f = fixture(), next = f.ports.nextActions;
  f.ports.nextActions = (run: any) => next(run).filter((a: any) => a.target === targets[0]);
  rmSync(join(f.directory, "outbox"), { recursive: true });
  writeFileSync(join(f.directory, "outbox"), "not a directory");
  const failed = await advance(f.read(), undefined, f.ports);
  expect(failed.targets[0].history[0].result).toMatchObject({ kind: "unpublished" });
  rmSync(join(f.directory, "outbox")); mkdirSync(join(f.directory, "outbox"), { mode: 0o700 });
  f.ports.nextActions = (run: any) => next(run).filter((a: any) => a.target === targets[0]).map((a: any) => ({ ...a, operationId: id(targets[0],"preflight",1) }));
  await advance(f.read(), undefined, f.ports);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([`${id(targets[0],"preflight",1)}.json`]);
});
test("a failed install cannot be reconciled into a restart while another target can proceed", async () => {
  const f = fixture(), next = f.ports.nextActions;
  f.ports.nextActions = (run: any) => next(run).filter((a: any) => a.target === targets[0]).map((a: any) => ({ ...a, step: "install",operationId:id(targets[0],"install") }));
  await advance(f.read(), undefined, f.ports);
  f.ports.nextActions = next;
  f.ports.observeAction = async () => ({ action: id(targets[0],"install"), target: targets[0], at: 2000, job: "job", digest: "b".repeat(64), facts: {} });
  f.ports.verifyReceipt = (_run: any, s: any) => ({ target: s.target, action: s.action, step: "install", kind: "failed", reason: "explicit-failure" });
  const selection = { target: targets[0], action: id(targets[0],"install"), reference: `${targets[0]}.${id(targets[0],"install")}.json` };
  const run = await advance(f.read(), selection, f.ports);
  expect(run.targets[0].history[0].result).toMatchObject({ kind: "failed", reason: "explicit-failure" });
  expect(readdirSync(join(f.directory, "outbox")).sort()).toEqual([id(targets[0],"install"),actions[1]].map(a => `${a}.json`).sort());
  await expect(advance(f.read(), selection, f.ports)).rejects.toThrow("receipt-invalid");
  expect(f.read().targets[0].history).toHaveLength(1);
});

test("the default proof source refuses rather than scheduling when unwired", async () => {
  const f = fixture();
  const { preconditions: _source, ...providers } = f.ports;
  const run = await advance(f.read(), undefined, providers);
  expect(run.refusal).toBe("unavailable");
  expect(run.revision).toBe(0);
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([]);
});

test("rechecks freshness after the proof source settles", async () => {
  const f = fixture(), base = f.ports.preconditions; let now = 2000, calls = 0; f.ports.now = () => now;
  f.ports.preconditions = async () => { const p = await base(); if (++calls === 2) now = 601000; return p; };
  const run = await advance(f.read(), undefined, f.ports); expect(run.refusal).toBe("stale");
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([]);
});
test("unexpected provider errors do not expose private text", async () => {
  const f = fixture(); f.ports.openRun = async () => { throw new Error("private detail"); };
  await expect(advance(f.read(), undefined, f.ports)).rejects.toThrow(/^unavailable$/);
});


test("a real record and scheduler retry a proven-unpublished intent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fleet-retry-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const spec: FleetSpec = { version: 2, hub: targets[0], archiveSha256: "a".repeat(64), ...workerPins(runId,{[targets[0]]:"a".repeat(64)}), rosterSha256: "a".repeat(64), drainBudgetMs: 120000, run: runId, readyAt: Date.now() - 1000, releaseSha256: "b".repeat(64), schema: 1, runtime: "node", build: fixtureBuild, machines: [targets[0]], homes: [], scopeSha256: "c".repeat(64), authoritySha256: "d".repeat(64), settings: { [targets[0]]: "e".repeat(64) } };
  const base = () => proofs(Date.now());
  let calls = 0;
  const preconditions = async () => ({ ...base(), authority: ++calls === 2 ? { ok: false as const, reason: "not-authorized" } : ok });
  const first = await advance(await openRun(directory, spec), undefined, { preconditions });
  expect(first.refusal).toBe("not-authorized");
  expect(first.targets[0].history[0].result).toMatchObject({ kind: "unpublished" });
  const retry = await advance(first, undefined, { preconditions });
  expect(retry.targets[0].history).toHaveLength(2);
  expect(retry.targets[0].next).toBe("observe");
  const files = readdirSync(join(directory, "outbox"));
  expect(files).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(directory, "outbox", files[0]), "utf8"))).toMatchObject({ run: runId, target: targets[0], step: "preflight" });
});


test("real publication failure before linking can be retried after repair", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fleet-repair-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const spec: FleetSpec = { version: 2, hub: targets[0], archiveSha256: "a".repeat(64), ...workerPins(runId,{[targets[0]]:"a".repeat(64)}), rosterSha256: "a".repeat(64), drainBudgetMs: 120000, run: runId, readyAt: Date.now() - 1000, releaseSha256: "b".repeat(64), schema: 1, runtime: "node", build: fixtureBuild, machines: [targets[0]], homes: [], scopeSha256: "c".repeat(64), authoritySha256: "d".repeat(64), settings: { [targets[0]]: "e".repeat(64) } };
  const preconditions = async () => proofs(Date.now());
  writeFileSync(join(directory, "outbox"), "not a directory");
  const failed = await advance(await openRun(directory, spec), undefined, { preconditions });
  expect(failed.targets[0].history[0].result).toMatchObject({ kind: "unpublished" });
  rmSync(join(directory, "outbox"));
  const retry = await advance(await openRun(directory), undefined, { preconditions });
  expect(retry.targets[0].history).toHaveLength(2);
  expect(readdirSync(join(directory, "outbox"))).toHaveLength(1);
});


test("a receipt cannot reclassify a published intent as unpublished", async () => {
  const f = fixture(), next = f.ports.nextActions;
  f.ports.nextActions = (run: any) => next(run).filter((a: any) => a.target === targets[0]);
  await advance(f.read(), undefined, f.ports);
  f.ports.verifyReceipt = (_run: any, s: any) => ({ target: s.target, action: s.action, step: "preflight", kind: "unpublished" });
  const selection = { target: targets[0], action: actions[0], reference: `${targets[0]}.${actions[0]}.json` };
  await expect(advance(f.read(), selection, f.ports)).rejects.toThrow("receipt-invalid");
  expect(f.read().targets[0].history[0].result).toBeNull();
  expect(readdirSync(join(f.directory, "outbox"))).toEqual([`${actions[0]}.json`]);
});


test.each(["owner", "build", "epoch", "missing"]) ("does not publish when refreshed census changes %s", async changed => {
  const directory = mkdtempSync(join(tmpdir(), "fleet-refresh-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const home = { sessionId: piSessionId(), machine: targets[0], epoch: 1, owner: { pid: 10, birth: "old" }, role: "ordinary" as const, build: "old" };
  const spec: FleetSpec = { version: 2, hub: targets[0], archiveSha256: "a".repeat(64), ...workerPins(runId,{[targets[0]]:"a".repeat(64)}), rosterSha256: "a".repeat(64), drainBudgetMs: 120000, run: runId, readyAt: Date.now() - 1000, releaseSha256: "b".repeat(64), schema: 1, runtime: "node", build: fixtureBuild, machines: [targets[0]], homes: [home], scopeSha256: "c".repeat(64), authoritySha256: "d".repeat(64), settings: { [targets[0]]: "e".repeat(64) } };
  let calls = 0;
  const preconditions = async () => {
    calls++;
    const revised = changed === "owner" ? { ...home, owner: null } : changed === "build" ? { ...home, build: "other" } : { ...home, epoch: 2 };
    return {...proofs(),census:{homes:calls === 1 ? [home] : changed === "missing" ? [] : [revised]}};
  };
  const run = await advance(await openRun(directory, spec), undefined, { preconditions });
  expect(run.refusal).toBe("owner-drift");
  expect(run.targets[0].history[0].result).toMatchObject({ kind: "unpublished" });
  expect(readdirSync(directory)).not.toContain("outbox");
});

test("pins canonical grants in overtime and serializes sibling receipts against their original intents", async () => {
  const f = fixture();
  const start = await openRun(f.directory,{...f.read().spec,readyAt:Date.now()-610000});
  const preconditions = async () => proofs();
  const run = await advance(start,undefined,{preconditions});
  const receipts = run.targets.map(t => {
    const entry = t.history[0];
    const bytes = readFileSync(join(run.directory,"outbox",`${entry.intent.action}.json`));
    expect(parseRequest(bytes)).toMatchObject({...entry.intent,nonce:entry.nonce,revision:entry.revision,ordinal:0,role:"act",specSha256:run.specSha256});
    return {...entry.intent,kind:"success" as const,digest:"c".repeat(64)};
  });
  await Promise.all(receipts.map(e => foldReceipt(run,e)));
  const done = await openRun(f.directory);
  expect(done.next).toEqual(["stage","stage"]);
  expect((await foldReceipt(run,receipts[0])).revision).toBe(done.revision);
  await expect(foldReceipt(run,{...receipts[0],digest:"b".repeat(64)})).rejects.toThrow();
  await expect(advance(start,undefined,{preconditions})).rejects.toThrow("revision-conflict");
});

test("a changed revision during the final proof never gets a stale grant", async () => {
  const f = fixture();
  const base = f.ports.preconditions;
  let calls = 0;
  f.ports.preconditions = async () => {
    if (++calls === 2) await f.ports.transition(f.directory,1,{...f.read().targets[0].history[0].intent,kind:"failed",reason:"explicit-failure"});
    return base();
  };
  await expect(advance(f.read(),undefined,f.ports)).rejects.toThrow("revision-conflict");
  expect(readdirSync(join(f.directory,"outbox"))).toEqual([]);
});

test("a stale observer on one target does not suppress its sibling", async () => {
  const f = fixture(), next = f.ports.nextActions;
  f.ports.nextActions = (run:any) => next(run).filter((a:any) => a.target === targets[0]);
  await advance(f.read(),undefined,f.ports);
  f.ports.nextActions = next;
  f.ports.observeAction = async () => {throw Error("stale");};
  const run = await advance(f.read(),{target:targets[0],action:actions[0],reference:`${targets[0]}.${actions[0]}.json`},f.ports);
  expect(run.targets[0].history[0].result).toMatchObject({kind:"hold",reason:"stale"});
  expect(readdirSync(join(f.directory,"outbox")).sort()).toEqual(actions.map(a => `${a}.json`).sort());
});

test.each(["ready", "denied", "exception"])("a sibling receipt during final proof leaves the grant accounted for: %s", async proof => {
  const f = fixture();
  const start = await openRun(f.directory, {...f.read().spec, readyAt: Date.now()-1000});
  const fresh = async () => proofs();
  const first = await advance(start, undefined, {preconditions:fresh, nextActions: run => run.targets[0].history.length ? [] :
    [{target:targets[0], step:"preflight", operationId:actionId(runId,targets[0],"preflight",run.specSha256,0)}]});
  const run = await advance(first, undefined, {preconditions: async current => {
    if (current.revision !== first.revision+1) return fresh();
    await foldReceipt(first, {...first.targets[0].history[0].intent,kind:"success",digest:"b".repeat(64)});
    if (proof === "exception") throw Error();
    return {...await fresh(), authority:proof === "ready" ? ok : {ok:false as const, reason:"not-authorized"}};
  }});
  expect(run.targets[0].history[0].result?.kind).toBe("success");
  const entry = run.targets[1].history[0];
  const files = readdirSync(join(f.directory,"outbox"));
  if (proof === "ready") expect(files).toContain(`${entry.intent.action}.json`);
  else {
    expect(files).toHaveLength(1);
    expect(entry.result?.kind).toBe("unpublished");
  }
});

test.each(["inhibition","routerHandoff","reloadDrain","stale","missing"])("a site with %s proof trouble does not stop a sibling", async key => {
  const f = fixture();
  const base = f.ports.preconditions;
  f.ports.preconditions = async () => {
    const p = await base();
    const good = {at:2000,inhibition:ok,routerHandoff:ok,reloadDrain:ok};
    const sites = new Map([[targets[1],good]]);
    if (key !== "missing") sites.set(targets[0], key === "stale" ? {...good,at:999} : {...good,[key]:{ok:false,reason:"busy"}});
    return {...p,sites};
  };
  const run = await advance(f.read(),undefined,f.ports);
  expect(run.targets[0].history).toHaveLength(0);
  expect(readdirSync(join(f.directory,"outbox"))).toEqual([`${actions[1]}.json`]);
});

test("a site losing inhibition after intent does not stop its sibling", async () => {
  const f = fixture(), base = f.ports.preconditions;
  let calls = 0;
  f.ports.preconditions = async () => {
    const p = await base();
    if (++calls === 2) p.sites.set(targets[0],{...p.sites.get(targets[0]),inhibition:{ok:false,reason:"busy"}});
    return p;
  };
  const run = await advance(f.read(),undefined,f.ports);
  expect(run.targets[0].history[0].result?.kind).toBe("unpublished");
  expect(readdirSync(join(f.directory,"outbox"))).toEqual([`${actions[1]}.json`]);
});

test.each(["expired proof","changed request"])("refuses publication under lock: %s", async fault => {
  const f = fixture();
  const outbox = join(f.directory,"outbox");
  let now = 2000;
  f.ports.now = () => now;
  f.ports.openRun = async () => {
    const run = f.read();
    if (readdirSync(outbox).some(name => name.startsWith(".instruction-"))) {
      if (fault === "expired proof") now = 122001;
      else run.targets[0].history[0].intentAt--;
    }
    return run;
  };
  const run = await advance(f.read(),undefined,f.ports);
  expect(run.targets[0].history[0].result?.kind).toBe("unpublished");
  expect(readdirSync(outbox)).not.toContain(`${actions[0]}.json`);
});

test("resuming a linked instruction removes only its matching temporary without another grant", async () => {
  const f = fixture();
  const run = await advance(f.read(),undefined,f.ports);
  const dir = join(f.directory,"outbox"), file = join(dir,`${actions[0]}.json`);
  const bytes = readFileSync(file);
  linkSync(file,join(dir,`.instruction-${targets[0]}`));
  writeFileSync(join(dir,`.instruction-${targets[1]}`),"other",{flag:"wx",mode:0o600});
  const resumed = await advance(run,undefined,f.ports);
  expect(resumed.revision).toBe(run.revision);
  expect(lstatSync(file).nlink).toBe(1);
  expect(readFileSync(file)).toEqual(bytes);
  expect(readFileSync(join(dir,`.instruction-${targets[1]}`),"utf8")).toBe("other");
});

test("a sibling settling just before the unpublished write does not strand the intent", async () => {
  const f = fixture(), transition = f.ports.transition;
  const sibling = {target:targets[0],action:actions[0],step:"preflight" as const};
  const first = await transition(f.directory,0,{...sibling,kind:"intent"});
  let calls = 0;
  f.ports.preconditions = async () => ++calls === 2 ? denied("authority","not-authorized") : proofs(2000);
  f.ports.transition = async (dir:string,rev:number,event:{kind:string}) => {
    if (event.kind === "unpublished" && !f.read().targets[0].history[0].result) {
      await transition(dir,rev,{...sibling,kind:"success",digest:"c".repeat(64)});
    }
    return transition(dir,rev,event);
  };
  const run = await advance(first,undefined,f.ports);
  expect(run.targets.map(t => t.history[0].result?.kind)).toEqual(["success","unpublished"]);
  expect(readdirSync(join(f.directory,"outbox"))).toEqual([]);
});

test("a peer's stage proof expires between the last read and the grant",async()=>{
  const f = fixture(); let now = 2000, calls = 0;
  f.ports.now = ()=>now;
  f.ports.preconditions = async()=>{
    const p = {...proofs(now),expiresAt:2001};
    if (++calls === 2) now = 2001;
    return p;
  };
  expect((await advance(f.read(),undefined,f.ports)).refusal).toBe("stale");
  expect(readdirSync(join(f.directory,"outbox"))).toEqual([]);
});
