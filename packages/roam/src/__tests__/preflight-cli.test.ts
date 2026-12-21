import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPreflight, runPreflight, type Binding, type PreflightPorts } from "../preflight";
import { probeTransfer, type ProbeFileRoute } from "../preflight-transfer";

const run = "11111111-1111-4111-8111-111111111111";
const site = "22222222-2222-4222-8222-222222222222";
const peerId = "33333333-3333-4333-8333-333333333333";
const sha = "a".repeat(64), release = "b".repeat(64);
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "preflight-cli-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const peer = { machineId: peerId, alias: "peer", node: "/bin/node", pi: "/bin/pi", cli: "/bin/cli", core: "/bin/core", globalRoot: "/peer/root" };
  writeFileSync(join(root, "roam/config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: site, hubMachineId: site, peers: [peer], coreUnit: "core" }), { mode: 0o600 });
  const dir = join(root, "roam/preflight", run, site); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const request = join(dir, "request.json"), archive = join(root, "stage.tgz");
  writeFileSync(request, JSON.stringify({ version: 1, run, release: { path: archive, sha256: sha } }), { mode: 0o600 });
  const input = { node: "/bin/node", path: "/bin", activeCli: "/bin/cli", stageDir: join(root, "stage"), depsRoot: join(root, "deps"), archivePath: archive, archiveSha256: sha, role: "hub" as const };
  const job = { mode: "hub" as const, label: "owned", definitionSha256: "c".repeat(64), node: "/bin/node", path: "/bin", active: true as const, pid: 10, birth: "birth" };
  const files = new Map<string, Buffer>();
  const route: ProbeFileRoute = {
    resolve: async () => peerId,
    put: async (path, bytes) => { files.set(path, bytes); },
    read: async (path, max) => { const bytes = files.get(path); if (!bytes) throw new Error("not-found"); return bytes.subarray(0, max); },
    remove: async path => files.delete(path),
  };
  const ports: PreflightPorts = {
    root, now: () => 1000,
    window: async () => ({ observedAt: 900, expiresAt: 2000, releaseSha256: release }),
    launchInputs: async () => ({ service: input, detached: input }),
    observeJobs: async () => [job],
    launch: async () => ({ ok: true, files: [{ path: "file", sha256: sha }], deps: [{ path: "dep", sha256: sha, size: 1 }] }),
    reserve: async () => ({ route, scratchRoot: "/peer/root/roam/preflight", settle: async () => {} }),
    transfer: probeTransfer,
    confirmAbsent: async (_, path) => files.has(path) ? { ok: false, reason: "present" } : { ok: true },
  };
  const out: string[] = [], err: string[] = [];
  return { root, request, input, job, ports, out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

describe("compatible preflight", () => {
  it("observes service jobs against the global root both times", async () => {
    const f = fixture(); const observed: string[] = [];
    f.ports.observeJobs = async root => { observed.push(root); return [f.job]; };
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(0);
    expect(observed).toEqual([f.root, f.root]);
  });
  it("passes only after a staged launch and independently confirmed peer cleanup", async () => {
    const f = fixture();
    const exit = await runPreflight(["--request", f.request], f.io, f.ports);
    expect(exit, f.err.join(" ")).toBe(0);
    expect(f.err).toEqual([]);
    expect(f.out.join("")).not.toContain(f.root);
    expect(existsSync(join(f.root, "roam/preflight", run, site, "proof.json"))).toBe(true);
  });
  it("rejects a proof whose saved probe evidence has been changed", async () => {
    const f = fixture(); vi.spyOn(Date, "now").mockReturnValue(1000);
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(0);
    const dir = join(f.root, "roam/preflight", run, site), file = join(dir, "proof.json"), probe = join(dir, "probe.json");
    const proof = JSON.parse(readFileSync(file, "utf8"));
    const expected: Binding = (({ version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt }) =>
      ({ version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt }))(proof);
    expect(existsSync(probe)).toBe(true);
    writeFileSync(probe, "{}", { mode: 0o600 });
    await expect(readPreflight(file, expected, async () => true)).rejects.toThrow();
  });
  it("rejects a changed job identity in the saved proof", async () => {
    const f = fixture(); vi.spyOn(Date, "now").mockReturnValue(1000);
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(0);
    const file = join(f.root, "roam/preflight", run, site, "proof.json"), proof = JSON.parse(readFileSync(file, "utf8"));
    const expected: Binding = (({ version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt }) =>
      ({ version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt }))(proof);
    writeFileSync(file, JSON.stringify({ ...proof, jobs: [{ ...proof.jobs[0], birth: "another-birth" }] }));
    await expect(readPreflight(file, expected, async () => true)).rejects.toThrow();
  });
  it("rejects expired or malformed persisted proof", async () => {
    const f = fixture(); vi.spyOn(Date, "now").mockReturnValue(1000);
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(0);
    const file = join(f.root, "roam/preflight", run, site, "proof.json");
    const proof = JSON.parse(readFileSync(file, "utf8"));
    const expected: Binding = (({ version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt }) =>
      ({ version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt }))(proof);
    await expect(readPreflight(file, expected)).rejects.toThrow();
    await expect(readPreflight(file, expected, async () => true)).resolves.toMatchObject({ result: "pass" });
    vi.spyOn(Date, "now").mockReturnValue(2000);
    await expect(readPreflight(file, expected, async () => true)).rejects.toThrow();
    vi.spyOn(Date, "now").mockReturnValue(1000);
    writeFileSync(file, JSON.stringify({ ...proof, jobs: [null] }));
    await expect(readPreflight(file, expected, async () => true)).rejects.toThrow();
  });
  it("refuses a broken service PATH even when the detached launcher works", async () => {
    const f = fixture();
    f.ports.observeJobs = async () => [{ ...f.job, path: "/missing" }];
    f.ports.launch = async input => input.path === "/missing" ? { ok: false, reason: "service-path" } : { ok: true, files: [], deps: [] };
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(1);
    expect(f.err.join("")).toContain("service-path");
    expect(existsSync(join(f.root, "roam/preflight", run, site, "proof.json"))).toBe(false);
  });
  it("refuses a stale stage", async () => {
    const f = fixture(); f.ports.launch = async () => ({ ok: false, reason: "stage-digest" });
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(1);
    expect(f.err.join("")).toContain("stage-digest");
  });
  it("refuses a changed job birth before issuing proof", async () => {
    const f = fixture(); let reads = 0;
    f.ports.observeJobs = async () => [{ ...f.job, birth: ++reads === 1 ? "birth" : "new-birth" }];
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(1);
    expect(f.err.join("")).toContain("job-drift");
    expect(existsSync(join(f.root, "roam/preflight", run, site, "proof.json"))).toBe(false);
  });
  it("refuses a cleanup confirmation if the enrolled route changes", async () => {
    const f = fixture();
    f.ports.confirmAbsent = async route => { route.resolve = async () => site; return { ok: true }; };
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(1);
    expect(f.err.join("")).toContain("transfer-route");
  });
  it("holds a provisional transfer when fresh absence is not confirmed", async () => {
    const f = fixture(); f.ports.confirmAbsent = async () => ({ ok: false, reason: "unknown" });
    expect(await runPreflight(["--request", f.request], f.io, f.ports)).toBe(1);
    expect(f.err.join("")).toContain("cleanup-unproved");
    expect(existsSync(join(f.root, "roam/preflight", run, site, "proof.json"))).toBe(false);
  });
});

it("uses the pinned definition PATH when no service process is running",async()=>{
  const f=fixture();
  f.ports.observeJobs=async()=>[{...f.job,active:false,path:"",pid:null,birth:null}];
  const pinned={...f.input,deployPin:{nodeSha256:sha,nodeVersion:"v22",abi:"127",activeSha256:sha}};
  f.ports.launchInputs=async()=>({service:pinned,detached:pinned});
  const paths:string[]=[], launch=f.ports.launch;
  f.ports.launch=async input=>{paths.push(input.path);return launch(input);};
  expect(await runPreflight(["--request",f.request],f.io,f.ports)).toBe(0);
  expect(paths).toEqual(["/bin","/bin"]);
});

it("accepts an installed inactive job with no effective process PATH", async () => {
  const f = fixture();
  f.ports.observeJobs = async () => [f.job, { ...f.job, mode: "hub-v0", label: "idle", active: false, path: "", pid: null, birth: null }];
  const paths: string[] = [];
  const launch = f.ports.launch;
  f.ports.launch = async input => { paths.push(input.path); return launch(input); };
  expect(await runPreflight(["--request", f.request], f.io, f.ports), f.err.join(" ")).toBe(0);
  expect(paths).toEqual(["/bin", "/bin"]);
});
