import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { runLocalDoctor, runLocalStatus } from "../local-diagnostics";
import { openJournal } from "../journal";
import { decodeStopObservation } from "../relocate/remote";
import type { SessionId, StoppedHome } from "../relocate/types";

const machineId = "00000000-0000-4000-8000-000000000002";
const hubMachineId = "00000000-0000-4000-8000-000000000001";
const id = "session-a" as SessionId;
const home: StoppedHome = { sessionId: id, machineId, epoch: 8, updatedAt: 8, state: "stopped", destination: null, moveId: null };
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function box() {
  const f = createReplica("global", machineId);
  cleanup.push(f.close);
  const db = openDb(join(f.root, "spider.db"));
  cleanup.push(() => db.close());
  migrate(db, "global", { machineId, globalRoot: f.root });
  mkdirSync(join(f.root, "roam"), { recursive: true, mode: 0o700 });
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "box", machineId,
    hubMachineId, coreUnit: "fixture.service" }), { mode: 0o600 });
  return { root: f.root, db };
}

it("decodes a typed Stop record blocker with a different attributable session", () => {
  const input = { sessionId: id, machineId, home, observedAt: 100, bootId: "boot",
    evidence: { kind: "pending", reason: "Local records are unreadable.",
      blockers: [{ kind: "record", record: "relocate-stop-proof", sessionId: "different-session" }] } };
  expect(decodeStopObservation(input, machineId, home)).toEqual(input);
});

it.each([
  { record: "unknown-record", sessionId: null },
  { record: "relocate-stop-mode", sessionId: "" },
  { record: "relocate-stop-proof" },
  { record: "relocate-managed", sessionId: null, extra: true },
])("rejects malformed record blocker %j", blocker => {
  expect(() => decodeStopObservation({ sessionId: id, machineId, home, observedAt: 100, bootId: "boot",
    evidence: { kind: "pending", reason: "Unreadable record.", blockers: [{ kind: "record", ...blocker }] },
  }, machineId, home)).toThrow(/Invalid v0 Stop blocker/);
});

it("doctor lists each invalid Stop row and its hash without changing the store", async () => {
  const f = box();
  const proof = { home, bootId: "boot", observedAt: 100, evidence: { kind: "checking" }, capture: null };
  const placement = { sessionId: id, machineId, repoKey: "repo", workspaceId: "workspace", repository: f.root,
    cwd: f.root, file: join(f.root, "session.jsonl"), stores: ["global"], historyMachine: machineId };
  const rows = [
    ["relocate-stop-mode", `[${JSON.stringify(id)},`, `session "${id}"`],
    ["relocate-stop-mode", JSON.stringify(["mode-without-home", { mode: "hard" }]), 'session "mode-without-home"'],
    ["relocate-managed", JSON.stringify([id, { ...placement, machineId: hubMachineId }]), `session "${id}"`],
    ["relocate-stop-proof", "invalid-private-text", "unattributable"],
    ["relocate-stop-proof", JSON.stringify([id, { ...proof, capture: { broken: true } }]), `session "${id}"`],
    ["relocate-stop-mode", JSON.stringify(["duplicate", { home: { ...home, sessionId: "duplicate" }, mode: "hard" }]), 'session "duplicate"'],
    ["relocate-stop-mode", JSON.stringify(["duplicate", { home: { ...home, sessionId: "duplicate" }, mode: "graceful" }]), 'session "duplicate"'],
  ];
  const insert = f.db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES ('',?,0)");
  const expected = rows.map(([record, suffix, who]) => {
    const stream = `spider-local:${record}:${suffix}`;
    insert.run(stream);
    const sha = createHash("sha256").update(stream).digest("hex");
    return `store-stop-record-unreadable: ${record}, ${who}, stream SHA-256 ${sha}.`;
  });
  insert.run(`spider-local:relocate-stop-proof:${JSON.stringify(["valid", { ...proof, home: { ...home, sessionId: "valid" } }])}`);
  const bytes = () => [f.db.raw.name, `${f.db.raw.name}-wal`].map(file => existsSync(file) ? readFileSync(file) : null);
  const before = bytes();
  const report = await runLocalDoctor({ root: f.root });
  const reasons = report.diagnostics.map(row => row.reason).filter(reason => reason.startsWith("store-stop-record-unreadable:"));
  expect(reasons.sort()).toEqual(expected.sort());
  expect(reasons.join("\n")).not.toContain("invalid-private-text");
  expect(bytes()).toEqual(before);
});

it("local status shows a box's Stop diagnostic without presenting it as an operation", () => {
  const f = box();
  const journal = openJournal(join(f.root, "roam", "journal.db"));
  const moveId = "v0-00000000-0000-4000-8000-000000000123";
  journal.record(moveId, "relocate-stop-check-failed", { substep: "read-tree", code: "EACCES", pid: 42 });
  const status = runLocalStatus({ root: f.root });
  expect(status.incompleteOperations).toEqual([]);
  expect(status.diagnostics).toContainEqual({ severity: "warning", repairCommand: null,
    reason: `relocate-stop-check-failed: Move ${moveId}, read-tree (EACCES), PID 42.` });
});
