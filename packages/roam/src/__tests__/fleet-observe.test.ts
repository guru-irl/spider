import { actionId } from "../deploy-wire";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedReadback, observeAction } from "../fleet-observe";
import { openRun, transition, type FleetSpec } from "../fleet-record";
import { verifyReceipt } from "../fleet-evidence";

vi.mock("@spider/herdr/sessions/id-lock", () => ({ localBootId: async () => "00000000-0000-4000-8000-000000000009" }));

const run = "11111111-1111-4111-8111-111111111111";
const action = "2".repeat(64);
const target = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const digest = "a".repeat(64);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "fleet-observe-")); roots.push(root);
  mkdirSync(join(root, "observations"), { mode: 0o700 }); mkdirSync(join(root, "inbox"), { mode: 0o700 });
  const spec = JSON.stringify({ version: 2, run, machines: [target], releaseSha256: digest });
  const facts = { run, step: "install", revision: 1, releaseSha256: digest };
  const pin = { version: 1, run, action, target, job: "job-1", intentAt: 1 };
  let serial = 0;
  const file = (name: string, value: string | Buffer) => {
    const dest = join(root, name), temp = `${dest}.tmp-${serial++}`;
    writeFileSync(temp, value, { mode: 0o600, flag: "wx" }); renameSync(temp, dest);
  };
  file("spec.json", spec); file(`observations/${action}.pin.json`, JSON.stringify(pin));
  file(`observations/${action}.capture`, JSON.stringify(facts));
  return { root, spec, facts, pin, file };
}
describe("independent observation", () => {
  it("returns the pinned capture with canonical effect digest and sealed spec binding", async () => {
    const f = fixture();
    const observed = await observeAction(target, action, 1, managedReadback(f.root));
    const expected = { ...f.facts, specSha256: hash(f.spec) };
    const canonical = JSON.stringify({ releaseSha256: digest, revision: 1, run, specSha256: hash(f.spec), step: "install" }) + "\n";
    expect(observed).toMatchObject({ action, target, job: "job-1", facts: expected, digest: hash(canonical) });
  });
  it("accepts the approved independently verified readback result shape", async () => {
    const f = fixture(), bytes = Buffer.from(JSON.stringify(f.facts));
    const source = { async read() { return { job: "job-1", bytes, sha256: hash(bytes),
      spec: { sha256: hash(f.spec), releaseSha256: digest, roster: [target] } }; } };
    await expect(observeAction(target, action, 1, source)).resolves.toMatchObject({
      job: "job-1", facts: { ...f.facts, specSha256: hash(f.spec) },
    });
  });
  it("does not accept a claimant's matching inbox as a managed job", async () => {
    const f = fixture();
    rmSync(join(f.root, "observations", `${action}.pin.json`));
    f.file(`inbox/${target}.${action}.json`, JSON.stringify(f.facts));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("observation-missing");
  });
  it("rejects a job pinned to a different target or intent", async () => {
    const f = fixture();
    f.file(`observations/${action}.pin.json`, JSON.stringify({ ...f.pin, target: other }));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    f.file(`observations/${action}.pin.json`, JSON.stringify({ ...f.pin, intentAt: 2 }));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("rejects capture bytes changed after independent readback", async () => {
    const f = fixture(); const source = managedReadback(f.root);
    const altered = { async read(t: string, a: string, time: number) {
      const result = await source.read(t, a, time);
      return { ...result, bytes: Buffer.from('{"run":"changed"}') };
    } };
    await expect(observeAction(target, action, 1, altered)).rejects.toThrow("evidence-conflict");
  });
  it("preserves stale census and cached status for E to assess", async () => {
    const f = fixture();
    f.file(`observations/${action}.capture`, JSON.stringify({ run, step: "verify", revision: 1,
      censusAt: 0, homes: [], health: { doctor: "ok", sync: "ok", status: "ok" } }));
    const result = await observeAction(target, action, 1, managedReadback(f.root));
    expect(result.facts).toMatchObject({ censusAt: 0, homes: [], health: { status: "ok" } });
  });
  it("rejects malformed, unknown, and claimant-provided spec fields", async () => {
    const f = fixture(); const path = `observations/${action}.capture`;
    for (const raw of ["{", "[]", JSON.stringify({ ...f.facts, extra: true }), JSON.stringify({ ...f.facts, specSha256: digest }), JSON.stringify({ ...f.facts, revision: 1.5 })]) {
      f.file(path, raw);
      await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    }
  });
  it("refuses symlinks, multiple links, and non-private captures", async () => {
    const f = fixture(); const capture = join(f.root, "observations", `${action}.capture`);
    chmodSync(capture, 0o644);
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    chmodSync(capture, 0o600); linkSync(capture, join(f.root, "extra"));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
    rmSync(join(f.root, "extra")); rmSync(capture); symlinkSync(join(f.root, "spec.json"), capture);
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("rejects stale and oversized captures", async () => {
    const f = fixture(); const path = join(f.root, "observations", `${action}.capture`);
    utimesSync(path, 0, 0);
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("stale");
    f.file(`observations/${action}.capture`, Buffer.alloc(1024 * 1024 + 1));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("keeps nested structured facts and rejects unknown nested fields", async () => {
    const f = fixture(); const path = `observations/${action}.capture`;
    const home = { sessionId: "s", machine: target, epoch: 2, owner: { pid: 3, birth: "b" }, role: "ordinary", build: "build" };
    const job = { mode: "hub", label: "test", definitionSha256: digest, node: "/node", path: "/path", active: false, pid: null, birth: null };
    f.file(path, JSON.stringify({ run, step: "verify", revision: 1, homes: [home], jobs: [job] }));
    const observed = await observeAction(target, action, 1, managedReadback(f.root));
    expect(observed.facts).toMatchObject({ homes: [home], jobs: [job] });
    f.file(path, JSON.stringify({ run, step: "verify", revision: 1, homes: [{ ...home, extra: true }] }));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("accepts an empty PATH only for inactive jobs", async () => {
    const f = fixture();
    const path = `observations/${action}.capture`;
    const job = { mode: "hub", label: "test", definitionSha256: digest, node: "/node", path: "", active: false, pid: null, birth: null };
    f.file(path, JSON.stringify({ run, step: "pause", revision: 1, jobs: [job] }));
    expect((await observeAction(target, action, 1, managedReadback(f.root))).facts.jobs).toEqual([job]);
    f.file(path, JSON.stringify({ run, step: "pause", revision: 1, jobs: [{ ...job, active: true, pid: 3, birth: "b" }] }));
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
  it("requires the target to be in the sealed roster", async () => {
    const f = fixture();
    await expect(observeAction(other, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  });
});


it("binds a real record, observer and receipt to the sealed spec", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "fleet-binding-")); roots.push(root);
  const now = Date.now();
  const spec: FleetSpec = { version: 2, hub: target, archiveSha256: digest, runtimeSha256: digest, rosterSha256: digest, drainBudgetMs: 120000, run, readyAt: now - 1000, releaseSha256: digest, schema: 1, runtime: "node", build: "build", machines: [target], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [target]: digest } };
  let state = await openRun(root, spec);
  const action = actionId(run, target, "preflight", state.specSha256, 0);
  state = await transition(root, state.revision, { kind: "intent", target, action, step: "preflight" });
  const entry = state.targets[0].history[0];
  mkdirSync(join(root, "observations"), { mode: 0o700 }); mkdirSync(join(root, "inbox"), { mode: 0o700 });
  writeFileSync(join(root, "observations", `${action}.pin.json`), JSON.stringify({ version: 1, run, action, target, job: "job-1", intentAt: entry.intentAt }), { mode: 0o600 });
  writeFileSync(join(root, "observations", `${action}.capture`), JSON.stringify({ run, step: "preflight", revision: entry.revision }), { mode: 0o600 });
  const observed = await observeAction(target, action, entry.intentAt, managedReadback(root));
  expect(observed.facts.specSha256).toBe(state.specSha256);
  const reference = `${target}.${action}.json`;
  writeFileSync(join(root, "inbox", reference), JSON.stringify({ version: 1, run, target, action, step: "preflight", revision: entry.revision, at: observed.at, digest: observed.digest, owner: null, reference, exit: 0 }), { mode: 0o600 });
  expect(verifyReceipt(state, { target, action, reference }, observed)).toMatchObject({ kind: "success" });
});

it("rejects duplicate keys, escaped duplicate keys, BOMs and invalid UTF-8", async () => {
  const f = fixture(), path = `observations/${action}.capture`;
  const raw = JSON.stringify(f.facts);
  for (const input of [raw.replace('"step":"install"', '"step":"install","step":"install"'), raw.replace('"step":"install"', '"step":"install","st\\u0065p":"install"'), `\uFEFF${raw}`, Buffer.concat([Buffer.from(raw.slice(0, -1)), Buffer.from([0xff, 0x7d])])]) {
    f.file(path, input);
    await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
  }
  f.file(path, raw);
  f.file(`observations/${action}.pin.json`, JSON.stringify(f.pin).replace('"job":"job-1"', '"job":"job-1","job":"job-1"'));
  await expect(observeAction(target, action, 1, managedReadback(f.root))).rejects.toThrow("evidence-conflict");
});
