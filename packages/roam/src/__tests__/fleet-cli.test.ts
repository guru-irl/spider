import { afterEach, expect, it } from "vitest";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFleetWith } from "../fleet-cli";

const target = "a1111111-1111-4111-8111-111111111111";
const controller = "b2222222-2222-4222-8222-222222222222";
const action = "c3333333-3333-4333-8333-333333333333";
const runId = "d4444444-4444-4444-8444-444444444444";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "fleet-cli-")); roots.push(root);
  const inbox = join(root, "inbox"); mkdirSync(inbox, { mode: 0o700 });
  const spec = join(root, "spec.json");
  writeFileSync(spec, JSON.stringify({ version: 1, run: runId, machines: [target, controller] }), { mode: 0o600 });
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  const selected: unknown[] = [], preconditions: unknown[] = [];
  let opened = 0, advanced = 0, statuses = 0;
  let next = ["observe", "preflight"];
  let fail: string | null = null;
  const state = () => ({ directory: root, spec: { run: runId }, next });
  const ports = {
    openRun: async (_dir: string, _spec?: unknown) => { opened++; return state(); },
    advance: async (run: unknown, selection?: unknown, deps?: { preconditions: (run: unknown, now: number) => Promise<unknown> }) => {
      advanced++; selected.push(selection); if (fail) throw new Error(fail);
      preconditions.push(deps ? await deps.preconditions(run, 1000000) : null); return state();
    },
    fleetStatus: async (_dir: string, output: typeof io) => { statuses++; output.out("status\n"); return 3; },
  } as unknown as Parameters<typeof runFleetWith>[2];
  return { root, inbox, spec, io, ports, selected, preconditions, output: () => ({ out, err }),
    counts: () => ({ opened, advanced, statuses }), setNext: (v: string[]) => { next = v; },
    setFail: (v: string) => { fail = v; } };
}

it("rejects malformed or inapplicable options without opening a run", async () => {
  const f = fixture();
  for (const args of [[], ["start", "--run-dir", f.root], ["status", "--run-dir", f.root, "--spec", f.spec],
    ["resume", "--run-dir", f.root, "--run-dir", f.root], ["start", "--run-dir", f.root, "--spec", f.spec, "--receipt", "x"],
    ["resume", "--run-dir", "--receipt", "x"], ["status", "--run-dir", f.root, "extra"]]) {
    expect(await runFleetWith(args, f.io, f.ports)).toBe(2);
  }
  expect(f.counts()).toEqual({ opened: 0, advanced: 0, statuses: 0 });
});

it("uses status read-only and reopens for separate start and resume invocations", async () => {
  const f = fixture();
  expect(await runFleetWith(["start", "--run-dir", f.root, "--spec", f.spec], f.io, f.ports)).toBe(3);
  expect(await runFleetWith(["status", "--run-dir", f.root], f.io, f.ports)).toBe(3);
  expect(await runFleetWith(["resume", "--run-dir", f.root], f.io, f.ports)).toBe(3);
  expect(f.counts()).toEqual({ opened: 2, advanced: 2, statuses: 1 });
  expect(f.selected).toEqual([undefined, undefined]);
  expect(f.output().out).not.toContain(f.root);
});

it("supplies fail-closed preconditions before scheduling", async () => {
  const f = fixture();
  expect(await runFleetWith(["resume", "--run-dir", f.root], f.io, f.ports)).toBe(3);
  const missing = { ok: false, reason: "observation-missing" };
  expect(f.preconditions).toEqual([{ census: { at: 0, homes: [] }, reservation: missing, authority: missing,
    inhibition: missing, reloadDrain: missing, compatibility: missing, routerHandoff: missing }]);
});

it("passes only a pinned receipt name and its two UUIDs to the evidence layer", async () => {
  const f = fixture(); const reference = `${target}.${action}.json`, file = join(f.inbox, reference);
  writeFileSync(file, '{"message":"success"}', { mode: 0o600 });
  expect(await runFleetWith(["resume", "--run-dir", f.root, "--receipt", file], f.io, f.ports)).toBe(3);
  expect(f.selected).toEqual([{ target, action, reference }]);
  expect(f.output().out).not.toContain("success");
});

it("rejects foreign, malformed, symlinked, hardlinked and non-private receipts", async () => {
  const f = fixture(); const name = `${target}.${action}.json`, good = join(f.inbox, name);
  const other = join(f.root, name); writeFileSync(other, "{}", { mode: 0o600 });
  const check = (file: string) => runFleetWith(["resume", "--run-dir", f.root, "--receipt", file], f.io, f.ports);
  expect(await check(other)).toBe(1);
  symlinkSync(other, good); expect(await check(good)).toBe(1); rmSync(good);
  linkSync(other, good); expect(await check(good)).toBe(1); rmSync(good); rmSync(other);
  writeFileSync(good, "{}", { mode: 0o644 }); chmodSync(good, 0o644); expect(await check(good)).toBe(1);
  const bad = join(f.inbox, `${target.toUpperCase()}.${action}.json`); writeFileSync(bad, "{}", { mode: 0o600 });
  expect(await check(bad)).toBe(1);
  expect(f.counts().advanced).toBe(0);
  expect(f.output().err).toContain("receipt-invalid");
});

it("reports pending and held states and never leaks unexpected exceptions", async () => {
  const f = fixture(); const args = ["resume", "--run-dir", f.root];
  f.setNext(["hold", "done"]); expect(await runFleetWith(args, f.io, f.ports)).toBe(1);
  f.setNext(["done", "done"]); expect(await runFleetWith(args, f.io, f.ports)).toBe(0);
  f.setFail("unavailable /private/path\nfalse success"); expect(await runFleetWith(args, f.io, f.ports)).toBe(1);
  expect(f.output().err).not.toContain("/private/");
  expect(f.output().err).not.toContain("false success");
});
