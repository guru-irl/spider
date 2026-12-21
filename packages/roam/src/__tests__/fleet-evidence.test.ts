import { piSessionId } from "./deploy-session-fixture";
import { workerPins } from "../fleet-record";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, expect, onTestFinished, test } from "vitest";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { verifyReceipt } from "../fleet-evidence.js";

// These tests isolate comparison against an authenticated read. The action
// tests exercise the real pin, capture, request, and receipt together.
vi.mock("../fleet-observe.js",async importOriginal=>({
  ...await importOriginal<typeof import("../fleet-observe.js")>(), matchesReadback:()=>true,
}));
const target = deployFakes().site.machine;
const action = "2".repeat(64);
const runId = "33333333-3333-4333-8333-333333333333";
const digest = "a".repeat(64);
const other = "b".repeat(64);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
function hash(value: unknown): string { return createHash("sha256").update(canonical(value) + "\n").digest("hex"); }

function fixture(step = "install") {
  const directory = mkdtempSync(join(tmpdir(), "fleet-evidence-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "inbox"), { mode: 0o700 });
  const now = Date.now();
  const intent = { target, action, step };
  const run: any = { directory, specSha256: other, spec: { version: 2, hub: target, archiveSha256: digest, ...workerPins(runId,{[target]:digest}), rosterSha256: digest, drainBudgetMs: 120000, run: runId, readyAt: now - 2000, releaseSha256: digest, schema: 1, runtime: "node", build: fixtureBuild, machines: [target], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [target]: digest } }, revision: 1, deadline: now + 598000, lastAt: now, targets: [{ target, history: [{ intent, intentAt: now - 1000, nonce:runId, ordinal:0, revision: 1, result: null }], next: "observe" }], next: ["observe"] };
  const reference = `${target}.${action}.json`;
  const input = { target, action, reference };
  const receipt: any = { version: 1, boot:"boot-1",workerSha256:digest,nonce:runId,run: runId, ...intent, revision: 1, at: now - 100, digest, owner: null, reference, exit: 0 };
  const observed: any = { action, target, at: now - 50, job: "independent-job", digest, facts: { generation:1,selectionSha256:digest,run: runId, step, revision: 1, specSha256: other, releaseSha256: digest, settingsSha256: digest, shimSha256: digest, pointerSha256: digest, filesSha256: digest, launchSha256: digest, native: { ok: true, launchSha256: digest } } };
  receipt.digest = observed.digest = hash(observed.facts);
  const write = () => {
    const e = run.targets[0].history[0];
    const q = {version:1,...e.intent,run:runId,parent:runId,ordinal:0,role:"act",verb:step,nonce:e.nonce,revision:1,intentAt:e.intentAt,
      specSha256:other,inputsSha256:null, workerSha256:digest,input:{name:"spec.json",sha256:other,bytes:Buffer.byteLength(canonical(run.spec))}};
    const expected = {generation:1,selectionSha256:digest,filesSha256:digest,pointerSha256:digest,shimSha256:digest,launchSha256:digest};
    const pin = join(directory,`${action}.expected`);
    writeFileSync(`${pin}.new`,JSON.stringify({q,expected}),{flag:"wx",mode:0o600}); renameSync(`${pin}.new`,pin);
    const file = join(directory,"inbox",reference);
    writeFileSync(`${file}.new`,JSON.stringify(receipt),{flag:"wx",mode:0o600});
    renameSync(`${file}.new`,file);
  };
  write();
  return { run, input, receipt, observed, write };
}

test("only independent matching install evidence yields success", () => {
  const f = fixture();
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "success", digest: f.receipt.digest });
  f.observed.digest = other;
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
});

function reseal(f: ReturnType<typeof fixture>) {
  const {censusAt,...stable} = f.observed.facts;
  f.receipt.digest = hash(stable); f.observed.digest = hash(f.observed.facts);
  f.write();
}

test.each([
  ["spec binding", (f: any) => { f.observed.facts.specSha256 = digest; }, "evidence-conflict"],
  ["release", (f: any) => { f.observed.facts.releaseSha256 = other; }, "evidence-conflict"],
  ["settings", (f: any) => { f.observed.facts.settingsSha256 = other; }, "settings-mismatch"],
  ["native probe", (f: any) => { f.observed.facts.native.ok = false; }, "evidence-conflict"],
  ["launch binding", (f: any) => { f.observed.facts.launchSha256 = other; }, "evidence-conflict"],
  ["unknown fact", (f: any) => { f.observed.facts.claimedHealthy = true; }, "evidence-conflict"],
])("holds on independent %s mismatch", (_name, mutate, reason) => {
  const f = fixture(); mutate(f); reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason });
});

