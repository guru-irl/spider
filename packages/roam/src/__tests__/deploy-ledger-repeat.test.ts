import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { MachineId } from "@spider/db-core/roam/types";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { PlanScope } from "../deploy-cut-approval";
import { workerPins, type FleetRun } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { canonicalJson, strictFleetJson, type Artifact } from "../deploy-wire";
import { createRepeatLedger, createRepeatProviders, type Driver, type LedgerPlan, type RepeatPorts, type Unit, type MigrationRequest } from "../deploy-ledger-repeat";
import { createCutDecision, fileCutDecisionPorts, encodePlanAnswer, parseCutRequest, type CutBinding, type CutDecisionPorts } from "../deploy-cut-decision";
import { createApprovePlan } from "../../../host/src/roam/deploy-cut-screen";

const digest = (c: string) => c.repeat(64);
const artifact = (name: string, c: string): Artifact => ({ name, sha256: digest(c), bytes: 42 });
const sites: MachineId[] = Array.from({length: 8}, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
const runId = "00000000-0000-4000-8000-000000000099";
const backupRef = (site:MachineId,generation:"a"|"b") => ({
  artifact:artifact(`backup-${generation}.json`,generation === "a" ? "d" : "e"),
  from:{run:runId,action:createHash("sha256").update(`${site}-${generation}`).digest("hex"),slot:"act"},
});
const scope:PlanScope = {cohort:sites,limits:Object.fromEntries(sites.map(site=>[site,{partBytes:1024,planBytes:1024}])),
  backups:Object.fromEntries(sites.map(site=>[site,{a:backupRef(site,"a"),b:backupRef(site,"b")}]))};
const plan: LedgerPlan = {
  cohort: `ledger-${runId}`, manifest: artifact("manifest.json", "a"), plan: artifact("plan.json", "b"),
  confirm: digest("c"), parts: sites.map((_, i) => artifact(`part-${i}.json`, i.toString(16))), release: digest("e"), limit: 1024,
  scopeSha256:createHash("sha256").update(canonicalScopedJson(scope)).digest("hex"),
  backups:Object.fromEntries(sites.map(site=>[site,{a:scope.backups[site].a.artifact.sha256,b:scope.backups[site].b.artifact.sha256}])),
};
const units: Unit[] = [{ id: "base", machine: sites[0], pass: "base", files: ["global"], requires: [], proofs: [], exports: [] }];
const pin = artifact("summary.json", "f");
const evidenceRef = (a:Artifact, key:string) => ({artifact:a,from:{run:runId,action:createHash('sha256').update(key).digest('hex'),slot:'act'}});
const summary = evidenceRef(pin,'summary');
const partRef = (machine:MachineId,a:Artifact) => evidenceRef(a,`part-${machine}`);

function fixture(drift = false) {
  const events: string[] = [];
  const state = {firstApply: null as Artifact | null};
  const run: FleetRun = {
    directory: "/synthetic", revision: 3, deadline: 9000, lastAt: 1000, specSha256: digest("1"),
    targets: [], next: [], outcome: "active", sleepMs: 0, unknownMs: 0,
    spec: {version: 2, run: "00000000-0000-4000-8000-000000000099", hub: sites[0], readyAt: 1,
      archiveSha256: digest("2"), releaseSha256: digest("e"), schema: 15, runtime: "node",
      ...workerPins("00000000-0000-4000-8000-000000000099", Object.fromEntries(sites.map(site => [site, digest("3")]))),
      build: fixtureBuild, drainBudgetMs: 120000, machines: sites, homes: [], rosterSha256: digest("4"), scopeSha256: digest("5"),
      authoritySha256: digest("6"), settings: Object.fromEntries(sites.map(s => [s, digest("7")]))},
  };
  const cut: Driver["cut"] = {id: "ledger-v15", mode: "apply", attempt: "attempt", approval: digest("8"), scope: digest("5"),
    release: digest("e"), old: Object.fromEntries(sites.map(s => [s, digest("9")])), helperManifestSha256:'a'.repeat(64),helper:helperPins(sites,digest("a")), policy: digest("b"),
    window: {start: 1, end: 9000}, environment: "isolated"};
  const d: Driver = {run, cut, sites,
    async effect(target, verb, _input, ordinal) { events.push(`${verb}:${target}:${ordinal}`); if (verb === "db:apply") state.firstApply = pin; return evidenceRef(artifact("receipt.json", "1"),`${target}-${verb}-${ordinal}`); },
    async read() { throw Error("unused"); }, async transfer() { throw Error("unused"); },
    async check() { events.push("check"); },
  };
  const ports: RepeatPorts = {
    async baseline() { return {plan, scope, units, parts: sites.map((machine, i) => ({machine, ref: partRef(machine,plan.parts[i])}))}; },
    async distributed(_d,site) {events.push(`distributed:${site}`);},
    async sealed(_d, site) {events.push(`sealed:${site}`);},
    async input(_d, _site, _kind) { return summary; },
    async scan() {},
    async part(_d, machine) { return partRef(machine,plan.parts[sites.indexOf(machine)]); },
    async repeatedPlan() { return drift ? {...plan, manifest: artifact("manifest.json", "f")} : plan; },
    async preflight(_d, machine) { return {machine, partDigest: plan.parts[sites.indexOf(machine)].sha256, planDigest: plan.confirm, releaseDigest: plan.release}; },
  };
  return {d, ports, events, state};
}

describe("sealed Ledger repeat", () => {
  it("distributes only an apply cut to every site", async () => {
    const apply = fixture();
    await createRepeatLedger(apply.ports).distributeLedger(apply.d,summary);
    expect(apply.events.filter(x => x.startsWith("db:distribute:"))).toHaveLength(8);
    expect(apply.events.some(x => x.startsWith("db:repeat:"))).toBe(false);
    const trial = fixture();
    trial.d.cut.mode = "trial";
    await expect(createRepeatLedger(trial.ports).distributeLedger(trial.d,summary)).rejects.toThrow();
    expect(trial.events.some(x => x.startsWith("db:"))).toBe(false);
  });

  it("rejects a duplicated fleet member that hides another target", async () => {
    const f = fixture();
    f.d.run.spec.machines = [sites[0],sites[0],...sites.slice(2)];
    await expect(createRepeatLedger(f.ports).distributeLedger(f.d,summary)).rejects.toThrow();
    expect(f.events.some(x => x.startsWith("db:"))).toBe(false);
  });

  it("rejects a cut missing a site's old build pin", async () => {
    const f = fixture();
    f.d.cut.old = Object.fromEntries(sites.slice(0,7).map(site => [site,digest("9")]));
    await expect(createRepeatLedger(f.ports).distributeLedger(f.d,summary)).rejects.toThrow();
    expect(f.events.some(x => x.startsWith("db:"))).toBe(false);
  });

  it("does not distribute a cut pinned to a different fleet release", async () => {
    const f = fixture();
    f.d.cut.release = digest("f");
    f.ports.baseline = async () => ({plan:{...plan,release:digest("f")},scope,units,parts:sites.map((machine,i) => ({machine,ref:partRef(machine,plan.parts[i])}))});
    await expect(createRepeatLedger(f.ports).distributeLedger(f.d,summary)).rejects.toThrow();
    expect(f.events.some(x => x.startsWith("db:"))).toBe(false);
  });

  it("does not repeat when any private distribution receipt is missing", async () => {
    const f = fixture();
    f.ports.distributed = async (_d,site) => {if (site === sites[7]) throw Error("distribution-missing");};
    await expect(createRepeatLedger(f.ports).repeatLedger(f.d,summary)).rejects.toThrow("distribution-missing");
    expect(f.events.some(x => x.startsWith("db:"))).toBe(false);
    expect(f.state.firstApply).toBeNull();
  });

  it("does not scan until every site has a verified seal", async () => {
    const f = fixture();
    f.ports.sealed = async (_d,site) => {if (site === sites[7]) throw Error("seal-missing");};
    await expect(createRepeatLedger(f.ports).repeatLedger(f.d,summary)).rejects.toThrow("seal-missing");
    expect(f.events.some(x => x.startsWith("db:"))).toBe(false);
    expect(f.state.firstApply).toBeNull();
  });

  it("rejects incomplete source, transcript, restarter, or backup evidence before recollection", async () => {
    for (const reason of ["source", "transcript", "restarter", "backup", "retired-copy"]) {
      const f = fixture();
      f.ports.scan = async (_d,site) => {if (site === sites[7]) throw Error(reason);};
      await expect(createRepeatLedger(f.ports).repeatLedger(f.d,summary)).rejects.toThrow(reason);
      expect(f.events.some(x => x.startsWith("db:repeat:"))).toBe(false);
      expect(f.state.firstApply).toBeNull();
    }
  });

  it("one post-seal byte drifts", async () => {
    const f = fixture(true);
    await expect(createRepeatLedger(f.ports).repeatLedger(f.d, summary)).rejects.toThrow();
    expect(f.state.firstApply).toBeNull();
    const scans = f.events.filter(x => x.startsWith("db:inventory:"));
    expect(scans).toHaveLength(8);
    expect(f.events.findIndex(x => x.startsWith("db:repeat:"))).toBeGreaterThan(f.events.lastIndexOf(scans[7]));
    expect(f.events.some(x => x.startsWith("db:preflight:"))).toBe(false);
  });

  it("accepts eight matching local preflights using the plan confirmation", async () => {
    const f = fixture();
    const result = await createRepeatLedger(f.ports).repeatLedger(f.d,summary);
    expect(result).toEqual({plan,units});
    expect(f.events.filter(x => x.startsWith("db:preflight:"))).toHaveLength(8);
    expect(f.state.firstApply).toBeNull();
  });

  it("passes per-target samples to the journal allocator", async () => {
    const f = fixture();
    const ledger = createRepeatLedger(f.ports);
    await ledger.distributeLedger(f.d,summary);
    await ledger.repeatLedger(f.d,summary);
    const effects = f.events.filter(x => x.startsWith('db:'));
    for (const site of sites) {
      expect(effects).toContain(`db:distribute:${site}:0`);
      expect(effects).toContain(`db:inventory:${site}:0`);
      expect(effects).toContain(`db:repeat:${site}:0`);
      expect(effects).toContain(`db:preflight:${site}:0`);
    }
    expect(effects).toContain(`db:repeat:${sites[0]}:1`);
  });

  it("rejects changed plan fields and cross-site preflight receipts", async () => {
    const changes: Partial<LedgerPlan>[] = [
      {manifest:artifact("manifest.json","f")}, {plan:artifact("plan.json","f")}, {confirm:digest("f")},
      {release:digest("f")}, {limit:1023}, {cohort:"other"}, {scopeSha256:digest("f")},
      {backups:{...plan.backups,[sites[0]]:{...plan.backups[sites[0]],a:digest("f")}}},
      {parts:plan.parts.map((a,i) => i === 3 ? artifact("part-3.json","f") : a)},
    ];
    for (const change of changes) {
      const f = fixture();
      f.ports.repeatedPlan = async () => ({...plan,...change});
      await expect(createRepeatLedger(f.ports).repeatLedger(f.d,summary)).rejects.toThrow();
      expect(f.state.firstApply).toBeNull();
      expect(f.events.some(x => x.startsWith("db:preflight:"))).toBe(false);
    }
    for (const field of ["machine","partDigest","planDigest","releaseDigest"] as const) {
      const f = fixture();
      const original = f.ports.preflight;
      f.ports.preflight = async (...args) => ({...await original(...args),[field]:field === "machine" ? sites[7] : digest("f")});
      await expect(createRepeatLedger(f.ports).repeatLedger(f.d,summary)).rejects.toThrow("preflight-drift");
      expect(f.state.firstApply).toBeNull();
    }
  });

  it("duplicate part substitution blocks a missing first-plan part", async () => {
    const f = fixture();
    const distinct = {...plan, parts: plan.parts.map((a,i) => i === 1 ? artifact("part-1.json", "1") : a)};
    f.ports.baseline = async () => ({plan:distinct,scope,units,parts:sites.map(machine => ({machine,ref:partRef(machine,distinct.parts[0])}))});
    await expect(createRepeatLedger(f.ports).repeatLedger(f.d,summary)).rejects.toThrow("invalid-baseline");
    expect(f.events.some(x => x.startsWith("db:"))).toBe(false);
    expect(f.state.firstApply).toBeNull();
  });

  it("a preflight requires fresh strict quiet and rejects malformed inputs", async () => {
    const run = fixture().d.run.spec.run;
    const q:MigrationRequest = {version:1,run,target:sites[0],action:digest("1"),parent:digest("2"),ordinal:0,revision:1,intentAt:10,
      step:"convert",verb:"db:preflight",role:"act",nonce:sites[1],specSha256:digest("3"),workerSha256:digest("4"),input:pin,inputsSha256:digest("5")};
    const site = {root:"/synthetic",agentDir:"/synthetic",machine:sites[0],role:"hub" as const,runDir:"/synthetic"};
    const ref = {artifact:pin,from:{run,action:digest("6"),slot:"act"}};
    let input:unknown = {version:1,kind:"preflight",index:ref};
    const bytes = () => Buffer.from(canonicalJson(input));
    const pinInput = () => {q.inputsSha256 = createHash("sha256").update(bytes()).digest("hex");};
    pinInput();
    let quiet = false, writes = 0;
    const providers = createRepeatProviders({
      async cold() {return {census:{homes:[],writers:pin,unknown:quiet ? 0 : 1,turns:[],busy:[],strictness:"migration",valid:true},
        restarters:{ok:true,strictness:"migration"}};},
      async distribute() {throw Error("unused");}, async repeat() {throw Error("unused");},
      async preflight() {writes++; return pin;},
      async observe(_site,request,nonce) {return {target:request.target,action:request.action,at:100,job:nonce,facts:{},digest:digest("f")};},
    })((_site,request,parse) => {
      const saved = bytes();
      if (createHash("sha256").update(saved).digest("hex") !== request.inputsSha256) throw Error("input-drift");
      return parse(strictFleetJson(saved));
    });
    const provider = providers.get("db:preflight");
    expect(provider).toBeDefined();
    await expect(provider!.act(site,q)).rejects.toThrow("migration-quiet-required");
    expect(writes).toBe(0);
    quiet = true;
    input = {version:1,kind:"preflight",index:ref,proofs:[]};
    await expect(provider!.act(site,q)).rejects.toThrow("input-drift");
    pinInput();
    await expect(provider!.act(site,q)).rejects.toThrow("invalid-input");
    expect(writes).toBe(0);
    input = {version:1,kind:"preflight",index:ref};
    pinInput();
    await expect(provider!.act(site,q)).resolves.toEqual(pin);
    expect(writes).toBe(1);
    const observation = {...q,role:"observe" as const};
    await expect(provider!.observe(site,observation,sites[2])).rejects.toThrow();
    await expect(provider!.observe(site,observation,q.nonce)).resolves.toMatchObject({job:q.nonce});
    expect(writes).toBe(1);
  });
});

function decisionFixture() {
  const run = fixture().d.run;
  const scopeDocument = {machines:sites.map((id,i) => ({id,core:`core-${i}`,build:digest("9")})),controller:piSessionId(1),router:piSessionId(2),
    command:digest("2"),helperManifestSha256:'a'.repeat(64),helper:helperPins(sites,digest("3")),successor:null,policy:digest("4"),release:digest("e"),environment:"isolated" as const};
  const scope = createHash("sha256").update(canonicalJson(scopeDocument)).digest("hex");
  const binding: CutBinding = {run: run.spec.run, revision: run.revision, approval: digest("8"), scope, scopeDocument,
    mode:"apply",stage:"repeated",repeat:digest("b"),sites,cohort:plan.cohort, release: digest("e"), plan: plan.confirm, expires: 9000, windowStart: 1, backup: digest("a"), holds: 0,
    firstApply: null, committed: null};
  let request:Buffer = Buffer.alloc(0), answer:Buffer = Buffer.alloc(0), consumed = false;
  const ports: CutDecisionPorts = {
    now: () => 1000,
    async current() { return binding; },
    async issue(bytes) { request = Buffer.from(bytes); return {name:"request.json",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")}; },
    async request() { return request; },
    async answer() { return answer; },
    async consume() { if (consumed) throw Error("already-consumed"); consumed = true; return {name:"answer.json",bytes:answer.length,sha256:createHash("sha256").update(answer).digest("hex")}; },
  };
  return {run, binding, ports, answer(bytes:Buffer) { answer = bytes; }, request: () => request, consumed: () => consumed};
}

describe("final cut consent", () => {
  it("unproven conversion mode and repeat cannot open a final decision", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    f.ports.current = async () => {
      const {mode: _mode, stage: _stage, repeat: _repeat, ...incomplete} = f.binding;
      return incomplete as CutBinding;
    };
    await expect(decision.requestCut(f.run, plan.confirm)).rejects.toThrow();
    f.ports.current = async () => ({...f.binding,mode:"trial"});
    await expect(decision.requestCut(f.run, plan.confirm)).rejects.toThrow();
  });

  it("consent without an explicit cohort is refused", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    f.ports.current = async () => {const {cohort: _cohort,...incomplete} = f.binding; return incomplete as CutBinding;};
    await expect(decision.requestCut(f.run,plan.confirm)).rejects.toThrow();
  });

  it("a scope digest without its bound private scope cannot open consent", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    f.ports.current = async () => {
      const {scopeDocument: _scope, ...incomplete} = f.binding;
      return incomplete as CutBinding;
    };
    await expect(decision.requestCut(f.run,plan.confirm)).rejects.toThrow();
    f.ports.current = async () => ({...f.binding,scopeDocument:{...f.binding.scopeDocument,policy:digest("f")}});
    await expect(decision.requestCut(f.run,plan.confirm)).rejects.toThrow();
  });

  it("accepts a bounded scope that exceeds the small action envelope", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    const many = Array.from({length:256},(_,i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12,"0")}`);
    f.run.spec.machines = many;
    f.binding.sites = many;
    f.binding.scopeDocument = {...f.binding.scopeDocument,helperManifestSha256:'a'.repeat(64),helper:helperPins(many,digest("3")),machines:many.map(id => ({id,core:"x".repeat(256),build:digest("9")}))};
    f.binding.scope = createHash("sha256").update(canonicalJson(f.binding.scopeDocument)).digest("hex");
    await decision.requestCut(f.run,plan.confirm);
    expect(f.request().length).toBeGreaterThan(65536);
    expect(parseCutRequest(f.request()).binding.sites).toHaveLength(256);
  });

  it("a release outside the 14-to-15 cut cannot open final consent", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    const wrong = {...f.run,spec:{...f.run.spec,schema:14}};
    await expect(decision.requestCut(wrong,plan.confirm)).rejects.toThrow();
  });

  it("a renewal without the original repeat and backup pins is refused", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    f.binding.firstApply = pin;
    f.binding.committed = {approval:f.binding.approval,scope:f.binding.scope,sites,cohort:f.binding.cohort,release:f.binding.release,
      plan:f.binding.plan,windowStart:f.binding.windowStart,expires:8000} as unknown as CutBinding["committed"];
    await expect(decision.requestCut(f.run,plan.confirm)).rejects.toThrow();
    f.binding.committed = {...f.binding.committed!,backup:f.binding.backup,repeat:f.binding.repeat!};
    await expect(decision.requestCut(f.run,plan.confirm)).resolves.toMatchObject({name:"request.json"});
    f.binding.backup = digest("f");
    await expect(decision.requestCut(f.run,plan.confirm)).rejects.toThrow();
  });

  it("first decision cannot approve final plan", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    await decision.requestCut(f.run, plan.confirm);
    f.answer(Buffer.from('{"kind":"initial","answer":"approve"}'));
    await expect(decision.confirmCut(f.run, plan.confirm)).rejects.toThrow();
    expect(f.consumed()).toBe(false);
    const accepted = encodePlanAnswer(f.request(), "approve");
    f.answer(accepted);
    await expect(decision.confirmCut(f.run, plan.confirm)).resolves.toEqual({name:"answer.json",bytes:accepted.length,sha256:createHash("sha256").update(accepted).digest("hex")});
  });

  it("does not consume an answer if the cut changes while it is read", async () => {
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    await decision.requestCut(f.run,plan.confirm);
    const answer = encodePlanAnswer(f.request(),"approve");
    f.ports.answer = async () => {f.binding.revision++; return answer;};
    await expect(decision.confirmCut(f.run,plan.confirm)).rejects.toThrow();
    expect(f.consumed()).toBe(false);
  });

  it("refuses expiry and any changed approval, scope, sites, release, or plan", async () => {
    const changes: ((binding:CutBinding) => void)[] = [
      b => {b.approval = digest("f");}, b => {b.scope = digest("f");},
      b => {b.sites = [...b.sites].reverse();}, b => {b.release = digest("f");},
      b => {b.plan = digest("f");}, b => {b.expires++;},
    ];
    for (const change of changes) {
      const f = decisionFixture(), decision = createCutDecision(f.ports);
      await decision.requestCut(f.run,plan.confirm);
      f.answer(encodePlanAnswer(f.request(),"approve"));
      change(f.binding);
      await expect(decision.confirmCut(f.run,plan.confirm)).rejects.toThrow();
      expect(f.consumed()).toBe(false);
    }
    const expired = decisionFixture(), decision = createCutDecision(expired.ports);
    await decision.requestCut(expired.run,plan.confirm);
    expired.answer(encodePlanAnswer(expired.request(),"approve"));
    expired.ports.now = () => expired.binding.expires;
    await expect(decision.confirmCut(expired.run,plan.confirm)).rejects.toThrow();
    expect(expired.consumed()).toBe(false);
  });

  it("replayed challenge or changed revision fails", async () => {
    const stale = decisionFixture(), decision = createCutDecision(stale.ports);
    await decision.requestCut(stale.run, plan.confirm);
    stale.answer(encodePlanAnswer(stale.request(), "approve"));
    stale.binding.revision++;
    await expect(decision.confirmCut(stale.run, plan.confirm)).rejects.toThrow();
    expect(stale.consumed()).toBe(false);
    const fresh = decisionFixture(), other = createCutDecision(fresh.ports);
    await other.requestCut(fresh.run, plan.confirm);
    fresh.answer(encodePlanAnswer(fresh.request(), "approve"));
    await other.confirmCut(fresh.run, plan.confirm);
    await expect(other.confirmCut(fresh.run, plan.confirm)).rejects.toThrow();
  });

  it("private files retain a one-use challenge across decision instances", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cut-files-"));
    onTestFinished(() => rmSync(dir, {recursive:true, force:true}));
    const f = decisionFixture(), run = {...f.run,directory:join(dir,"runs",f.run.spec.run)};
    const at = {run:run.spec.run,action:digest("1"),slot:"act"};
    const slot = join(run.directory,at.action,at.slot);
    mkdirSync(slot,{recursive:true,mode:0o700});
    const site = {root:dir,agentDir:dir,machine:sites[0],role:"hub" as const,runDir:join(dir,"runs")};
    let changedDuringLock = true;
    const ports = fileCutDecisionPorts({site,at,now:() => 1000,current:async () => f.binding,
      async locked(_run,work) {if (changedDuringLock) f.binding.revision++; return work();}});
    const decision = createCutDecision(ports);
    writeFileSync(join(slot,"request.json"),"action request",{mode:0o600,flag:"wx"});
    await decision.requestCut(run,plan.confirm);
    const request = readFileSync(join(slot,"cut-request.json"));
    writeFileSync(join(slot,"cut-answer.json"),encodePlanAnswer(request,"approve"),{mode:0o600,flag:"wx"});
    await expect(decision.confirmCut(run,plan.confirm)).rejects.toThrow();
    expect(existsSync(join(slot,"cut-used.json"))).toBe(false);
    f.binding.revision--;
    changedDuringLock = false;
    const result = await decision.confirmCut(run,plan.confirm);
    expect(result.name).toBe("cut-answer.json");
    expect(readFileSync(join(slot,"request.json"),"utf8")).toBe("action request");
    await expect(createCutDecision(ports).confirmCut(run,plan.confirm)).rejects.toThrow();
  });

  it("rejects a path-like approval identifier before resolving files", async () => {
    let resolved = false;
    const approve = createApprovePlan({terminal:() => true,now:() => 1000,
      resolve() {resolved = true; throw Error("unexpected");},async show() {throw Error("unexpected");}});
    expect(await approve("/synthetic","../other",{out() {},err() {}})).toBe(1);
    expect(resolved).toBe(false);
  });

  it("a changed cut or nonterminal session cannot publish an answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cut-stale-"));
    onTestFinished(() => rmSync(dir, {recursive:true, force:true}));
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    await decision.requestCut(f.run,plan.confirm);
    const request = join(dir,"request.json"), answer = join(dir,"answer.json");
    writeFileSync(request,f.request(),{mode:0o600,flag:"wx"});
    const io = {out() {},err() {}};
    const noTty = createApprovePlan({terminal:() => false,now:() => 1000,
      resolve:() => ({request,answer,current:() => f.binding}),async show() {throw Error("unexpected");}});
    expect(await noTty("/synthetic","decision-id",io)).toBe(1);
    const stale = createApprovePlan({terminal:() => true,now:() => 1000,
      resolve:() => ({request,answer,current:() => f.binding}),
      async show(screen) {f.binding.revision++; screen.handleInput("2"); screen.handleInput("\r");}});
    expect(await stale("/synthetic","decision-id",io)).toBe(1);
    expect(existsSync(answer)).toBe(false);
  });

  it("the separate screen writes only an exact positive answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cut-screen-"));
    onTestFinished(() => rmSync(dir, {recursive:true, force:true}));
    const f = decisionFixture(), decision = createCutDecision(f.ports);
    await decision.requestCut(f.run, plan.confirm);
    const request = join(dir, "request.json"), answer = join(dir, "answer.json");
    writeFileSync(request, f.request(), {mode:0o600,flag:"wx"});
    let rendered = "", redraws = 0;
    const approve = createApprovePlan({
      terminal: () => true,
      now: () => 1000,
      resolve: () => ({request, answer, current: async () => f.binding}),
      async show(screen,controls) {
        controls.setViewport(() => 45, () => { redraws++; });
        rendered = screen.render(140).join("\n");
        screen.handleInput("\u001b[B");
        screen.handleInput("\r");
      },
    });
    expect(await approve("/synthetic", "decision-id", {out() {}, err() {}})).toBe(0);
    expect(rendered).toContain(plan.confirm);
    expect(rendered).toContain(plan.cohort);
    expect(rendered).toContain(f.binding.backup);
    expect(rendered).toContain(f.binding.scope);
    expect(rendered).toContain(f.binding.release);
    expect(rendered).toContain(f.binding.scopeDocument.helper[sites[0]].sha256);
    expect(rendered).toContain("core-0");
    expect(rendered).toContain("isolated");
    expect(rendered).toContain("Holds: 0");
    expect(rendered).toContain("irreversible");
    expect(rendered).toContain("1970-01-01T00:00:09.000Z");
    expect(redraws).toBeGreaterThan(0);
    expect(readFileSync(answer)).toEqual(encodePlanAnswer(f.request(), "approve"));
  });
});
