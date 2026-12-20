import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity";
import { createResumeMaintenance, type Check, type ResumePorts } from "../maintenance-resume";
import type { SavedPause } from "../maintenance-cli";
import type { Job } from "../maintenance-jobs";

const run = "a1111111-1111-4111-8111-111111111111", action = "b2222222-2222-4222-8222-222222222222";
const machine = "c3333333-3333-4333-8333-333333333333", sha = "a".repeat(64), pauseSha = "b".repeat(64);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const base = { version: 1 as const, run, action, machine, releaseSha256: sha, rosterSha256: sha,
  observedAt: 100, expiresAt: 9000, preflight: "proof", authoritySha256: sha, loadersSha256: sha, inhibitionSha256: sha };
const job = { mode: "hub" as const, label: "test", definitionSha256: sha, node: "/node", path: "/bin",
  active: true as const, pid: 10, birth: "old" };

function fixture() {
  const scratch = join(realpathSync(process.cwd()), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "resume-")), dir = join(root, "roam", "state"), file = join(dir, "resume.json");
  onTestFinished(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("synthetic");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let saved: SavedPause = { record: base, jobs: [job], phase: "drained" }, marker = true, starts = 0;
  let jobs: Job[] =
    [{ ...job, path: "", active: false, pid: null, birth: null }];
  let record = { ...base, publication: "abort-before-publication", claimSha256: sha, readbackSha256: sha, originalSha256: sha, pauseSha256: pauseSha };
  let recordSha = "";
  const writeRecord = () => { const bytes = Buffer.from(JSON.stringify(record)); writeFileSync(file, bytes, { mode: 0o600 }); recordSha = digest(bytes); };
  writeRecord();
  const errors: string[] = [], outputs: string[] = [];
  const io = { out: (text: string) => { outputs.push(text); }, err: (text: string) => { errors.push(text); } };
  const ports: ResumePorts = {
    readSavedPause: async () => saved,
    savePause: async (_root: string, next: SavedPause, prior: SavedPause["phase"] | null) => { if (saved.phase !== prior) throw Error("phase-conflict"); saved = next; },
    readPause: () => marker ? { version: 1 as const, run } : null,
    endPause: async (): Promise<"released" | "released-unconfirmed"> => { marker = false; return "released"; },
    observeJobs: async () => jobs,
    restoreJobs: async () => { starts++; jobs = [{ ...job, pid: 11, birth: "new" }]; return { ok: true as const }; },
    authorization: async (): Promise<{ directory: string; recordSha256: string; pauseSha256: string } | null> => ({ directory: dir, recordSha256: recordSha, pauseSha256: pauseSha }),
    publication: async (): Promise<Check> => ({ ok: true }), readback: async (): Promise<Check> => ({ ok: true }),
    settle: async (): Promise<Check> => ({ ok: true }), now: () => 1000,
  };
  const resume = () => createResumeMaintenance(ports)(root, run, file, io);
  return { root, dir, file, ports, resume, writeRecord, errors, outputs, get record() { return record; },
    setRecord(value: typeof record) { record = value; }, setJobs(value: typeof jobs) { jobs = value; },
    setMarker(value: boolean) { marker = value; }, setSaved(value: SavedPause) { saved = value; }, state: () => ({ saved, marker, starts, jobs }) };
}

