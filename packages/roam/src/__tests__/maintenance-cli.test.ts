import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity";
import * as registry from "@spider/herdr/sessions/registry";
import { beginPause, endPause, readPause, withAdmission } from "../maintenance";
import { createResumeMaintenance } from "../maintenance-resume";
import { readSavedPause, runMaintenance, runMaintenanceWithPorts, savePause } from "../maintenance-cli";
import * as preflight from "../preflight";
import * as jobs from "../maintenance-jobs";

const run = "a1111111-1111-4111-8111-111111111111";
const machine = "b2222222-2222-4222-8222-222222222222";
const digest = "a".repeat(64);
const ok = { ok: true } as const;
const no = { ok: false, reason: "unverified" } as const;
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function fixture(failed?: "authority" | "loaderCapability" | "externalInhibition") {
  const scratch = dirname(scratchDbPath("maintenance-cli"));
  const root = mkdtempSync(join(scratch, "maint-cli-"));
  onTestFinished(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  const file = join(root, "roam", "record.json");
  const record = { version: 1 as const, run, machine, action: run, releaseSha256: digest, rosterSha256: digest,
    observedAt: Date.now() - 1000, expiresAt: Date.now() + 60000, preflight: join(root, "roam", "preflight", run, machine, "proof.json"),
    authoritySha256: digest, loadersSha256: digest, inhibitionSha256: digest };
  writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  const job = { mode: "hub" as const, label: "test", definitionSha256: digest, node: "/node", path: "/path",
    active: true as const, pid: 123, birth: "birth" };
  let drained = false;
  const ports = {
    authority: async () => failed === "authority" ? no : ok,
    loaderCapability: async () => failed === "loaderCapability" ? no : ok,
    externalInhibition: async () => failed === "externalInhibition" ? no : ok,
    observeJobs: async () => drained ? [{ ...job, active: false as const, pid: null, birth: null }] : [job],
    drainJobs: async () => { drained = true; return ok; },
    verifyDrained: async () => ok,
    readPreflight: async () => ({ ...record, mode: "compatible" as const, stageSha256: digest,
      launchSha256: digest, transferSha256: digest, jobs: [job], result: "pass" as const }),
  };
  const output: string[] = [];
  const io = { out: (text: string) => output.push(text), err: (text: string) => output.push(text) };
  return { root, file, record, job, ports, io, output };
}

it("binds an unchanged previously saved snapshot to its authority and preflight", async () => {
  const f = fixture();
  await savePause(f.root, { record: f.record, jobs: [f.job], phase: "fenced" }, null);
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "stop-permitted", phase: "drained" });
});

it("waits for admitted startup to finish before publishing the fence or draining", async () => {
  const f = fixture(), entered = deferred(), release = deferred(), observing = deferred();
  let drains = 0;
  const start = withAdmission(f.root, async () => { entered.release(); await release.promise; return "started"; });
  try {
    await entered.promise;
    const ports = { ...f.ports, externalInhibition: async () => { observing.release(); return ok; },
      drainJobs: async () => { drains++; return f.ports.drainJobs(); } };
    const pause = runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports);
    await observing.promise;
    expect(readPause(f.root)).toBeNull();
    expect(drains).toBe(0);
    release.release();
    expect(await start).toEqual({ admitted: true, value: "started" });
    expect(await pause).toBe(0);
    expect(drains).toBe(1);
  } finally { release.release(); await start; }
});

it("reports a pause timeout without draining while admission is still held", async () => {
  const f = fixture(), entered = deferred(), release = deferred(), queued = deferred();
  let drains = 0;
  const start = withAdmission(f.root, async () => { entered.release(); await release.promise; });
  try {
    await entered.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const original = registry.withProcessLock;
    vi.spyOn(registry, "withProcessLock").mockImplementation((root, key, work, options) => {
      const result = original(root, key, work, options);
      if (key === "roam-maintenance") queued.release();
      return result;
    });
    const ports = { ...f.ports, drainJobs: async () => { drains++; return ok; } };
    const pause = runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports);
    await queued.promise;
    await vi.advanceTimersByTimeAsync(5001);
    expect(await pause).toBe(1);
    expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "pause-timeout" });
    expect(drains).toBe(0);
    expect(readPause(f.root)).toBeNull();
  } finally { release.release(); await start; vi.useRealTimers(); }
});

it("refuses to rebind a saved snapshot to a different owner birth", async () => {
  const f = fixture(), old = { ...f.job, birth: "original" };
  await savePause(f.root, { record: f.record, jobs: [old], phase: "fenced" }, null);
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "job-drift" });
  expect((await readSavedPause(f.root, run)).jobs).toEqual([old]);
  expect(readPause(f.root)).toBeNull();
});

