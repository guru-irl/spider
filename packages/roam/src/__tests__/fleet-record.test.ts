import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { openRun, transition, type FleetSpec } from "../fleet-record";

const machine = "00000000-0000-4000-8000-000000000001";
const action = "00000000-0000-4000-8000-000000000002";
const digest = "a".repeat(64);
const spec: FleetSpec = { version: 1, run: "00000000-0000-4000-8000-000000000003", readyAt: 1000, releaseSha256: digest, schema: 1, runtime: "node", build: "build", machines: [machine], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [machine]: digest } };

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
  expect(completed.next).toEqual(["backup"]);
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
  expect((await transition(dir,pending.revision,{...intent,kind:"success",digest})).next).toEqual(["backup"]);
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
  await writeFile(join(dir,"fleet.json"),"{bad",{mode:0o600});
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
  expect(await readFile(join(dir,"fleet.json"),"utf8")).toBe("{bad");
});

test("rejects a syntactically valid but impossible persisted history", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await openRun(dir,spec);
  await transition(dir,0,intent);
  const file = join(dir,"fleet.json");
  const saved = JSON.parse(await readFile(file,"utf8"));
  saved.targets[0].history[0].intent.step = "install";
  await writeFile(file,JSON.stringify(saved),{mode:0o600});
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
});

test("rewind and original deadline forbid new effects", async ({onTestFinished}) => {
  const {dir,clock} = await fixture(onTestFinished);
  await openRun(dir,spec);
  await transition(dir,0,intent);
  await transition(dir,1,{...intent,kind:"success",digest});
  const backup = {...intent,action:"00000000-0000-4000-8000-000000000004",step:"backup"} as const;
  clock.mockReturnValue(1999);
  expect((await openRun(dir)).next).toEqual(["observe"]);
  await expect(transition(dir,2,backup)).rejects.toThrow("transition-invalid");
  clock.mockReturnValue(601000);
  expect((await openRun(dir)).deadline).toBe(601000);
  await expect(transition(dir,2,backup)).rejects.toThrow("transition-invalid");
});

test("a fitting run persists and reopens after every home is adopted", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const homes = [10,11].map(id => ({sessionId:`00000000-0000-4000-8000-${String(id).padStart(12,"0")}`,machine,epoch:1,owner:null,role:"ordinary" as const,build:null}));
  let run = await openRun(dir,{...spec,homes});
  let id = 100, home = 0;
  for (const step of ["preflight","backup","delivery","pause","stop","install","verify","resume","adoption","adoption"] as const) {
    const session = step === "adoption" ? homes[home++].sessionId : undefined;
    const effect = () => ({target:machine,action:`00000000-0000-4000-8000-${String(id++).padStart(12,"0")}`,step,...(session ? {session} : {})});
    if (step === "preflight" || step === "adoption") {
      for (let attempt = 0; attempt < 2; attempt++) {
        const unpublished = effect();
        run = await transition(dir,run.revision,{...unpublished,kind:"intent"});
        run = await transition(dir,run.revision,{...unpublished,kind:"unpublished"});
      }
    }
    const success = effect();
    run = await transition(dir,run.revision,{...success,kind:"intent"});
    run = await transition(dir,run.revision,{...success,kind:"success",digest});
  }
  expect((await openRun(dir)).next).toEqual(["done"]);
});