test("does not promote missing replies, observations or failed installs", () => {
  const f = fixture();
  expect(verifyReceipt(f.run, { ...f.input, reference: null }, f.observed)).toMatchObject({ kind: "observe", reason: "missing-reply" });
  expect(verifyReceipt(f.run, f.input, null)).toMatchObject({ kind: "observe", reason: "observation-missing" });
  f.receipt.exit = 10; f.write();
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "failed", reason: "explicit-failure" });
});

test.each(["target", "action", "revision", "reference", "run", "step", "nonce"])("rejects a receipt with changed %s", key => {
  const f = fixture(); f.receipt[key] = key === "nonce" ? "22222222-2222-4222-8222-222222222222" : "wrong"; f.write();
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "receipt-invalid" });
});

test("rejects linked or publicly readable inbox files", () => {
  const f = fixture(); const file = join(f.run.directory, "inbox", f.input.reference);
  chmodSync(file, 0o644);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "receipt-invalid" });
  chmodSync(file, 0o600); const copy = join(f.run.directory, "linked"); linkSync(file, copy);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "receipt-invalid" });
  unlinkSync(file); symlinkSync(copy, file);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "receipt-invalid" });
});

function adoption() {
  const f = fixture("adoption");
  const home = { sessionId: piSessionId(1), machine: target, epoch: 5, owner: { pid: 10, birth: "old" }, role: "ordinary", build: "old" };
  f.run.spec.homes = [home]; f.run.targets[0].history[0].intent.session = piSessionId(1);
  f.receipt.session = piSessionId(1); f.receipt.owner = { pid: 11, birth: "new" };
  f.observed.facts.homes = [{ ...home, owner: { pid: 11, birth: "new" }, build: "dd8901f@2026-01-01T00:00:00.000Z v1.2.3" }];
  f.observed.facts.censusAt = f.observed.at; reseal(f);
  return f;
}

test("a new birth can reuse the previous PID at adoption", () => {
  const f = adoption();
  f.observed.facts.homes[0].owner = {pid:10,birth:"new"};
  f.receipt.owner = {pid:10,birth:"new"};
  reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed)).toMatchObject({kind:"success"});
});

test("a fresh successor succeeds but the old birth does not", () => {
  const f = adoption();
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "success" });
  f.observed.facts.homes[0].owner = { pid: 10, birth: "old" }; f.receipt.owner = { pid: 10, birth: "old" }; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "owner-drift" });
  f.observed.facts.homes[0].owner = { pid: 11, birth: "old" }; f.receipt.owner = { pid: 11, birth: "old" }; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "owner-drift" });
});

test.each([
  ["epoch", (f: any) => { f.observed.facts.homes[0].epoch++; }, "owner-drift"],
  ["build", (f: any) => { f.observed.facts.homes[0].build = "old"; }, "build-mismatch"],
  ["stale census", (f: any) => { f.observed.facts.censusAt -= 121000; }, "stale"],
  ["receipt owner", (f: any) => { f.receipt.owner.birth = "different"; }, "owner-drift"],
])("adoption rejects %s", (_name, mutate, reason) => {
  const f = adoption(); mutate(f); reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason });
});

test("retention is forbidden even with explicit authority and a current build", () => {
  const f = adoption(); f.run.spec.homes[0].build = "dd8901f@2026-01-01T00:00:00.000Z v1.2.3";
  f.observed.facts.homes[0].owner = { pid: 10, birth: "old" }; f.receipt.owner = { pid: 10, birth: "old" };
  f.observed.facts.retain = { sessionId: piSessionId(1), pid: 10, birth: "old", authoritySha256: digest }; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold" });
  f.observed.facts.retain.authoritySha256 = other; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "owner-drift" });
});

test("pause and resume require a jobs observation", () => {
  for (const step of ["pause", "resume"]) {
    const f = fixture(step);
    expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "observe", reason: "observation-missing" });
    f.observed.facts.jobs = []; reseal(f);
    expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "observe", reason: "observation-missing" });
    expect(verifyReceipt(f.run, f.input, f.observed, [])).toMatchObject({ kind: "success" });
  }
});

test("pause and resume prove the complete snapshot and required job states", () => {
  const active = { mode: "hub" as const, label: "hub", definitionSha256: digest, node: "/node", path: "/path", active: true as const, pid: 12, birth: "old" };
  const inactive = { ...active, active: false as const, pid: null, birth: null, path: "" };
  for (const step of ["pause", "resume"]) {
    const f = fixture(step);
    f.observed.facts.jobs = [active]; reseal(f);
    expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "observe", reason: "observation-missing" });
    expect(verifyReceipt(f.run, f.input, f.observed, [active])).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
    f.observed.facts.jobs = [step === "pause" ? inactive : { ...active, pid: 13, birth: "new" }]; reseal(f);
    expect(verifyReceipt(f.run, f.input, f.observed, [active])).toMatchObject({ kind: "success" });
    f.observed.facts.jobs = []; reseal(f);
    expect(verifyReceipt(f.run, f.input, f.observed, [active])).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
    f.observed.facts.jobs = [inactive, inactive]; reseal(f);
    expect(verifyReceipt(f.run, f.input, f.observed, [active, active])).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
  }
});


