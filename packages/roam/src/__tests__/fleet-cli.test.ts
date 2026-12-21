import { workerPins, type FleetSpec } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRun } from "../fleet-record";
import { runFleetWith, runFleet } from "../fleet-cli";

vi.mock("@spider/herdr/sessions/id-lock", () => ({ localBootId: async () => "00000000-0000-4000-8000-000000000009" }));

const target = "a1111111-1111-4111-8111-111111111111";
const action = "c3333333-3333-4333-8333-333333333333";
const runId = "d4444444-4444-4444-8444-444444444444";
const digest = "a".repeat(64);
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); } });
function fixture() {
  vi.spyOn(Date, "now").mockReturnValue(2000);
  const root = mkdtempSync(join(tmpdir(), "fleet-cli-")); roots.push(root);
  const directory = join(root, "run"); mkdirSync(directory, { mode: 0o700 });
  const spec = join(root, "input.json");
  const value: FleetSpec = { version: 2, hub: target, archiveSha256: digest, ...workerPins(runId,{[target]:digest}), rosterSha256: digest, drainBudgetMs: 120000, run: runId, readyAt: 1000, releaseSha256: digest, schema: 1, runtime: "node", build: fixtureBuild, machines: [target], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [target]: digest } };
  writeFileSync(spec, JSON.stringify(value, null, 2), { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
  return { root, directory, spec, value, out, err, io };
}

it("rejects malformed or inapplicable options without opening a run", async () => {
  const f = fixture();
  for (const args of [[], ["start", "--run-dir", f.directory], ["status", "--run-dir", f.directory, "--spec", f.spec], ["resume", "--run-dir", f.directory, "--run-dir", f.directory], ["resume", "--run-dir", "--receipt", "x"]]) expect(await runFleet(args, f.io)).toBe(2);
  expect(readdirSync(f.directory)).toEqual([]);
});

it("reports closed start and resume as holds and status reads the real record", async () => {
  const f = fixture();
  expect(await runFleet(["start", "--run-dir", f.directory, "--spec", f.spec], f.io)).toBe(1);
  expect(JSON.parse(f.out.pop()!)).toMatchObject({ run: runId, phase: "start", outcome: "hold", reason: "observation-missing" });
  const before = readFileSync(join(f.directory, "fleet.json"));
  chmodSync(f.directory, 0o500);
  expect(await runFleet(["status", "--run-dir", f.directory], f.io)).toBe(3);
  expect(JSON.parse(f.out.pop()!)).toMatchObject({ run: runId, phase: "status", outcome: "active" });
  expect(readFileSync(join(f.directory, "fleet.json"))).toEqual(before);
  chmodSync(f.directory, 0o700);
  expect(await runFleet(["resume", "--run-dir", f.directory], f.io)).toBe(1);
  expect(JSON.parse(f.out.pop()!)).toMatchObject({ phase: "resume", outcome: "hold", reason: "observation-missing" });
  expect(readdirSync(f.directory)).not.toContain("outbox");
});

it("reports the original deadline consistently on resume and status", async () => {
  const f = fixture(); await runFleet(["start", "--run-dir", f.directory, "--spec", f.spec], f.io);
  vi.mocked(Date.now).mockReturnValue(601000);
  expect(await runFleet(["resume", "--run-dir", f.directory], f.io)).toBe(1);
  expect(JSON.parse(f.out.pop()!)).toMatchObject({ outcome: "hold", reason: "observation-missing" });
  expect(await runFleet(["status", "--run-dir", f.directory], f.io)).toBe(3);
  expect(JSON.parse(f.out.pop()!)).toMatchObject({ outcome: "active", deadline: 601000, overtime: true });
});

it("rejects duplicate keys, a BOM, and invalid UTF-8 in the input spec", async () => {
  const f = fixture(), json = JSON.stringify(f.value);
  for (const bytes of [Buffer.from(json.replace('"version":2', '"version":2,"version":2')), Buffer.from(`\uFEFF${json}`), Buffer.concat([Buffer.from(json.slice(0, -1)), Buffer.from([0xff, 0x7d])])]) {
    writeFileSync(f.spec, bytes);
    expect(await runFleet(["start", "--run-dir", f.directory, "--spec", f.spec], f.io)).toBe(1);
    expect(f.err.pop()).toBe("record-invalid\n");
    expect(readdirSync(f.directory)).toEqual([]);
  }
});

it("forwards a digest-named receipt to the fleet step",async()=>{
  const f=fixture(); await runFleet(["start","--run-dir",f.directory,"--spec",f.spec],f.io);
  const inbox=join(f.directory,"inbox"), reference=`${target}.${digest}.json`, file=join(inbox,reference);
  mkdirSync(inbox,{mode:0o700}); writeFileSync(file,"{}",{mode:0o600});
  const advance=vi.fn(async (run:Awaited<ReturnType<typeof openRun>>)=>run);
  await runFleetWith(["resume","--run-dir",f.directory,"--receipt",file],f.io,{openRun,advance,fleetStatus:async()=>1});
  expect(advance).toHaveBeenCalledWith(expect.anything(),{target,action:digest,reference},expect.anything());
});

it("refuses foreign, symlinked, hardlinked and non-private receipts", async () => {
  const f = fixture(); await runFleet(["start", "--run-dir", f.directory, "--spec", f.spec], f.io);
  const inbox = join(f.directory, "inbox"); mkdirSync(inbox, { mode: 0o700 });
  const name = `${target}.${digest}.json`, good = join(inbox, name), other = join(f.root, name);
  writeFileSync(other, "{}", { mode: 0o600 });
  const check = (file: string) => runFleet(["resume", "--run-dir", f.directory, "--receipt", file], f.io);
  expect(await check(other)).toBe(1);
  symlinkSync(other, good); expect(await check(good)).toBe(1); rmSync(good);
  linkSync(other, good); expect(await check(good)).toBe(1); rmSync(good); rmSync(other);
  writeFileSync(good, "{}", { mode: 0o644 }); chmodSync(good, 0o644); expect(await check(good)).toBe(1);
  expect(f.err.at(-1)).toBe("receipt-invalid\n");
});
