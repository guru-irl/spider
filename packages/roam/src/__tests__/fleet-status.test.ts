import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetStatus } from "../fleet-status";

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const machine = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const action = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const digest = "a".repeat(64);
const roots: string[] = [];
beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(1200); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "fleet-status-"));
  roots.push(root);
  return root;
}
function snapshot(directory: string) {
  return {
    directory,
    spec: { version: 1, run, readyAt: 1000, releaseSha256: digest, schema: 1, runtime: "node", build: "v1",
      machines: [machine], homes: [], scopeSha256: digest, authoritySha256: digest, settings: { [machine]: digest } },
    specSha256: digest, revision: 1, deadline: 601000, lastAt: 1100,
    targets: [{ target: machine, history: [{ intent: { target: machine, action, step: "install", session: "private-reference" },
      intentAt: 1100, revision: 1, result: null }], next: "observe" }], next: ["observe"],
  };
}
// Stand-in for the not-yet-merged fleet-record provider. The join must repeat
// the read-only test with its real openRun and record format.
async function openFixture(directory: string) {
  try {
    const value = JSON.parse(readFileSync(join(directory, "record.json"), "utf8"));
    if (!value.spec || !Array.isArray(value.targets) || typeof value.deadline !== "number") throw new Error();
    return value;
  } catch { throw new Error("record-invalid"); }
}
function output() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

it("reports interrupted installation as pending without changing the read-only run", async () => {
  const root = fixture();
  writeFileSync(join(root, "record.json"), JSON.stringify(snapshot(root)), { mode: 0o400 });
  chmodSync(root, 0o500);
  const entries = readdirSync(root), bytes = readFileSync(join(root, "record.json"));
  const first = output(), second = output();
  expect(await fleetStatus(root, first.io, openFixture)).toBe(3);
  expect(await fleetStatus(root, second.io, openFixture)).toBe(3);
  expect(first.err).toEqual([]);
  expect(second.out).toEqual(first.out);
  expect(JSON.parse(first.out.join(""))).toMatchObject({ version: 1, run, phase: "status", outcome: "pending", deadline: 601000,
    next: [{ target: machine, next: "observe" }] });
  expect(first.out.join("")).not.toContain("private-reference");
  expect(readdirSync(root)).toEqual(entries);
  expect(readFileSync(join(root, "record.json"))).toEqual(bytes);
});

it("refuses missing and corrupt records without creating or changing files", async () => {
  const root = fixture(), missing = join(root, "missing");
  const absent = output();
  expect(await fleetStatus(missing, absent.io, openFixture)).toBe(1);
  expect(JSON.parse(absent.out.join(""))).toMatchObject({ outcome: "hold", reason: "record-invalid" });
  expect(readdirSync(root)).toEqual([]);
  writeFileSync(join(root, "record.json"), "{broken", { mode: 0o400 });
  chmodSync(root, 0o500);
  const corrupt = output();
  expect(await fleetStatus(root, corrupt.io, openFixture)).toBe(1);
  expect(JSON.parse(corrupt.out.join(""))).toMatchObject({ outcome: "hold", reason: "record-invalid" });
  expect(readdirSync(root)).toEqual(["record.json"]);
  expect(readFileSync(join(root, "record.json"), "utf8")).toBe("{broken");
});

it("sanitizes an unexpected provider error", async () => {
  const root = fixture(), result = output();
  expect(await fleetStatus(root, result.io, async () => { throw new Error("/secret/raw error"); })).toBe(1);
  expect(JSON.parse(result.out.join(""))).toMatchObject({ outcome: "hold", reason: "unavailable" });
  expect(result.out.join("") + result.err.join("")).not.toContain("/secret/");
});

it("shows pending safe steps but never retries an unresolved or failed effect", async () => {
  const root = fixture(), record = snapshot(root);
  record.targets[0].next = "install";
  writeFileSync(join(root, "record.json"), JSON.stringify(record));
  const unknown = output();
  expect(await fleetStatus(root, unknown.io, openFixture)).toBe(3);
  expect(JSON.parse(unknown.out.join(""))).toMatchObject({ outcome: "pending", reason: "unknown-effect", next: [{ target: machine, next: "observe" }] });
  const failed = { ...record, targets: [{ ...record.targets[0], history: [{ ...record.targets[0].history[0],
    result: { target: machine, action, step: "install", kind: "failed", reason: "explicit-failure" } }] }] };
  const failedRoot = fixture();
  writeFileSync(join(failedRoot, "record.json"), JSON.stringify(failed));
  const held = output();
  expect(await fleetStatus(failedRoot, held.io, openFixture)).toBe(1);
  expect(JSON.parse(held.out.join(""))).toMatchObject({ outcome: "hold", reason: "explicit-failure", next: [{ target: machine, next: "hold" }] });
  const ready = { ...record, targets: [{ ...record.targets[0], history: [], next: "backup" }] };
  const readyRoot = fixture();
  writeFileSync(join(readyRoot, "record.json"), JSON.stringify(ready));
  const pending = output();
  expect(await fleetStatus(readyRoot, pending.io, openFixture)).toBe(3);
  expect(JSON.parse(pending.out.join(""))).toMatchObject({ outcome: "pending", advisory: true, next: [{ target: machine, next: "backup" }] });
  const doneRoot = fixture();
  writeFileSync(join(doneRoot, "record.json"), JSON.stringify({ ...ready, targets: [{ ...ready.targets[0], next: "done" }] }));
  const done = output();
  expect(await fleetStatus(doneRoot, done.io, openFixture)).toBe(0);
  expect(JSON.parse(done.out.join(""))).toMatchObject({ outcome: "complete" });
});

it("holds new effects when the original deadline has elapsed or the clock rewinds", async () => {
  const root = fixture(), record = snapshot(root);
  writeFileSync(join(root, "record.json"), JSON.stringify({ ...record, targets: [{ ...record.targets[0], history: [], next: "install" }] }));
  vi.mocked(Date.now).mockReturnValue(601000);
  const expired = output();
  expect(await fleetStatus(root, expired.io, openFixture)).toBe(1);
  expect(JSON.parse(expired.out.join(""))).toMatchObject({ outcome: "hold", reason: "deadline", deadline: 601000, next: [{ target: machine, next: "hold" }] });
  vi.mocked(Date.now).mockReturnValue(1099);
  const rewound = output();
  expect(await fleetStatus(root, rewound.io, openFixture)).toBe(1);
  expect(JSON.parse(rewound.out.join(""))).toMatchObject({ outcome: "hold", reason: "clock-uncertain", next: [{ target: machine, next: "hold" }] });
});

it("bounds public output while counting the whole fleet", async () => {
  const root = fixture(), record = snapshot(root);
  const targets = Array.from({ length: 256 }, (_, i) => ({ target: `dddddddd-dddd-4ddd-8ddd-${i.toString(16).padStart(12, "0")}`, history: [], next: "backup" }));
  writeFileSync(join(root, "record.json"), JSON.stringify({ ...record, targets }));
  const result = output();
  expect(await fleetStatus(root, result.io, openFixture)).toBe(3);
  const text = result.out.join(""), parsed = JSON.parse(text);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  expect(parsed).toMatchObject({ outcome: "pending", advisory: true, truncated: true, counts: { backup: 256 } });
  expect(parsed.next).toHaveLength(20);
  expect(text).not.toContain(root);
});
