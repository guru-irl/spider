import { workerPins, closeRun, openRun, transition, type FleetSpec } from "../fleet-record";
import { fixtureBuild } from "./deploy-fakes";
import { actionId } from "../deploy-wire";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetStatus } from "../fleet-status";

vi.mock("@spider/herdr/sessions/id-lock", () => ({ localBootId: async () => "00000000-0000-4000-8000-000000000009" }));

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const machine = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const digest = "a".repeat(64);
const spec: FleetSpec = { version: 2, hub: machine, archiveSha256: digest, ...workerPins(run,{[machine]:digest}), rosterSha256: digest, drainBudgetMs: 120000, run, readyAt: 1000, releaseSha256: digest, schema: 1, runtime: "node", build: fixtureBuild, machines: [machine], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [machine]: digest } };
const roots: string[] = [];
beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(1200); });
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); } });
function fixture() { const root = mkdtempSync(join(tmpdir(), "fleet-status-")); roots.push(root); return root; }
function output() { const out: string[] = [], err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; }

it("reports interrupted installation twice without changing a read-only run", async () => {
  const root = fixture(); let state = await openRun(root, spec);
  for (const [i, step] of (["preflight", "stage", "pause", "stop", "install"] as const).entries()) {
    const effect = { target: machine, action: actionId(run,machine,step,state.specSha256,i), step };
    state = await transition(root, state.revision, { ...effect, kind: "intent" });
    if (step !== "install") state = await transition(root, state.revision, { ...effect, kind: "success", digest });
  }
  state = await transition(root,state.revision,{...state.targets[0].history.at(-1)!.intent,kind:"observe",reason:"missing-reply"});
  chmodSync(root, 0o500);
  const entries = readdirSync(root), bytes = readFileSync(join(root, "fleet.json"));
  const first = output(), second = output();
  expect(await fleetStatus(root, first.io)).toBe(3);
  expect(await fleetStatus(root, second.io)).toBe(3);
  expect(second.out).toEqual(first.out);
  expect(JSON.parse(first.out.join(""))).toMatchObject({ run, outcome: "active", reason: "unknown-effect", next: [{ target: machine, next: "observe" }] });
  expect(readdirSync(root)).toEqual(entries);
  expect(readFileSync(join(root, "fleet.json"))).toEqual(bytes);
});

it("refuses missing and corrupt records without creating or changing files", async () => {
  const root = fixture(), absent = output();
  expect(await fleetStatus(join(root, "missing"), absent.io)).toBe(1);
  expect(JSON.parse(absent.out.join(""))).toMatchObject({ outcome: "blocked", reason: "record-invalid" });
  expect(readdirSync(root)).toEqual([]);
  writeFileSync(join(root, "fleet.json"), "{broken", { mode: 0o600 }); chmodSync(root, 0o500);
  const corrupt = output(); expect(await fleetStatus(root, corrupt.io)).toBe(1);
  expect(JSON.parse(corrupt.out.join(""))).toMatchObject({ outcome: "blocked", reason: "record-invalid" });
  expect(readFileSync(join(root, "fleet.json"), "utf8")).toBe("{broken");
});

it("holds failed effects and permits a completed record", async () => {
  const root = fixture(); let state = await openRun(root, spec);
  const effect = { target: machine, action: actionId(run,machine,"preflight",state.specSha256,0), step: "preflight" } as const;
  state = await transition(root, state.revision, { ...effect, kind: "intent" });
  await transition(root, state.revision, { ...effect, kind: "failed", reason: "explicit-failure" });
  const held = output(); expect(await fleetStatus(root, held.io)).toBe(1);
  expect(JSON.parse(held.out.join(""))).toMatchObject({ outcome: "blocked", reason: "explicit-failure" });
  const completedRoot = fixture(); state = await openRun(completedRoot, spec);
  for (const [i, step] of (["preflight", "stage", "pause", "stop", "install", "verify", "resume", "health", "restart", "adoption", "finish"] as const).entries()) {
    const next = { target: machine, action: actionId(run,machine,step,state.specSha256,i), step };
    state = await transition(completedRoot, state.revision, { ...next, kind: "intent" });
    state = await transition(completedRoot, state.revision, { ...next, kind: "success", digest });
  }
  await closeRun(state,"completed");
  const complete = output(); expect(await fleetStatus(completedRoot, complete.io)).toBe(0);
  expect(JSON.parse(complete.out.join(""))).toMatchObject({ outcome: "completed" });
});

