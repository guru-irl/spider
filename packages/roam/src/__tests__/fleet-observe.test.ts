import { piSessionId } from "./deploy-session-fixture";
import { workerPins, openRun, transition, type FleetSpec } from "../fleet-record";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { actionId, type Request, canonicalJson } from "../deploy-wire";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingReadback, captureReadback, pinReadback, managedReadback, observeAction } from "../fleet-observe";
import { pinnedRequest } from "../fleet-step";
import { verifyReceipt } from "../fleet-evidence";

vi.mock("@spider/herdr/sessions/id-lock", () => ({ localBootId: async () => "00000000-0000-4000-8000-000000000009" }));

const run = "11111111-1111-4111-8111-111111111111";

const target = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const digest = "a".repeat(64);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
async function fixture(step:Extract<Request["step"],Request["verb"]>="install", captured=true) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "fleet-observe-")); roots.push(root);
  mkdirSync(join(root, "inbox"), { mode: 0o700 });
  const spec = canonicalJson({ version: 2, run, machines: [target], releaseSha256: digest, ...workerPins(run,{[target]:digest}) });
  const specSha256 = hash(spec), action = actionId(run,target,step,specSha256,0);
  const q:Request = {version:1,run,target,parent:run,ordinal:0,step,verb:step,role:"act",nonce:other,
    action,intentAt:1,revision:1,specSha256,inputsSha256:null, workerSha256:digest,input:{name:"spec.json",bytes:Buffer.byteLength(spec),sha256:specSha256}};
  let serial = 0;
  const file = (name:string,value:string|Buffer)=>{
    const dest = join(root,name), temp = `${dest}.tmp-${serial++}`;
    writeFileSync(temp,value,{mode:0o600,flag:"wx"}); renameSync(temp,dest);
  };
  file("spec.json",spec);
  const nonce = await pinReadback(root,q), facts = {run,step,revision:1,releaseSha256:digest};
  const encode = (facts:unknown) => Buffer.from(canonicalJson({request:{...q,role:"observe",nonce},boot:deployFakes().clock.boot,facts}));
  const pin = `observations/${action}/1.pin`, capture = `observations/${action}/${nonce}.capture`;
  const record = (raw:Buffer)=>{
    file(capture,raw);
    file(`observations/${action}/${nonce}.end`,canonicalJson({received:Date.now(),sha256:hash(raw)}));
  };
  if (captured) record(encode(facts));
  return {root,spec,facts,pin,file,q,nonce,action,capture,record,encode};
}
describe("independent observation", () => {
  it("returns the pinned capture with canonical effect digest and sealed spec binding", async () => {
    const f = await fixture(), {action} = f;
    const observed = await observeAction(target, action, 1, managedReadback(f.root));
    const expected = { ...f.facts, specSha256: hash(f.spec) };
    const canonical = JSON.stringify({ releaseSha256: digest, revision: 1, run, specSha256: hash(f.spec), step: "install" }) + "\n";
    expect(observed).toMatchObject({ action, target, job: f.nonce, facts: expected, digest: hash(canonical) });
  });
  it("accepts the approved independently verified readback result shape", async () => {
    const f = await fixture(), {action} = f, bytes = Buffer.from(JSON.stringify(f.facts));
    const source = { async read() { return { job: "job-1", bytes, sha256: hash(bytes),
      spec: { sha256: hash(f.spec), releaseSha256: digest, roster: [target] } }; } };
    await expect(observeAction(target, action, 1, source)).resolves.toMatchObject({
      job: "job-1", facts: { ...f.facts, specSha256: hash(f.spec) },
    });
  });
  it("does not accept a claimant's matching inbox as a managed job", async () => {
    const f = await fixture(), {action} = f;
    rmSync(join(f.root,f.pin));
    f.file(`inbox/${target}.${action}.json`, JSON.stringify(f.facts));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("observation-missing");
  });
  it("rejects a job pinned to a different target or intent", async () => {
    const f = await fixture(), {action} = f;
    f.file(f.pin, canonicalJson({q:{...f.q,target:other},requested:Date.now(),nonce:f.nonce}));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    f.file(f.pin, canonicalJson({q:{...f.q,intentAt:2},requested:Date.now(),nonce:f.nonce}));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("rejects capture bytes changed after independent readback", async () => {
    const f = await fixture(), {action} = f; const source = managedReadback(f.root);
    const altered = { async read(t: string, a: string, time: number) {
      const result = await source.read(t, a, time);
      return { ...result, bytes: Buffer.from('{"run":"changed"}') };
    } };
    await expect(observeAction(target, action, 1, altered)).rejects.toThrow("evidence-conflict");
  });
  it("counts the remote census age as well as transit time",async()=>{
    const f=await fixture("verify"), requested=Date.now()-10000;
    f.file(f.pin,canonicalJson({q:f.q,requested,nonce:f.nonce}));
    f.record(f.encode({...f.facts,censusAgeMs:5000}));
    const read=()=>managedReadback(f.root).read(target,f.action,1);
    expect(JSON.parse((await read()).bytes.toString()).censusAt).toBe(requested-5000);
    f.record(f.encode({...f.facts,censusAgeMs:115000}));
    await expect(read()).rejects.toThrow("stale");
  });
  it("rejects foreign timestamps and over-age census reports",async()=>{
    const f = await fixture("verify");
    for (const invalid of [{censusAt:Date.now()+1},{censusAgeMs:120001},{censusAgeMs:-1}]) {
      f.record(f.encode({...f.facts,...invalid}));
      await expect(observeAction(target,f.action,1,managedReadback(f.root))).rejects.toThrow();
    }
  });
  it("rejects malformed, unknown, and claimant-provided spec fields", async () => {
    const f = await fixture(), {action} = f;
    for (const raw of ["{", "[]", JSON.stringify({ ...f.facts, extra: true }), JSON.stringify({ ...f.facts, specSha256: digest }), JSON.stringify({ ...f.facts, revision: 1.5 })]) {
      f.record(raw.includes("1.5") ? Buffer.from(f.encode(f.facts).toString().replace('"revision":1','"revision":1.5')) : raw === "{" ? Buffer.from(raw) : f.encode(JSON.parse(raw)));
      await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    }
  });
  it("refuses symlinks, multiple links, and non-private captures", async () => {
    const f = await fixture(), {action} = f; const capture = join(f.root,f.capture);
    chmodSync(capture, 0o644);
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    chmodSync(capture, 0o600); linkSync(capture, join(f.root, "extra"));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    rmSync(join(f.root, "extra")); rmSync(capture); symlinkSync(join(f.root, "spec.json"), capture);
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("rejects stale and oversized captures", async () => {
    const f = await fixture(), {action} = f;
    f.file(f.pin,canonicalJson({q:f.q,requested:Date.now()-120001,nonce:f.nonce}));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("stale");
    f.file(f.capture, Buffer.alloc(1024 * 1024 + 1));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("keeps nested structured facts and rejects unknown nested fields", async () => {
    const f = await fixture("verify"), {action} = f;
    const home = { sessionId: piSessionId(), machine: target, epoch: 2, owner: { pid: 3, birth: "b" }, role: "ordinary", build: "build" };
    const job = { mode: "hub", label: "test", definitionSha256: digest, node: "/node", path: "/path", active: false, pid: null, birth: null };
    f.record(f.encode({ run, step: "verify", revision: 1, homes: [home], jobs: [job] }));
    const observed = await observeAction(target, action, 1, managedReadback(f.root));
    expect(observed.facts).toMatchObject({ homes: [home], jobs: [job] });
    f.record(f.encode({ run, step: "verify", revision: 1, homes: [{ ...home, extra: true }] }));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("accepts an empty PATH only for inactive jobs", async () => {
    const f = await fixture("pause"), {action} = f;

    const job = { mode: "hub", label: "test", definitionSha256: digest, node: "/node", path: "", active: false, pid: null, birth: null };
    f.record(f.encode({ run, step: "pause", revision: 1, jobs: [job] }));
    expect((await observeAction(target, action, 1, managedReadback(f.root))).facts.jobs).toEqual([job]);
    f.record(f.encode({ run, step: "pause", revision: 1, jobs: [{ ...job, active: true, pid: 3, birth: "b" }] }));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("requires the target to be in the sealed roster", async () => {
    const f = await fixture(), {action} = f;
    await expect(observeAction(other, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
});


it("binds a real record, observer and receipt to the sealed spec", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "fleet-binding-")); roots.push(root);
  const now = Date.now();
  const spec: FleetSpec = { version: 2, hub: target, archiveSha256: digest, ...workerPins(run,{[target]:digest}), rosterSha256: digest, drainBudgetMs: 120000, run, readyAt: now - 1000, releaseSha256: digest, schema: 1, runtime: "node", build: fixtureBuild, machines: [target], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [target]: digest } };
  let state = await openRun(root, spec);
  const action = actionId(run, target, "preflight", state.specSha256, 0);
  state = await transition(root, state.revision, { kind: "intent", target, action, step: "preflight" });
  const entry = state.targets[0].history[0];
  mkdirSync(join(root, "observations"), { mode: 0o700 }); mkdirSync(join(root, "inbox"), { mode: 0o700 });
  const q = pinnedRequest(state,{target,operationId:action,step:"preflight"});
  const nonce = await pinReadback(root,q);
  const observed = await captureReadback(root,q,nonce,Buffer.from(canonicalJson({request:{...q,role:"observe",nonce},boot:"boot-1",
    facts:{run,step:q.step,revision:q.revision,settingsSha256:digest,rosterSha256:digest,compatible:true}})));
  expect(observed.facts.specSha256).toBe(state.specSha256);
  const reference = `${target}.${action}.json`;
  writeFileSync(join(root, "inbox", reference), JSON.stringify({ nonce:q.nonce,boot:"boot-1",workerSha256:digest,version: 1, run, target, action, step: "preflight", revision: entry.revision, at: observed.at, digest: observed.digest, owner: null, reference, exit: 0 }), { mode: 0o600 });
  expect(verifyReceipt(state, { target, action, reference }, observed)).toMatchObject({ kind: "success" });
});

it("rejects duplicate keys, escaped duplicate keys, BOMs and invalid UTF-8", async () => {
  const f = await fixture(), {action} = f;
  const raw = f.encode(f.facts).toString();
  for (const input of [raw.replace('"step":"install"', '"step":"install","step":"install"'), raw.replace('"step":"install"', '"step":"install","st\\u0065p":"install"'), `\uFEFF${raw}`, Buffer.concat([Buffer.from(raw.slice(0, -1)), Buffer.from([0xff, 0x7d])])]) {
    f.record(Buffer.from(input));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  }
  f.record(Buffer.from(raw));
  f.file(f.pin,`{"nonce":"${f.nonce}",${canonicalJson({q:f.q,nonce:f.nonce,requested:Date.now()}).slice(1)}`);
  await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
});

it("pins fresh observations before dispatch and rejects superseded or replayed bytes", async () => {
  const f = await fixture(), {q} = f;
  const bytes = (nonce:string) => Buffer.from(canonicalJson({request:{...q,role:"observe",nonce},boot:deployFakes().clock.boot,facts:f.facts}));
  const old = await pinReadback(f.root,q), fresh = await pinReadback(f.root,q);
  expect(old).not.toBe(fresh);
  await expect(captureReadback(f.root,q,old,bytes(old))).rejects.toThrow();
  await expect(captureReadback(f.root,q,fresh,bytes(old))).rejects.toThrow();
  await expect(captureReadback(f.root,q,fresh,bytes(fresh))).resolves.toMatchObject({job:fresh,action:q.action});
  await expect(captureReadback(f.root,q,fresh,bytes(fresh))).rejects.toThrow();
});

it("rejects an unbound legacy pin even with a recent capture",async()=>{
  const f = await fixture(), {action} = f;
  rmSync(join(f.root,f.pin));
  f.file(`observations/${action}.pin.json`,JSON.stringify({version:1,run,action,target,job:"job-1",intentAt:1}));
  f.file(`observations/${action}.capture`,JSON.stringify(f.facts));
  await expect(observeAction(target,action,1,managedReadback(f.root))).rejects.toThrow();
});

it("does not publish valid bytes under a different capture nonce", async () => {
  const f = await fixture("install", false);
  await expect(captureReadback(f.root, f.q, other, f.encode(f.facts))).rejects.toThrow("evidence-conflict");
  for (const suffix of ["capture", "end"]) expect(existsSync(join(f.root, "observations", f.action, `${other}.${suffix}`))).toBe(false);
  expect(pendingReadback(f.root, f.q)).toBe(f.nonce);
});

it("retires a pending read after the capture window", async () => {
  const f = await fixture("install", false);
  expect(pendingReadback(f.root, f.q)).toBe(f.nonce);
  f.file(f.pin, canonicalJson({ q: f.q, requested: Date.now() - 120001, nonce: f.nonce }));
  expect(pendingReadback(f.root, f.q)).toBeNull();
});
