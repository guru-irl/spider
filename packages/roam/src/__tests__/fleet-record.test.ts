import { piSessionId } from "./deploy-session-fixture";
import { buildLines, presenceBuild, workerFor, workerPins, closeRun, openRun, transition, type FleetSpec } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { settledRestore } from "./restore-test-support";
import { actionId, canonicalJson } from "../deploy-wire";
import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

vi.mock(import("@spider/herdr/sessions/id-lock"), async original => ({
  ...await original(),
  localBootId: async () => "00000000-0000-4000-8000-000000000009",
}));

async function replace(file:string,data:string) {
  await writeFile(`${file}.new`,data,{flag:"wx",mode:0o600});
  await rename(`${file}.new`,file);
}
const machine = "00000000-0000-4000-8000-000000000001";

const digest = "a".repeat(64);
const spec: FleetSpec = { version: 2, hub: machine, archiveSha256: digest, ...workerPins("00000000-0000-4000-8000-000000000003",{[machine]:digest}), rosterSha256: digest, drainBudgetMs: 120000, run: "00000000-0000-4000-8000-000000000003", readyAt: 1000, releaseSha256: digest, schema: 1, runtime: "node", build: fixtureBuild, machines: [machine], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [machine]: digest } };

const specHash = createHash("sha256").update(canonicalJson(spec)).digest("hex");
const action = actionId(spec.run,machine,"preflight",specHash,0);

test("racing writers persist one intent and reopening observes it", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "fleet-record-"));
  onTestFinished(async () => { vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); });
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(Date, "now").mockReturnValue(2000);
  const run = await openRun(dir, spec);
  const event = { target: machine, action, step: "preflight", kind: "intent" } as const;
  const results = await Promise.allSettled([transition(dir, run.revision, event), transition(dir, run.revision, event)]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect((await openRun(dir)).next).toEqual(["observe"]);
});

async function fixture(onTestFinished: (fn: () => void | Promise<void>) => void) {
  const dir = await mkdtemp(join(tmpdir(), "fleet-record-"));
  onTestFinished(async () => { vi.restoreAllMocks(); await rm(dir, {recursive:true,force:true}); });
  const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
  return {dir,clock};
}
const intent = {target:machine,action,step:"preflight",kind:"intent"} as const;

test("replays a receipt idempotently and rejects a conflicting receipt", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await openRun(dir,spec);
  await transition(dir,0,intent);
  const success = {kind:"success",digest,target:machine,action,step:"preflight"} as const;
  const completed = await transition(dir,1,success);
  expect(completed.next).toEqual(["stage"]);
  expect((await transition(dir,1,success)).revision).toBe(completed.revision);
  await expect(transition(dir,completed.revision,{...success,digest:"b".repeat(64)})).rejects.toThrow("receipt-conflict");
  expect((await openRun(dir)).revision).toBe(completed.revision);
});

test("observation never creates a new intent and may be reconciled", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await openRun(dir,spec);
  await transition(dir,0,intent);
  const pending = await transition(dir,1,{...intent,kind:"observe",reason:"missing-reply"});
  expect(pending.next).toEqual(["observe"]);
  expect((await transition(dir,1,{...intent,kind:"observe",reason:"missing-reply"})).revision).toBe(pending.revision);
  await expect(transition(dir,pending.revision,{...intent,action:"00000000-0000-4000-8000-000000000004"})).rejects.toThrow("transition-invalid");
  expect((await transition(dir,pending.revision,{...intent,kind:"success",digest})).next).toEqual(["stage"]);
});

test("rejects changed scope and duplicate machines without altering the record", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await openRun(dir,spec);
  const before = await readFile(join(dir,"fleet.json"));
  await expect(openRun(dir,{...spec,releaseSha256:"b".repeat(64)})).rejects.toThrow("spec-changed");
  await expect(openRun(dir,{...spec,machines:[machine,machine]})).rejects.toThrow("record-invalid");
  await expect(openRun(dir,{...spec,homes:[{sessionId:"invalid",machine,epoch:1,owner:null,role:"ordinary",build:null}]})).rejects.toThrow("record-invalid");
  expect(await readFile(join(dir,"fleet.json"))).toEqual(before);
});