test("rejects a stored spec whose completed fleet cannot fit", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await openRun(dir,spec);
  const file = join(dir,"fleet.json"), saved = JSON.parse(await readFile(file,"utf8"));
  const machines = Array.from({length:73}, (_, id) => `dddddddd-dddd-4ddd-8ddd-${id.toString(16).padStart(12,"0")}`);
  saved.spec = {...spec,machines,settings:Object.fromEntries(machines.map(id => [id,digest]))};
  await expect(openRun(dir,saved.spec)).rejects.toThrow("record-invalid");
  const canonical = (value:unknown):string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]` :
    value !== null && typeof value === "object" ? `{${Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([key,item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}` : JSON.stringify(value);
  saved.specSha256 = createHash("sha256").update(canonical(saved.spec)).digest("hex");
  saved.targets = machines.map(target => ({target,history:[]}));
  await writeFile(file,JSON.stringify(saved),{mode:0o600});
  await expect(openRun(dir)).rejects.toThrow("record-invalid");
});

test("rejects a run whose completed home history exceeds the record limit before writing", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const homes = Array.from({length:2048}, (_, id) => ({sessionId:`00000000-0000-4000-8000-${String(id).padStart(12,"0")}`,machine,epoch:1,owner:null,role:"ordinary" as const,build:null}));
  await expect(openRun(dir,{...spec,homes})).rejects.toThrow("record-invalid");
  expect(await readdir(dir)).not.toContain("fleet.json");
  expect(await readdir(dir)).not.toContain("spec.json");
});

test("holds after three unpublished attempts and writes nothing more for the target", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const homes = Array.from({length:400}, (_, id) => ({sessionId:`00000000-0000-4000-8000-${String(id).padStart(12,"0")}`,machine,epoch:1,owner:null,role:"ordinary" as const,build:null}));
  let run = await openRun(dir,{...spec,homes});
  for (let id = 100; id < 103; id++) {
    const effect = {...intent,action:`00000000-0000-4000-8000-${String(id).padStart(12,"0")}`};
    run = await transition(dir,run.revision,effect);
    run = await transition(dir,run.revision,{...effect,kind:"unpublished"});
    expect(run.next).toEqual([id === 102 ? "hold" : "preflight"]);
  }
  const before = await readFile(join(dir,"fleet.json"));
  expect(before.byteLength).toBeLessThanOrEqual(1024 * 1024);
  expect((await openRun(dir)).next).toEqual(["hold"]);
  await expect(transition(dir,run.revision,{...intent,action:"00000000-0000-4000-8000-000000000104"})).rejects.toThrow("transition-invalid");
  expect(await readFile(join(dir,"fleet.json"))).toEqual(before);
});

test("rejects a run that fits without retries but not with the attempt cap", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const homes = Array.from({length:500}, (_, id) => ({sessionId:`00000000-0000-4000-8000-${String(id).padStart(12,"0")}`,machine,epoch:1,owner:null,role:"ordinary" as const,build:null}));
  await expect(openRun(dir,{...spec,homes})).rejects.toThrow("record-invalid");
  expect(await readdir(dir)).not.toContain("fleet.json");
  expect(await readdir(dir)).not.toContain("spec.json");
});

test("a large completed history with two retries per home remains readable within the limit", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  const homes = Array.from({length:400}, (_, id) => ({sessionId:`00000000-0000-4000-8000-${String(id).padStart(12,"0")}`,machine,epoch:1,owner:null,role:"ordinary" as const,build:null}));
  await openRun(dir,{...spec,homes});
  const file = join(dir,"fleet.json"), saved = JSON.parse(await readFile(file,"utf8"));
  let revision = 0, id = 100;
  const add = (step:string, session:string | undefined, kind:"success"|"unpublished") => {
    const effect = {target:machine,action:`00000000-0000-4000-8000-${String(id++).padStart(12,"0")}`,step,...(session ? {session} : {})};
    const result = kind === "success" ? {...effect,kind,digest} : {...effect,kind};
    saved.targets[0].history.push({intent:effect,intentAt:2000,revision:++revision,result});
    revision++;
  };
  for (const step of ["preflight","backup","delivery","pause","stop","install","verify","resume"]) add(step,undefined,"success");
  for (const [index,home] of homes.entries()) {
    add("adoption",home.sessionId,"unpublished");
    add("adoption",home.sessionId,"unpublished");
    if (index < homes.length - 1) add("adoption",home.sessionId,"success");
  }
  saved.revision = revision; saved.lastAt = 2000;
  await writeFile(file,JSON.stringify(saved),{mode:0o600});
  let run = await openRun(dir);
  expect(run.next).toEqual(["adoption"]);
  const effect = {target:machine,action:`00000000-0000-4000-8000-${String(id).padStart(12,"0")}`,step:"adoption",session:homes[homes.length - 1].sessionId} as const;
  run = await transition(dir,run.revision,{...effect,kind:"intent"});
  run = await transition(dir,run.revision,{...effect,kind:"success",digest});
  expect((await openRun(dir)).next).toEqual(["done"]);
  expect((await readFile(file)).byteLength).toBeLessThanOrEqual(1024 * 1024);
});

test("older records with more than three unpublished attempts reopen held", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  await openRun(dir,spec);
  const file = join(dir,"fleet.json"), saved = JSON.parse(await readFile(file,"utf8"));
  saved.targets[0].history = Array.from({length:4}, (_, id) => {
    const effect = {target:machine,action:`00000000-0000-4000-8000-${String(id + 100).padStart(12,"0")}`,step:"preflight"};
    return {intent:effect,intentAt:2000,revision:id * 2 + 1,result:{...effect,kind:"unpublished"}};
  });
  saved.revision = 8; saved.lastAt = 2000;
  await writeFile(file,JSON.stringify(saved),{mode:0o600});
  expect((await openRun(dir)).next).toEqual(["hold"]);
  const before = await readFile(file);
  await expect(transition(dir,8,intent)).rejects.toThrow("transition-invalid");
  expect(await readFile(file)).toEqual(before);
});

test("a sessionless machine can complete its adoption", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir,spec);
  for (const [i,step] of (["preflight","backup","delivery","pause","stop","install","verify","resume","adoption"] as const).entries()) {
    const effect = {target:machine,action:`00000000-0000-4000-8000-${String(i + 10).padStart(12,"0")}`,step} as const;
    run = await transition(dir,run.revision,{...effect,kind:"intent"});
    run = await transition(dir,run.revision,{...effect,kind:"success",digest});
  }
  expect((await openRun(dir)).next).toEqual(["done"]);
});

test("failed install remains terminal after reopening", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir,spec);
  const stages = ["preflight","backup","delivery","pause","stop","install"] as const;
  for (const [i,step] of stages.entries()) {
    const actionId = `00000000-0000-4000-8000-${String(i + 10).padStart(12,"0")}`;
    const effect = {target:machine,action:actionId,step} as const;
    run = await transition(dir,run.revision,{...effect,kind:"intent"});
    run = await transition(dir,run.revision,step === "install" ? {...effect,kind:"failed",reason:"explicit-failure"} : {...effect,kind:"success",digest});
  }
  expect((await openRun(dir)).next).toEqual(["hold"]);
  await expect(transition(dir,run.revision,{target:machine,action:"00000000-0000-4000-8000-000000000099",step:"resume",kind:"intent"})).rejects.toThrow("transition-invalid");
});


test("an explicitly unpublished intent is durable and permits a fresh action", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished);
  let run = await openRun(dir, spec);
  run = await transition(dir, run.revision, intent);
  run = await transition(dir, run.revision, {...intent, kind:"unpublished"});
  expect((await openRun(dir)).next).toEqual(["preflight"]);
  run = await transition(dir, run.revision, {...intent, action:"00000000-0000-4000-8000-000000000004"});
  expect(run.targets[0].history).toHaveLength(2);
});

test("rejects duplicate keys and a BOM in a stored record", async ({onTestFinished}) => {
  const {dir} = await fixture(onTestFinished); await openRun(dir,spec);
  const file = join(dir,"fleet.json"), raw = await readFile(file,"utf8");
  for (const invalid of [raw.replace('"revision":0', '"revision":0,"revision":0'), `\uFEFF${raw}`]) {
    expect(invalid).not.toBe(raw);
    await writeFile(file,invalid,{mode:0o600});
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
