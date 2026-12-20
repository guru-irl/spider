import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity";
import { runMaintenanceWithPorts } from "../maintenance-cli";

const run = "a1111111-1111-4111-8111-111111111111";
const machine = "b2222222-2222-4222-8222-222222222222";
const digest = "a".repeat(64);
const ok = { ok: true } as const;
const no = { ok: false, reason: "unverified" } as const;

function fixture(failed?: "authority" | "loaderCapability" | "externalInhibition") {
  const scratch = dirname(scratchDbPath("maintenance-cli"));
  const root = mkdtempSync(join(scratch, "maint-cli-"));
  onTestFinished(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const file = join(root, "roam", "record.json");
  const record = { version: 1, run, machine, action: run, releaseSha256: digest, rosterSha256: digest,
    observedAt: Date.now() - 1000, expiresAt: Date.now() + 60000, preflight: join(root, "roam", "proof.json"),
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
    readPreflight: async () => ({ ...record, mode: "compatible" as const, stageSha256: digest,
      launchSha256: digest, transferSha256: digest, jobs: [job], result: "pass" as const }),
  };
  const output: string[] = [];
  const io = { out: (text: string) => output.push(text), err: (text: string) => output.push(text) };
  return { root, file, ports, io, output };
}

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

it("rejects a symlinked authority record", async () => {
  const f = fixture(), link = join(f.root, "roam", "linked.json");
  symlinkSync(f.file, link);
  expect(await runMaintenanceWithPorts(f.root, ["pause", "--run", run, "--record", link], f.io, f.ports)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).not.toMatchObject({ outcome: "stop-permitted" });
});