test("read-only reopening does not create, repair or lock", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await expect(openRun(join(dir,"missing"))).rejects.toThrow("record-invalid");
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
  expect(await readdir(dir)).toEqual([]);
  await openRun(dir,spec);
  const before = await readFile(join(dir,"fleet.json"));
  const names = await readdir(dir);
  await openRun(dir);
  expect(await readFile(join(dir,"fleet.json"))).toEqual(before);
  expect(await readdir(dir)).toEqual(names);
  await replace(join(dir,"fleet.json"),"{bad");
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
  expect(await readFile(join(dir,"fleet.json"),"utf8")).toBe("{bad");
});

test("rejects a syntactically valid but impossible persisted history", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await openRun(dir,spec);
  await transition(dir,0,intent);
  const file = join(dir,"fleet.json");
  const saved = JSON.parse(await readFile(file,"utf8"));
  saved.journal[0].event.step = "install";
  await replace(file,JSON.stringify(saved));
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
});

test("rewind blocks effects but overtime does not", async ({onTestFinished}) => {
  const {dir,clock} = await fixture(onTestFinished);
  await openRun(dir,spec);
  await transition(dir,0,intent);
  await transition(dir,1,{...intent,kind:"success",digest});
  const stage = {...intent,action:actionId(spec.run,machine,"stage",specHash,1),step:"stage"} as const;
  clock.mockReturnValue(1999);
  expect((await openRun(dir)).next).toEqual(["stage"]);
  await expect(transition(dir,2,stage)).rejects.toThrow("transition-invalid");
  clock.mockReturnValue(601000);
  expect((await openRun(dir)).deadline).toBe(601000);
  expect((await transition(dir,2,stage)).next).toEqual(["observe"]);
});

test("rejects duplicate keys and a BOM in a stored record", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished); await openRun(dir,spec);
  const file = join(dir,"fleet.json"), raw = await readFile(file,"utf8");
  for (const invalid of [raw.replace('"revision":0', '"revision":0,"revision":0'), `\uFEFF${raw}`]) {
    expect(invalid).not.toBe(raw);
    await replace(file,invalid);
    await expect(openRun(dir)).rejects.toThrow("record-invalid");
  }
});


test("an observed unknown effect cannot be reclassified as unpublished", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished); let run = await openRun(dir, spec);
  run = await transition(dir, run.revision, intent);
  run = await transition(dir, run.revision, {...intent, kind:"observe", reason:"unknown-effect"});
  await expect(transition(dir, run.revision, {...intent, kind:"unpublished"})).rejects.toThrow("receipt-conflict");
  expect((await openRun(dir)).next).toEqual(["observe"]);
});

const sibling = "00000000-0000-4000-8000-000000000006";
const hub = "00000000-0000-4000-8000-000000000007";
const fleet = {...spec,hub,machines:[machine,sibling,hub],...workerPins(spec.run,{[machine]:digest,[sibling]:digest,[hub]:digest}),settings:{[machine]:digest,[sibling]:digest,[hub]:digest}};
type Run = Awaited<ReturnType<typeof openRun>>;
function planned(run:Run,target:string,step:import("../fleet-record").Step,session?:string) {
  const ordinal = run.targets.find(t => t.target === target)!.history.length;
  return {target,step,action:actionId(run.spec.run,target,step,run.specSha256,ordinal),...(session ? {session} : {})};
}
async function succeed(run:Run,target:string,step:import("../fleet-record").Step,session?:string) {
  const effect = planned(run,target,step,session);
  const pinned = await transition(run.directory,run.revision,{...effect,kind:"intent"});
  return transition(run.directory,pinned.revision,{...effect,kind:"success",digest});
}

test("gates phases on folded evidence, not just issued intents, including replay", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir,fleet);
  run = await succeed(run,machine,"preflight");
  await expect(succeed(run,machine,"stage")).rejects.toThrow("transition-invalid");
  for (const site of [sibling,hub]) run = await succeed(run,site,"preflight");
  for (const site of [machine,sibling]) run = await succeed(run,site,"stage");
  const stage = planned(run,hub,"stage");
  run = await transition(dir,run.revision,{...stage,kind:"intent"});
  await expect(succeed(run,machine,"pause")).rejects.toThrow("transition-invalid");
  run = await transition(dir,run.revision,{...stage,kind:"success",digest});
  await expect(succeed(run,hub,"pause")).rejects.toThrow("transition-invalid");
  run = await succeed(run,machine,"pause");
  const file = join(dir,"fleet.json"), saved = JSON.parse(await readFile(file,"utf8"));
  [saved.journal[11],saved.journal[12]] = [saved.journal[12],saved.journal[11]];
  await replace(file,JSON.stringify(saved));
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
});