it("refuses an authority record that differs from the original saved snapshot", async () => {
  const f = fixture();
  await savePause(f.root, { record: f.record, jobs: [f.job], phase: "fenced" }, null);
  writeFileSync(f.file, JSON.stringify({ ...f.record, action: "d4444444-4444-4444-8444-444444444444" }));
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "phase-conflict" });
  expect((await readSavedPause(f.root, run)).record).toEqual(f.record);
  expect(readPause(f.root)).toBeNull();
});

it("reports expired authorization without publishing a fence", async () => {
  const f = fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(f.record.expiresAt + 1);
    expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(1);
    expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "expired" });
    expect(readPause(f.root)).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("preserves a preflight cleanup refusal without publishing the fence", async () => {
  const f = fixture(), ports = { ...f.ports, readPreflight: async () => { throw Error("cleanup-unproved"); } };
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "cleanup-unproved" });
  expect(readPause(f.root)).toBeNull();
});

it("accepts the run and machine scoped compatible proof location", async () => {
  const f = fixture();
  const record = { ...f.record, preflight: join(f.root, "roam", "preflight", run, machine, "proof.json") };
  writeFileSync(f.file, JSON.stringify(record));
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "stop-permitted" });
});

it("passes only the compatible binding to the real preflight boundary", async () => {
  const f = fixture();
  const read = vi.spyOn(preflight, "readPreflight").mockRejectedValue(new Error("binding-mismatch"));
  expect(await runMaintenance(f.root, ["pause", "--run", run, "--record", f.file], f.io)).toBe(1);
  expect(read).toHaveBeenCalledWith(f.record.preflight, {
    version: 1, run, machine, releaseSha256: digest, rosterSha256: digest,
    observedAt: f.record.observedAt, expiresAt: f.record.expiresAt,
  });
  expect(readPause(f.root)).toBeNull();
});

it("does not claim authority is verified without an independent provider", async () => {
  const f = fixture();
  vi.spyOn(preflight, "readPreflight").mockImplementation(async () => await f.ports.readPreflight() as Awaited<ReturnType<typeof preflight.readPreflight>>);
  vi.spyOn(jobs, "observeJobs").mockResolvedValue([f.job]);
  expect(await runMaintenance(f.root, ["pause", "--run", run, "--record", f.file], f.io)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", checks: { authority: "unverified" } });
  expect(readPause(f.root)).toBeNull();
});

it("permits stop only when the independently supplied checks all pass and owners drain", async () => {
  const f = fixture();
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ run, phase: "drained", outcome: "stop-permitted" });
});

it.each(["authority", "loaderCapability", "externalInhibition"] as const)("reports %s unverified and refuses stop permission", async failed => {
  const f = fixture(failed);
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).not.toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ run, outcome: "hold", checks: { [failed]: "unverified" } });
});

it("does not drain or publish a fence when external inhibition is unverified", async () => {
  const f = fixture("externalInhibition"); let drains = 0;
  const ports = { ...f.ports, drainJobs: async () => { drains++; return f.ports.drainJobs(); } };
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports)).toBe(1);
  expect(drains).toBe(0);
  expect(readPause(f.root)).toBeNull();
});

it("status only reads the snapshot and reports revoked inhibition", async () => {
  const f = fixture();
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  const dir = join(f.root, "roam"), before = readdirSync(dir).sort();
  const name = before.find(value => value.startsWith("maintenance-snapshot-"))!;
  const bytes = readFileSync(join(dir, name));
  const ports = { ...f.ports, externalInhibition: async () => no };
  expect(await runMaintenanceWithPorts(f.root, ["status", "--run", run], f.io, ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", checks: { externalInhibition: "unverified" } });
  expect(readdirSync(dir).sort()).toEqual(before);
  expect(readFileSync(join(dir, name))).toEqual(bytes);
});

it("does not permit stop when the drain can no longer be verified", async () => {
  const f = fixture();
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  const before = readdirSync(join(f.root, "roam")).sort();
  const ports = { ...f.ports, verifyDrained: async () => ({ ok: false as const, reason: "observe" }) };
  expect(await runMaintenanceWithPorts(f.root, ["status", "--run", run], f.io, ports)).toBe(3);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "pending", reason: "observe" });
  expect(readdirSync(join(f.root, "roam")).sort()).toEqual(before);
});

it("reports drained status and rejects a stale phase update", async () => {
  const f = fixture();
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  const saved = await readSavedPause(f.root, run);
  await expect(savePause(f.root, { ...saved, phase: "resuming" }, "fenced")).rejects.toThrow("phase-conflict");
  expect(await runMaintenanceWithPorts(f.root, ["status", "--run", run], f.io, f.ports)).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ phase: "drained", outcome: "stop-permitted" });
});