it("restores a proved unchanged pre-publication abort", async () => {
  const f = fixture();
  expect(await f.resume()).toBe(0);
  expect(f.state().marker).toBe(false); expect(f.outputs[0]).toMatch(/^\{/); expect(JSON.parse(f.outputs[0])).toMatchObject({ version: 1, run, machine, phase: "resume", outcome: "success" });
  expect(f.state().starts).toBe(1);
  expect(f.state().saved.phase).toBe("restored");
  expect(JSON.parse(readFileSync(join(f.dir, `restore-intent-${run}.json`), "utf8")).done).toBe(true);
});

it("holds an ambiguous start and waits for settlement before retrying", async () => {
  const f = fixture();
  const restore = f.ports.restoreJobs;
  f.ports.restoreJobs = async () => { throw Error("lost reply"); };
  expect(await f.resume()).toBe(3);
  expect(f.state().saved.phase).toBe("resuming");
  f.ports.restoreJobs = restore;
  f.ports.settle = async () => ({ ok: false as const, reason: "restore-unsettled" });
  expect(await f.resume()).toBe(3);
  expect(f.state().starts).toBe(0);
  f.ports.settle = async () => { throw Error("settlement unavailable"); };
  expect(await f.resume()).toBe(3);
  f.ports.settle = async () => ({ ok: true as const });
  expect(await f.resume()).toBe(0);
  expect(f.state().starts).toBe(1);
});

it.each([["failed", "install-failed"], ["unknown", "install-unknown"]])("never restarts after %s publication even if readback matches", async (publication, reason) => {
  const f = fixture();
  f.setRecord({ ...f.record, publication }); f.writeRecord();
  expect(await f.resume()).toBe(1);
  expect(f.errors.some(text => JSON.parse(text).reason === reason)).toBe(true);
  expect(f.state().marker).toBe(true);
  expect(f.state().starts).toBe(0);
});
it("holds an unsuccessful publication even when readback matches", async () => {
  const f = fixture(); f.setRecord({ ...f.record, publication: "success" }); f.writeRecord();
  f.ports.publication = async () => ({ ok: false, reason: "install-failed" });
  expect(await f.resume()).toBe(1); expect(f.errors.some(text => JSON.parse(text).reason === "install-failed")).toBe(true); expect(f.state().marker).toBe(true); expect(f.state().starts).toBe(0);
});

it("does not clear the fence for a forged or non-private record", async () => {
  const f = fixture();
  writeFileSync(f.file, JSON.stringify({ ...f.record, action: run }));
  expect(await f.resume()).toBe(1);
  expect(f.errors.some(text => JSON.parse(text).reason === "unauthorized")).toBe(true);
  f.writeRecord(); chmodSync(f.file, 0o644);
  expect(await f.resume()).toBe(1);
  expect(f.state().marker).toBe(true);
  expect(f.state().starts).toBe(0);
});

it("observes a lost reply instead of starting twice", async () => {
  const f = fixture(), restore = f.ports.restoreJobs;
  f.ports.restoreJobs = async (root, jobs) => { await restore(root, jobs); throw Error("lost reply"); };
  expect(await f.resume()).toBe(3);
  expect(f.state().starts).toBe(1);
  expect(await f.resume()).toBe(0);
  expect(f.state().starts).toBe(1);
});

it("reconciles an unconfirmed clear before restoring", async () => {
  const f = fixture(), clear = f.ports.endPause;
  f.ports.endPause = async () => { f.setMarker(false); return "released-unconfirmed"; };
  expect(await f.resume()).toBe(3);
  expect(f.state().starts).toBe(0);
  f.ports.endPause = clear;
  expect(await f.resume()).toBe(0);
  expect(f.state().starts).toBe(1);
});

it("holds if external inhibition is lost while acquiring the lock", async () => {
  const f = fixture(), authorize = f.ports.authorization;
  let calls = 0;
  f.ports.authorization = async (root, id, saved) => ++calls === 1 ? authorize(root, id, saved) : null;
  expect(await f.resume()).toBe(1);
  expect(f.state().marker).toBe(true);
  expect(f.state().starts).toBe(0);
});

it("holds the pause when a job definition drifts", async () => {
  const f = fixture();
  f.setJobs([{ ...job, definitionSha256: "c".repeat(64), active: false, pid: null, birth: null }]);
  expect(await f.resume()).toBe(1);
  expect(f.state().marker).toBe(true);
  expect(f.state().starts).toBe(0);
});

it("does not report restored while a pause is present again", async () => {
  const f = fixture();
  expect(await f.resume()).toBe(0);
  f.setMarker(true);
  expect(await f.resume()).toBe(1);
  expect(f.state().marker).toBe(true);
});

it("restores the full saved set while keeping originally inactive jobs stopped", async () => {
  const f = fixture();
  const idle = { ...job, mode: "hub-v0" as const, label: "idle", path: "", active: false as const, pid: null, birth: null };
  const saved = await f.ports.readSavedPause(f.root, run);
  f.ports.readSavedPause = async () => ({ ...saved, jobs: [job, idle] });
  let current: Job[] = [{ ...job, path: "", active: false, pid: null, birth: null }, idle];
  f.ports.observeJobs = async () => current;
  f.ports.restoreJobs = async (_root: string, all: readonly Job[]) => {
    if (all.length !== 2 || !all[0].active || all[1].active) return { ok: false as const, reason: "job-drift" };
    current = [{ ...job, pid: 11, birth: "new" }, idle];
    return { ok: true as const };
  };
  expect(await f.resume()).toBe(0);
  expect(current[0]).toMatchObject({ active: true, pid: 11 });
  expect(current[1]).toMatchObject({ active: false, path: "" });
});

it("returns pending for an uncertain manager start", async () => {
  const f = fixture();
  f.ports.restoreJobs = async () => ({ ok: false as const, reason: "observe" });
  expect(await f.resume()).toBe(3);
  expect(JSON.parse(f.errors.at(-1)!)).toMatchObject({ outcome: "pending", reason: "restore-unsettled" });
});

it("does not mistake the original owner for a restored job on retry", async () => {
  const f = fixture();
  const saved = await f.ports.readSavedPause(f.root, run);
  f.setSaved({ ...saved, phase: "resuming" }); f.setMarker(false); f.setJobs([job]);
  expect(await f.resume()).toBe(1);
  expect(JSON.parse(f.errors.at(-1)!)).toMatchObject({ outcome: "hold", reason: "job-drift" });
});