test("a failed install isolates only that site, never permits restore or partial success", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir,fleet);
  for (const step of ["preflight","stage"] as const) for (const site of fleet.machines) run = await succeed(run,site,step);
  for (const target of [machine,sibling]) {
    for (const step of ["pause","stop"] as const) run = await succeed(run,target,step);
    const effect = planned(run,target,"install");
    run = await transition(dir,run.revision,{...effect,kind:"intent"});
    if (target === machine) {
      run = await transition(dir,run.revision,{...effect,kind:"failed",reason:"explicit-failure"});
      await expect(transition(dir,run.revision,{...effect,kind:"abort",reason:"explicit-failure",digest,affected:[],restore:{action:digest,receiptSha256:digest}})).rejects.toThrow();
    } else run = await transition(dir,run.revision,{...effect,kind:"success",digest});
  }
  run = await succeed(run,sibling,"verify");
  const healthy = run.targets[1]; expect(healthy.next).toBe("resume");
  expect(run.targets[0].next).toBe("hold");
  for (const step of ["resume","health","restart","adoption","finish"] as const) run = await succeed(run,sibling,step);
  run = await succeed(run,hub,"pause");
  await expect(closeRun(run,"completed")).rejects.toThrow();
  await expect(succeed(run,machine,"resume")).rejects.toThrow();
});

test("terminal replay is read only and cannot switch the outcome", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir,spec);
  for (const step of ["preflight","stage","pause","stop","install","verify","resume","health","restart","adoption","finish"] as const) run = await succeed(run,machine,step);
  const done = await closeRun(run,"completed");
  expect(done.outcome).toBe("completed");
  expect(await closeRun(run,"completed")).toEqual(done);
  await expect(closeRun(done,"cancelled")).rejects.toThrow();
  await expect(succeed(done,machine,"preflight")).rejects.toThrow();
  expect(await openRun(dir)).toEqual(done);
  const file = join(dir,"fleet.json");
  const saved = JSON.parse(await readFile(file,"utf8"));
  saved.journal.push(saved.journal.at(-1));
  saved.revision++;
  await replace(file,JSON.stringify(saved));
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
});

test("restarts and checks the saved hub owner only after other adoptions", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const owner = {sessionId:piSessionId(1),machine,epoch:null,role:"controller" as const,owner:{pid:7,birth:"x"},build:"old"};
  const other = {...owner,sessionId:piSessionId(2),epoch:0,role:"ordinary" as const,owner:{pid:8,birth:"y"}};
  let run = await openRun(dir,{...spec,homes:[owner,other]});
  for (const step of ["preflight","stage","pause","stop","install","verify","resume","health"] as const) run = await succeed(run,machine,step);
  await expect(succeed(run,machine,"restart",owner.sessionId)).rejects.toThrow();
  for (const id of [other.sessionId,owner.sessionId]) for (const step of ["restart","adoption"] as const) run = await succeed(run,machine,step,id);
  expect(run.next).toEqual(["finish"]);
});