it.each(["authority", "loaderCapability", "externalInhibition"] as const)("reports a revoked %s check in read-only status", async failed => {
  const f = fixture();
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  const ports = { ...f.ports, [failed]: async () => no };
  expect(await runMaintenanceWithPorts(f.root, ["status", "--run", run], f.io, ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", checks: { [failed]: "unverified" } });
});

it("holds if the authority file changes after the original snapshot", async () => {
  const f = fixture();
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(0);
  writeFileSync(f.file, JSON.stringify({ ...f.record, action: "d4444444-4444-4444-8444-444444444444" }));
  expect(await runMaintenanceWithPorts(f.root, ["status", "--run", run], f.io, f.ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", checks: { authority: "unverified" } });
});

it("observes a lost drain reply without dispatching a second drain", async () => {
  const f = fixture(); let calls = 0;
  const ports = { ...f.ports, drainJobs: async () => { calls++; await f.ports.drainJobs(); throw Error("lost reply"); } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(3);
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(0);
  expect(calls).toBe(1);
});

it("holds if the job is replaced before the drain is observed", async () => {
  const f = fixture(); let calls = 0;
  const ports = { ...f.ports, observeJobs: async () => {
    const jobs = await f.ports.observeJobs();
    return ++calls > 2 ? jobs.map(j => j.active ? { ...j, birth: "replacement" } : j) : jobs;
  }, drainJobs: async () => { throw Error("lost reply"); } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(3);
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "job-drift" });
});

it("never grants stop after a negative drain whose failure record could not be saved", async () => {
  const f = fixture(), open = fsPromises.open; let calls = 0;
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const ports = { ...f.ports, drainJobs: async () => {
    calls++; await f.ports.drainJobs();
    vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (typeof path === "string" && path.startsWith(join(f.root, "roam", "maintenance-snapshot-")) && path.endsWith(".new"))
        handle.sync = async () => { throw Error("write failed"); };
      return handle;
    });
    syncBuiltinESMExports(); return no;
  } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(1);
  vi.restoreAllMocks(); syncBuiltinESMExports();
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(1);
  expect(calls).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "drain-failed" });
});

it("reconfirms an unconfirmed published marker before it drains", async () => {
  const f = fixture(), dir = join(f.root, "roam"), marker = join(dir, "maintenance.json"), open = fsPromises.open;
  let drains = 0;
  const spy = vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if (path === dir && existsSync(marker)) handle.sync = async () => { throw Error("sync failed"); };
    return handle;
  });
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const ports = { ...f.ports, drainJobs: async () => { drains++; return f.ports.drainJobs(); } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "pause-unconfirmed" });
  expect(readPause(f.root)).toEqual({ version: 1, run });
  expect(drains).toBe(0);
  spy.mockRestore(); syncBuiltinESMExports();
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(0);
  expect(drains).toBe(1);
});

it("reconciles an interruption after marker publication before draining", async () => {
  const f = fixture(), marker = join(f.root, "roam", "maintenance.json"), rename = fsPromises.rename;
  let drains = 0;
  const spy = vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
    await rename(from, to);
    if (to === marker) throw Error("lost marker reply");
  });
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const ports = { ...f.ports, drainJobs: async () => { drains++; return f.ports.drainJobs(); } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(1);
  expect(readPause(f.root)).toEqual({ version: 1, run });
  expect(drains).toBe(0);
  spy.mockRestore(); syncBuiltinESMExports();
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(0);
  expect(drains).toBe(1);
});

it("refuses a foreign pause without draining", async () => {
  const f = fixture(), foreign = "c3333333-3333-4333-8333-333333333333";
  let drains = 0;
  await beginPause(f.root, foreign);
  const ports = { ...f.ports, drainJobs: async () => { drains++; return ok; } };
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "hold", reason: "pause-owner" });
  expect(readPause(f.root)).toEqual({ version: 1, run: foreign });
  expect(drains).toBe(0);
});

it("returns pending and never retries while an original owner survives", async () => {
  const f = fixture(); let drains = 0;
  const ports = { ...f.ports, drainJobs: async () => { drains++; return ok; } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(3);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "pending", reason: "owner-survived" });
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(3);
  expect(drains).toBe(1);
});

it.each(["hard link", "group readable"])("rejects an authority record that is %s", async kind => {
  const f = fixture();
  if (kind === "hard link") linkSync(f.file, join(f.root, "roam", "second-link.json"));
  else chmodSync(f.file, 0o640);
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, f.ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).not.toMatchObject({ outcome: "stop-permitted" });
  expect(readPause(f.root)).toBeNull();
});