it("reports overtime but only blocks on clock rewind", async () => {
  const root = fixture(); await openRun(root, spec);
  vi.mocked(Date.now).mockReturnValue(601000);
  const expired = output(); expect(await fleetStatus(root, expired.io)).toBe(3);
  expect(JSON.parse(expired.out.join(""))).toMatchObject({ outcome: "active", deadline: 601000, overtime: true });
  vi.mocked(Date.now).mockReturnValue(999);
  const rewound = output(); expect(await fleetStatus(root, rewound.io)).toBe(1);
  expect(JSON.parse(rewound.out.join(""))).toMatchObject({ outcome: "blocked", reason: "clock-uncertain" });
});

it("bounds output while counting the whole real fleet", async () => {
  const root = fixture();
  const machines = Array.from({ length: 22 }, (_, i) => `dddddddd-dddd-4ddd-8ddd-${i.toString(16).padStart(12, "0")}`);
  await openRun(root, { ...spec, hub: machines[0], machines, ...workerPins(spec.run,Object.fromEntries(machines.map(m => [m,digest]))), settings: Object.fromEntries(machines.map(m => [m, digest])) });
  const result = output(); expect(await fleetStatus(root, result.io)).toBe(3);
  const text = result.out.join(""), parsed = JSON.parse(text);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  expect(parsed).toMatchObject({ outcome: "active", truncated: true, counts: { preflight: 22 } });
  expect(parsed.next).toHaveLength(20); expect(text).not.toContain(root);
});


it("reports overtime even while an outstanding effect still needs observation", async () => {
  const root = fixture(); let state = await openRun(root, spec);
  state = await transition(root, state.revision, { target: machine, action: actionId(run,machine,"preflight",state.specSha256,0), step: "preflight", kind: "intent" });
  vi.mocked(Date.now).mockReturnValue(601000);
  const result = output(); expect(await fleetStatus(root, result.io)).toBe(3);
  expect(JSON.parse(result.out.join(""))).toMatchObject({ outcome: "active", deadline: 601000, overtime: true, reason:"pending", unknownMs:200, counts:{pending:1,observe:0}, next: [{ target: machine, next: "pending" }] });
});

it("distinguishes corroborated sleep, clock adjustment and a different boot", async () => {
  const root = fixture(), file = join(root,"fleet.json");
  const state = await openRun(root,spec);
  vi.mocked(Date.now).mockReturnValue(401200);
  await transition(root,0,{kind:"intent",step:"preflight",target:machine,action:actionId(run,machine,"preflight",state.specSha256,0)});
  const stored = JSON.parse(readFileSync(file,"utf8"));
  const boot = stored.start.boot;
  Object.assign(stored.start,{mono:100,up:200});
  for (const [up,id,sleepMs,unknownMs] of [[400200,boot,399000,200],[1200,boot,0,399200],[400200,machine,0,400200]]) {
    Object.assign(stored.journal[0],{mono:1100,up,boot:id});
    writeFileSync(`${file}.new`,JSON.stringify(stored),{flag:"wx",mode:0o600});
    renameSync(`${file}.new`,file);
    const result = output();
    await fleetStatus(root,result.io);
    expect(JSON.parse(result.out.join(""))).toMatchObject({elapsedMs:400200,sleepMs,unknownMs,recovery:`spider roam deploy --resume ${run}`});
  }
});