for (const reason of ["busy","explicit-failure"] as const) test(`only settled pre-install work may abort: ${reason}`, async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const home = {sessionId:piSessionId(1),machine,epoch:0,role:"ordinary" as const,owner:{pid:4,birth:"old"},build:"old"};
  let run = await openRun(dir,{...spec,homes:[home]});
  for (const step of ["preflight","stage"] as const) run = await succeed(run,machine,step);
  if (reason !== "busy") run = await succeed(run,machine,"pause");
  const effect = planned(run,machine,reason === "busy" ? "pause":"stop");
  run = await transition(dir,run.revision,{...effect,kind:"intent"});
  const abort = {...effect,kind:"abort" as const,reason,digest,affected:reason === "busy" ? []:[home.sessionId],restore:{action:digest,receiptSha256:digest}};
  await expect(transition(dir,run.revision,abort)).rejects.toThrow();
  run = await transition(dir,run.revision,{...effect,kind:"failed",reason});
  const restored=await settledRestore(run,run.targets[0].history.at(-1)!,reason === "busy" ? []:[home.sessionId]);
  run=restored.run;
  if (reason === "busy") await expect(transition(dir,run.revision,{...restored.event,affected:[home.sessionId]})).rejects.toThrow("transition-invalid");
  run = await transition(dir,run.revision,restored.event);
  await expect(succeed(run,machine,"install")).rejects.toThrow();
  run = await succeed(run,machine,"health");
  if (reason !== "busy") for (const step of ["restart","adoption"] as const) run = await succeed(run,machine,step,home.sessionId);
  expect(run.next).toEqual(["finish"]);
  run = await succeed(run,machine,"finish");
  const outcome = reason === "busy" ? "cancelled":"restored";
  await expect(closeRun(run,"completed")).rejects.toThrow();
  expect((await closeRun(run,outcome)).outcome).toBe(outcome);
});

test("reserves retry capacity, caps unpublished attempts and rejects stale or foreign intents", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const homes = Array.from({length:2048},(_,i) => ({sessionId:piSessionId(i),machine,epoch:0,role:"ordinary" as const,owner:{pid:i+1,birth:"a"},build:"old"}));
  await expect(openRun(dir,{...spec,homes})).rejects.toThrow("record-invalid");
  expect(await readdir(dir)).toEqual([]);
  let run = await openRun(dir,spec);
  await expect(transition(dir,0,{...intent,action:digest})).rejects.toThrow("transition-invalid");
  for (let i=0;i<3;i++) {
    const effect = planned(run,machine,"preflight");
    run = await transition(dir,run.revision,{...effect,kind:"intent"});
    await expect(transition(dir,0,{...effect,kind:"unpublished"})).rejects.toThrow("revision-conflict");
    run = await transition(dir,run.revision,{...effect,kind:"unpublished"});
  }
  expect(run.next).toEqual(["hold"]);
  await expect(succeed(run,machine,"preflight")).rejects.toThrow();
});

test("unknown replies remain observable, never become a known abort", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir,spec);
  for (const step of ["preflight","stage"] as const) run = await succeed(run,machine,step);
  const effect = planned(run,machine,"pause");
  run = await transition(dir,run.revision,{...effect,kind:"intent"});
  await expect(transition(dir,run.revision,{...effect,kind:"failed",reason:"unknown-effect"})).rejects.toThrow("transition-invalid");
  run = await transition(dir,run.revision,{...effect,kind:"observe",reason:"unknown-effect"});
  await expect(transition(dir,run.revision,{...effect,kind:"abort",digest,reason:"busy",affected:[],restore:{action:digest,receiptSha256:digest}})).rejects.toThrow();
  expect((await openRun(dir)).next).toEqual(["observe"]);
});

for (const step of ["pause","stop"] as const) test(`hub waits for recovery after a failed ${step}`, async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir,{...spec,hub,machines:[machine,hub],...workerPins(spec.run,{[machine]:digest,[hub]:digest}),settings:{[machine]:digest,[hub]:digest}});
  for (const phase of ["preflight","stage"] as const) for (const site of [machine,hub]) run = await succeed(run,site,phase);
  if (step === "stop") run = await succeed(run,machine,"pause");
  const effect = planned(run,machine,step);
  const reason = step === "pause" ? "busy" : "explicit-failure";
  run = await transition(dir,run.revision,{...effect,kind:"intent"});
  run = await transition(dir,run.revision,{...effect,kind:"failed",reason});
  await expect(succeed(run,hub,"pause")).rejects.toThrow("transition-invalid");
  const restored=await settledRestore(run,run.targets.find(site=>site.target===machine)!.history.at(-1)!,[]);
  run=await transition(dir,restored.run.revision,restored.event);
  await expect(succeed(run,hub,"pause")).rejects.toThrow("transition-invalid");
  for (const phase of ["health","finish"] as const) run = await succeed(run,machine,phase);
  for (const phase of ["pause","stop","install","verify","resume","health","restart","adoption","finish"] as const) run = await succeed(run,hub,phase);
  const outcome = step === "pause" ? "cancelled" : "restored";
  expect((await closeRun(run,outcome)).outcome).toBe(outcome);
});