it("does not drain if the roaming root changes during a capability check", async () => {
  const f = fixture(); let drains = 0;
  const ports = { ...f.ports, loaderCapability: async () => {
    renameSync(join(f.root, "roam"), join(f.root, "old-roam"));
    mkdirSync(join(f.root, "roam"), { mode: 0o700 });
    writeFileSync(join(f.root, "roam", "config.json"), "{}", { mode: 0o600 });
    return ok;
  }, drainJobs: async () => { drains++; return ok; } };
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports)).toBe(1);
  expect(drains).toBe(0);
  expect(readPause(f.root)).toBeNull();
});

it("rejects a symlinked authority record", async () => {
  const f = fixture(), link = join(f.root, "roam", "linked.json");
  symlinkSync(f.file, link);
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", link], f.io, f.ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).not.toMatchObject({ outcome: "stop-permitted" });
});

it("accepts the manager's empty inactive path after draining and in status", async () => {
  const f = fixture();
  const ports = { ...f.ports, observeJobs: async () => (await f.ports.observeJobs()).map(j => j.active ? j : { ...j, path: "" }) };
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports)).toBe(0);
  expect(await runMaintenanceWithPorts(f.root, ["status", "--run", run], f.io, ports)).toBe(0);
});

it("reobserves an uncertain manager stop without issuing a second stop", async () => {
  const f = fixture(); let calls = 0;
  const ports = { ...f.ports, drainJobs: async () => { calls++; await f.ports.drainJobs(); return { ok: false as const, reason: "observe" }; } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(3);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ outcome: "pending", reason: "observe" });
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(0);
  expect(calls).toBe(1);
});

it("does not grant stop after an uncertain drain until the old owners are proved gone", async () => {
  const f = fixture(); let verified = false;
  const ports = { ...f.ports, verifyDrained: async () => verified ? ok : { ok: false as const, reason: "observe" },
    drainJobs: async () => { await f.ports.drainJobs(); return { ok: false as const, reason: "observe" }; } };
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(3);
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(3);
  verified = true;
  expect(await runMaintenanceWithPorts(f.root, args, f.io, ports)).toBe(0);
});

it("does not clear a fence while a pause retry is still deciding stop permission", async () => {
  const f = fixture(), entered = deferred(), release = deferred(), waiting = deferred(), unsafe = deferred(), cleared = deferred();
  const args = ["pause", "--run", run, "--record", f.file];
  expect(await runMaintenanceWithPorts(f.root, args, f.io, f.ports)).toBe(0);
  let blocked = false;
  const ports = { ...f.ports, externalInhibition: async () => { if (!blocked) { blocked = true; entered.release(); await release.promise; } return ok; } };
  const pause = runMaintenanceWithPorts(f.root, args, f.io, ports);
  onTestFinished(async () => { release.release(); await pause.catch(() => {}); });
  await entered.promise;
  const dir = join(f.root, "roam"), file = join(dir, "resume.json");
  const record = { ...f.record, publication: "abort-before-publication", claimSha256: digest, readbackSha256: digest, originalSha256: digest, pauseSha256: digest };
  const bytes = Buffer.from(JSON.stringify(record)); writeFileSync(file, bytes, { mode: 0o600 });
  const recordSha256 = createHash("sha256").update(bytes).digest("hex");
  const original = registry.withProcessLock;
  vi.spyOn(registry, "withProcessLock").mockImplementation((root, key, work, options) => {
    const result = original(root, key, work, options);
    if (key === "maintenance-operation") waiting.release();
    if (key === "maintenance-cli") unsafe.release();
    return result;
  });
  const resume = createResumeMaintenance({
    readSavedPause, savePause, readPause, endPause: async (root, id) => { cleared.release(); return endPause(root, id); },
    observeJobs: f.ports.observeJobs, restoreJobs: async () => ok,
    authorization: async () => ({ directory: dir, recordSha256, pauseSha256: digest }),
    publication: async () => ok, readback: async () => ok, settle: async () => ok, now: () => 1000,
  })(f.root, run, file, f.io);
  onTestFinished(async () => { release.release(); await resume.catch(() => {}); });
  expect(await Promise.race([waiting.promise.then(() => "waiting"), unsafe.promise.then(() => "inner"), cleared.promise.then(() => "cleared")])).toBe("waiting");
  expect(readPause(f.root)).toEqual({ version: 1, run });
  release.release();
  expect(await pause).toBe(0);
  await resume;
});

it("accepts a job that was already inactive with an empty path", async () => {
  const f = fixture();
  const idle = { ...f.job, path: "", active: false as const, pid: null, birth: null };
  const ports = { ...f.ports, observeJobs: async () => [idle],
    drainJobs: async () => ok, readPreflight: async () => ({ ...await f.ports.readPreflight(), jobs: [idle] }) };
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", f.file], f.io, ports)).toBe(0);
});