test("receipt comparison rejects missing, extra, changed or unexpectedly active jobs", () => {
  const active = { mode: "hub" as const, label: "hub", definitionSha256: digest, node: "/node", path: "/path", active: true as const, pid: 12, birth: "old" };
  const stopped = { ...active, active: false as const, pid: null, birth: null, path: "" };
  const idle = { ...stopped, mode: "hub-v0" as const, label: "idle" };
  for (const step of ["pause", "resume"]) {
    const f = fixture(step), healthy = step === "pause" ? stopped : { ...active, pid: 13, birth: "new" };
    for (const jobs of [[healthy], [healthy, idle, idle], [{ ...healthy, node: "/other" }, idle],
      [healthy, { ...idle, active: true, pid: 20, birth: "new", path: "/path" }]]) {
      f.observed.facts.jobs = jobs; reseal(f);
      expect(verifyReceipt(f.run, f.input, f.observed, [active, idle])).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
    }
    f.observed.facts.jobs = [healthy, idle]; reseal(f);
    expect(verifyReceipt(f.run, f.input, f.observed, [active, idle])).toMatchObject({ kind: "success" });
  }
});

test("offline verification needs no live health; health checks run separately", () => {
  const f = fixture("verify");
  f.observed.facts.censusAt = f.observed.at; f.observed.facts.homes = [];
  reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "success" });
  const h = fixture("health");
  h.observed.facts.health = {doctor:"warn",status:"ok",sync:"ok"}; reseal(h);
  expect(verifyReceipt(h.run, h.input, h.observed)).toMatchObject({ kind: "hold", reason: "health-failed" });
});

test("verify requires absent owners, including for a session receipt", () => {
  const f = fixture("verify");
  const home = { sessionId: piSessionId(1), machine: target, epoch: 5, owner: { pid: 10, birth: "old" }, role: "ordinary", build: "old" };
  f.run.spec.homes = [home];
  f.run.targets[0].history[0].intent.session = piSessionId(1);
  f.receipt.session = piSessionId(1); f.receipt.owner = null;
  f.observed.facts.censusAt = f.observed.at;
  f.observed.facts.homes = [{ ...home, owner: null }];
  reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "success" });
  f.observed.facts.homes[0].owner = home.owner; f.receipt.owner = home.owner; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold" });
});

test("adoption accepts a new owner for a previously absent home", () => {
  const f = adoption();
  f.run.spec.homes[0].owner = null; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "success" });
  f.observed.facts.homes[0].owner = null; f.receipt.owner = null; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "owner-drift" });
});

test("a nonzero receipt from the wrong owner is not a bound failure", () => {
  const f = fixture("install"); f.receipt.owner = { pid: 7, birth: "unbound" }; f.receipt.exit = 10; f.write();
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "receipt-invalid" });
});

test("missing required facts stay pending; a fact mutated after hashing is held", () => {
  const f = fixture(); delete f.observed.facts.run; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "observe", reason: "observation-missing" });
  f.observed.facts.run = runId; reseal(f); f.observed.facts.releaseSha256 = other;
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
});

test("does not select a duplicate or already completed intent", () => {
  const f = fixture(); f.run.targets[0].history.push({ ...f.run.targets[0].history[0] });
  expect(() => verifyReceipt(f.run, f.input, f.observed)).toThrow("receipt-invalid");
  f.run.targets[0].history.pop(); f.run.targets[0].history[0].result = { ...f.run.targets[0].history[0].intent, kind: "success", digest };
  expect(() => verifyReceipt(f.run, f.input, f.observed)).toThrow("receipt-invalid");
});

test("refuses an alleged retained process with altered birth or malformed owner", () => {
  const f = adoption(); f.run.spec.homes[0].build = "dd8901f@2026-01-01T00:00:00.000Z v1.2.3";
  f.observed.facts.homes[0].owner = { pid: 10, birth: "changed" }; f.receipt.owner = { pid: 10, birth: "changed" };
  f.observed.facts.retain = { sessionId: piSessionId(1), pid: 10, birth: "changed", authoritySha256: digest }; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "owner-drift" });
  f.observed.facts.homes[0].owner = {}; f.receipt.owner = {}; reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "owner-drift" });
});

test("allows late evidence without extending the deadline and rejects a different roster", () => {
  const f = adoption(); f.run.deadline = f.observed.at - 1;
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "success" });
  f.run.spec.machines = [];
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
});