for (const fault of ["clock reversal","nonce reuse","changed seal","v1 spec","file mode"]) test(`rejects ${fault} on reopen`, async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const file = join(dir,"fleet.json"), seal = join(dir,"spec.json");
  const run = await openRun(dir,spec);
  if (fault === "clock reversal" || fault === "nonce reuse") {
    const ready = await succeed(run,machine,"preflight");
    await transition(dir,ready.revision,{...planned(ready,machine,"stage"),kind:"intent"});
  }
  const saved = JSON.parse(await readFile(file,"utf8"));
  switch (fault) {
    case "clock reversal": saved.journal[2].at = saved.journal[1].at-1; break;
    case "nonce reuse": saved.journal[2].nonce = saved.journal[0].nonce; break;
    case "changed seal": await replace(seal,canonicalJson({...spec,build:"other"})); break;
    case "v1 spec": {
      saved.spec.version = 1;
      const bytes = canonicalJson(saved.spec);
      saved.specSha256 = createHash("sha256").update(bytes).digest("hex");
      await replace(seal,bytes);
      break;
    }
  }
  await replace(file,JSON.stringify(saved));
  if (fault === "file mode") await chmod(file,0o644);
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
});

test("rejects direction overrides in the pinned build", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await expect(openRun(dir,{...spec,build:["build\u20661",fixtureBuild[1]]})).rejects.toThrow("record-invalid");
});

test("a writer recovers a linked seal before the first journal write", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const seal = join(dir,"spec.json"), temp = join(dir,`.spec-${hub}`);
  await writeFile(temp,canonicalJson(spec),{flag:"wx",mode:0o600});
  await link(temp,seal);
  await writeFile(join(dir,`.spec-${machine}`),"other",{flag:"wx",mode:0o600});
  const run = await openRun(dir,spec);
  expect(await openRun(dir)).toEqual(run);
  expect((await lstat(seal)).nlink).toBe(1);
  expect(await readdir(dir)).not.toContain(`.spec-${hub}`);
  expect(await readFile(join(dir,`.spec-${machine}`),"utf8")).toBe("other");
});

test("reopen binds each worker and its bootstrap to the original machine", async ({onTestFinished}) => {
  const dir = await mkdtemp(join(tmpdir(), "fleet-workers-"));
  onTestFinished(() => rm(dir, {recursive:true,force:true}));
  const pins = workerPins(spec.run,{[machine]:digest,[hub]:"b".repeat(64)});
  const pair = {...spec,...pins,hub,machines:[machine,hub],settings:{[machine]:digest,[hub]:digest}};
  await expect(openRun(dir,{...pair,workers:spec.workers})).rejects.toThrow("record-invalid");
  await expect(openRun(dir,{...pair,bootstrap:{...pair.bootstrap,[machine]:pair.bootstrap[hub]}})).rejects.toThrow("record-invalid");
  await openRun(dir,pair);
  const resumed = await openRun(dir);
  expect(workerFor(resumed,machine)).toBe(digest);
  expect(workerFor(resumed,hub)).toBe("b".repeat(64));
  expect(() => workerFor(resumed,sibling)).toThrow("record-invalid");
  expect(resumed.spec.bootstrap[machine]).toEqual({run:spec.run,action:actionId(spec.run,machine,"stage",digest,0),slot:"in"});
});

test("the two-line release pin survives replay with the inputs digest",async ({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"fleet-release-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const build = `SPIDER_BUILD_ID=abcdef0@2026-04-01T01:02:03.000Z v1.0.0\nSPIDER_BUILD_COMMIT=abcdef0${"1".repeat(33)}`;
  const run = await openRun(dir,{...spec,build:buildLines(build)});
  await transition(dir,0,{kind:"intent",target:machine,step:"preflight",inputsSha256:digest,action:actionId(spec.run,machine,"preflight",run.specSha256,0)});
  const saved = await openRun(dir);
  expect(saved.spec.build).toEqual(build.split("\n"));
  expect(presenceBuild(saved.spec.build)).toBe("abcdef0@2026-04-01T01:02:03.000Z v1.0.0");
  expect(saved.targets[0].history[0].inputsSha256).toBe(digest);
});