test("rejects duplicate receipt keys, a BOM and malformed UTF-8", () => {
  const f = fixture(), file = join(f.run.directory, "inbox", f.input.reference), raw = JSON.stringify(f.receipt);
  for (const bytes of [Buffer.from(raw.replace('"exit":0', '"exit":0,"exit":0')), Buffer.from(`\uFEFF${raw}`), Buffer.concat([Buffer.from(raw.slice(0, -1)), Buffer.from([0xff, 0x7d])])]) {
    writeFileSync(file, bytes);
    expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "receipt-invalid" });
  }
});

test("an indeterminate worker exit cannot prove a failure", () => {
  const f = fixture(); f.receipt.exit = 11; f.write();
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({kind:"observe",reason:"unknown-effect"});
});

test("checks a restarted session without requiring the final hub session to be running yet", () => {
  const f = adoption();
  const pending = {...f.run.spec.homes[0],sessionId:piSessionId(2),role:"controller",owner:{pid:42,birth:"earlier"}};
  f.run.spec.homes.push(pending);
  f.observed.facts.homes.push({...pending,owner:null}); reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed)).toMatchObject({kind:"success"});
  f.observed.facts.homes[1].owner = pending.owner; reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed)).toMatchObject({kind:"hold"});
});

test("a restricted restore checks the original build only for affected sessions", () => {
  const f = adoption();
  f.run.targets[0].abort = {affected:[piSessionId(1)]};
  expect(verifyReceipt(f.run,f.input,f.observed)).toMatchObject({kind:"hold",reason:"build-mismatch"});
  f.observed.facts.homes[0].build = "old"; reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed)).toMatchObject({kind:"success"});
});

test("a genuine claim cannot certify itself", () => {
  const f = fixture();
  expect(verifyReceipt(f.run,f.input,null).kind).toBe("observe");
  delete f.observed.facts.shimSha256; reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).not.toBe("success");
});

test("a later census can confirm the same stable effect, never a different owner", () => {
  const f = adoption();
  f.observed.facts.censusAt++;
  f.observed.digest = hash(f.observed.facts);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe("success");
  f.observed.facts.homes[0].owner.birth = "different";
  f.observed.digest = hash(f.observed.facts);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).not.toBe("success");
});

test.each(["filesSha256","shimSha256","pointerSha256","generation"])("cannot replace a pinned %s with matching claim and observation",field=>{
  const f = fixture(); f.observed.facts[field] = field === "generation" ? 2 : other; reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe("hold");
});

test("rejects a replacement selection even when claim and census agree",()=>{
  const f = adoption(); f.observed.facts.selectionSha256 = other; reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe("hold");
});

test.each(["preflight","stage","pause","stop","install","verify","resume","health","restart","adoption","finish"])("%s needs its own facts",step=>{
  const f = fixture(step);
  f.observed.facts = {run:runId,step,revision:1,specSha256:other,settingsSha256:digest,generation:1}; reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe("observe");
});

test("a future census cannot pass adoption",()=>{
  const f = adoption(); f.observed.facts.censusAt += 300000; reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed)).toMatchObject({kind:"hold",reason:"stale"});
});

test("rejects extra fields on an otherwise genuine receipt",()=>{
  const f = fixture(); f.receipt.unrecognized = true; f.write();
  expect(verifyReceipt(f.run,f.input,f.observed)).toMatchObject({kind:"hold",reason:"receipt-invalid"});
});

test.each(["archiveSha256", "workerSha256"])("requires stage %s to match the spec even when both jobs agree", key => {
  const f = fixture("stage");
  Object.assign(f.observed.facts, { archiveSha256: digest, workerSha256: digest });
  reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed).kind).toBe("success");
  f.observed.facts[key] = other;
  reseal(f);
  expect(verifyReceipt(f.run, f.input, f.observed)).toMatchObject({ kind: "hold", reason: "evidence-conflict" });
});


test('a migration stop proves only the named exit and preserves every remaining owner',()=>{
  const f=fixture('stop'), session=piSessionId(3);
  const home={sessionId:session,machine:target,epoch:1,owner:{pid:11,birth:'old'},role:'ordinary',build:'saved'};
  const otherHome={...home,sessionId:piSessionId(4),owner:{pid:12,birth:'other'}};
  f.run.spec.version=3; f.run.spec.homes=[home,otherHome];
  f.receipt.session=f.run.targets[0].history[0].intent.session=session;
  Object.assign(f.observed.facts,{quiet:false,censusAt:f.observed.at,homes:[{...home,owner:null},otherHome]});
  reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe('success');
  f.observed.facts.homes[1]={...otherHome,owner:null};reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe('hold');
  f.observed.facts.homes[1]=otherHome;f.observed.facts.quiet=true;reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe('hold');
  f.run.spec.version=2;reseal(f);
  expect(verifyReceipt(f.run,f.input,f.observed).kind).toBe('hold');
});
