import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch, writePrivateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { scratchDbPath } from "@spider/db-core/testutil";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { Sha } from "@spider/db-core/roam/upgrade-contracts";
import { readBinding } from "@spider/db-core/roam/upgrade-state";
import { commitChange } from "@spider/ledger";
import { expect, it, onTestFinished, vi } from "vitest";
import { copyOpenTodos } from "../../../db-core/src/ledger-v15-upgrade";
import { installHome } from "./fixtures/ledger-upgrade";
import { add, fixture, machine, sessionId } from "./ledger-parent-fixture";

it.each([false, true])("mutates and refreshes under a roaming home (converted=%s)", async converted => {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  if (converted) {
    const uuid = "a".repeat(32);
    const fields = { instance: "f".repeat(64), id: 1, session: sessionId,
      uuid, seq: 1, text: "Converted work", created: 1, updated: null };
    const digest = createHash("sha256").update(canonicalScopedJson(fields)).digest("hex") as Sha;
    f.db.raw.transaction(() => copyOpenTodos(f.db, [{ kind: "native", project: home.key, root: sessionId,
      input: digest, rows: [{ ...fields, digest }] }]))();
  }
  home.release();
  f.gate.home = home.admission;
  await f.start();
  const initial = converted ? await f.execute({ action: "ledger", op: "list" }) : await f.execute(add, "add");
  expect(initial.isError, initial.content[0].text).not.toBe(true);
  const id = initial.details.rows[0].id;
  const update = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 1,
    reason: "Clarify", next: "Inspect" }, "update");
  expect(update.isError, update.content[0].text).not.toBe(true);
  const record = await f.execute({ action: "ledger", op: "record", id, expectedRevision: 2, checkpoint: "Checked" }, "record");
  expect(record.isError, record.content[0].text).not.toBe(true);
  const status = await f.execute({ action: "status", op: "refresh" }, "refresh");
  expect(status.isError, status.content[0].text).not.toBe(true);
  const abandon = await f.execute({ action: "ledger", op: "abandon", id, expectedRevision: 3, reason: "Finished elsewhere" }, "abandon");
  expect(abandon.isError, abandon.content[0].text).not.toBe(true);
});

it.each([false, true])("abandons full IDs at revision one under a roaming home (converted=%s)", async converted => {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  if (converted) {
    const fields = { instance: "f".repeat(64), id: 1, session: sessionId, uuid: "a".repeat(32),
      seq: 1, text: "Converted work", created: 1, updated: null };
    const digest = createHash("sha256").update(canonicalScopedJson(fields)).digest("hex") as Sha;
    f.db.raw.transaction(() => copyOpenTodos(f.db, [{ kind: "native", project: home.key,
      root: sessionId, input: digest, rows: [{ ...fields, digest }] }]))();
  }
  home.release();
  f.gate.home = home.admission;
  await f.start();
  const initial = converted ? await f.execute({ action: "ledger", op: "list" }) : await f.execute(add, "add");
  expect(initial.isError, initial.content[0].text).not.toBe(true);
  const result = await f.execute({ action: "ledger", op: "abandon", id: initial.details.rows[0].id,
    expectedRevision: 1, reason: "No longer needed" }, "abandon");
  expect(result.isError, result.content[0].text).not.toBe(true);
  expect(result.details.rows[0].info?.revision).toBe(2);
});

async function convertedHome(lengths: readonly number[]) {
  const f = fixture();
  const rows = lengths.map((length, index) => {
    const text = `Converted work ${index}: ${"check the fixture and its output; ".repeat(13)}`.slice(0, length);
    const fields = { instance: "f".repeat(64), id: index + 1, session: sessionId,
      uuid: (index + 1).toString(16).padStart(32, "0"), seq: index + 1,
      text, created: Date.UTC(2026, 11, 22, 15, 2, 10 + index), updated: null };
    return { ...fields, digest: createHash("sha256").update(canonicalScopedJson(fields)).digest("hex") as Sha };
  });
  const home = installHome(f.db, f.globalDb, f.ctx.cwd, false, rows);
  home.release();
  f.gate.home = home.admission;
  await f.start();
  return { f, home, work: rows.map(row => ({ text: row.text, id: `work:${JSON.stringify(["todo", sessionId, row.uuid])}` })) };
}

// Let a second connection win just before the transition takes its lock.
function beforeTransition(f: ReturnType<typeof fixture>, compete: () => void): void {
  const writer = f.opened[0];
  const transaction = writer.transaction;
  const hook = vi.spyOn(writer, "transaction").mockImplementation((...args) => {
    hook.mockRestore();
    compete();
    return transaction(...args);
  });
}

it.each([false, true])("writes converted work with long first actions (concurrent commit=%s)", async concurrent => {
  const { f, work } = await convertedHome([257, 231, 378, 418]);
  const reason = "Duplicate: another work item already covers the host check and its recovery paths. Keep progress and verification there.";
  const checkpoint = "Checked that the action runs against the migrated work item.";
  const read = f.db.prepare("SELECT goal, next, state, revision FROM ledger_work WHERE id=?");
  const events = f.db.prepare("SELECT phase FROM ledger_events WHERE work_id=? ORDER BY revision").pluck();
  for (const [index, { id, text }] of work.entries()) {
    expect(read.get(id)).toEqual({ goal: text, next: text, state: "next", revision: 1 });
    const op = index === 3 ? "record" : "abandon";
    const otherWrite = `Concurrent write ${index}`;
    if (concurrent && index !== 0) {
      beforeTransition(f, () => f.db.prepare("UPDATE sessions SET name=? WHERE id='sibling'").run(otherWrite));
    }
    const target = { action: "ledger", id: index === 1 ? "L2" : id, expectedRevision: 1, op };
    const args: Record<string, string | number> = op === "record" ? { ...target, checkpoint } : { ...target, reason };
    const callId = `transition-${index}`;
    const reply = await f.executePrepared(args, callId);
    expect(reply.isError, reply.content[0].text).not.toBe(true);
    expect(reply.details.rows[0]).toMatchObject({ id, info: { revision: 2 } });
    expect(read.get(id)).toEqual({ goal: text, next: index === 3 ? text : null,
      state: index === 3 ? "ongoing" : "abandoned", revision: 2 });
    if (concurrent && index !== 0) {
      expect(f.db.prepare("SELECT name FROM sessions WHERE id='sibling'").pluck().get()).toBe(otherWrite);
    }
    expect(await f.executePrepared(args, callId)).toEqual(reply);
    expect(events.all(id)).toEqual(["add", op]);
  }
});

it.each(["full", "short", "lookup", "status"])("serializes %s writes against a competing commit after every read", async kind => {
  const { f, work: [{ id }] } = await convertedHome([418]);
  const writer = f.opened[0];
  const prepare = writer.prepare;
  const touchSibling = f.db.prepare("UPDATE sessions SET name=? WHERE id='sibling'");
  // Both connections run on this thread. The competitor must yield immediately
  // if the writer already holds the lock, or it would block the writer too.
  f.db.pragma("busy_timeout = 0");
  const marker = kind === "status" ? "FROM ledger_publications" : "FROM ledger_steps WHERE work_id=";
  const attempts: string[] = [];
  let resolving = false;
  const hook = vi.spyOn(writer, "prepare").mockImplementation(sql => {
    // For lookup, compete on the first statement after the number SELECT.
    if (kind === "lookup" ? resolving : sql.includes(marker)) {
      try {
        touchSibling.run(`Concurrent write ${attempts.length}`);
        attempts.push("committed");
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
        attempts.push("blocked");
      }
    }
    resolving = sql.includes("FROM ledger_work WHERE project=? AND session_id=? AND display_number=?");
    return prepare(sql);
  });
  const request: Record<string, string | number> = kind === "status" ? { action: "status", op: "refresh" } : kind === "lookup"
    ? { action: "ledger", op: "abandon", id: "L1", expectedRevision: 1, reason: "No longer needed" }
    : { action: "ledger", op: "record", id: kind === "full" ? id : "L1", expectedRevision: 1, checkpoint: "Checked" };
  const reply = await f.executePrepared(request, "with-contention");
  hook.mockRestore();
  expect(reply.isError, `${reply.content[0].text} (${attempts.join(", ")})`).not.toBe(true);
  if (kind === "status") expect(attempts.slice(0, 2)).toEqual(["committed", "blocked"]);
  else expect(attempts[0]).toBe("blocked");
  expect(touchSibling.run("After commit").changes).toBe(1);
  if (kind === "status") {
    expect(reply.details).toMatchObject({ requested: true });
  } else {
    expect(reply.details.rows[0]).toMatchObject({ id, info: { revision: 2 } });
    expect(f.db.prepare("SELECT state, revision FROM ledger_work WHERE id=?").get(id))
      .toEqual({ state: kind === "lookup" ? "abandoned" : "ongoing", revision: 2 });
    expect(f.db.prepare("SELECT phase FROM ledger_events WHERE work_id=? ORDER BY revision").pluck().all(id))
      .toEqual(["add", request.op]);
  }
});

it.each(["revision changed", "authority lost"] as const)("refuses a converted write after a competing change: %s", async changed => {
  const { f, home, work: [{ id }] } = await convertedHome([418]);
  const winner = "Checkpoint from the other writer";
  beforeTransition(f, () => {
    if (changed === "revision changed") {
      commitChange(f.db, { project: home.key, sessionId },
        { op: "record", id, expectedRevision: 1, operationId: "winning-record", checkpoint: winner });
    } else {
      f.db.prepare("UPDATE sessions SET name=? WHERE id='sibling'").run("Concurrent write");
      f.gate.kind = "control-only";
    }
  });
  const reply = await f.executePrepared({ action: "ledger", op: "record", id, expectedRevision: 1,
    checkpoint: "Checkpoint from the stale writer" }, "stale-record");
  expect(reply.isError).toBe(true);
  const row = f.db.prepare("SELECT revision, checkpoint FROM ledger_work WHERE id=?").get(id);
  if (changed === "revision changed") {
    expect(reply.content[0].text).toMatch(/refresh at revision 2/i);
    expect(row).toEqual({ revision: 2, checkpoint: winner });
  } else {
    expect(reply.content[0].text).toMatch(/access unavailable/i);
    expect(row).toEqual({ revision: 1, checkpoint: null });
  }
});

it.each([
  { entity: "ledger_steps", wins: true, remove: false }, { entity: "ledger_steps", wins: false, remove: false },
  { entity: "ledger_references", wins: true, remove: false }, { entity: "ledger_references", wins: false, remove: false },
  { entity: "ledger_references", wins: true, remove: true },
] as const)("handles replicated $entity changes without an owner revision (wins=$wins, delete=$remove)", async ({ entity, wins, remove }) => {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  home.release();
  f.gate.home = home.admission;
  await f.start();
  const result = await f.execute({ ...add, steps: ["Verify one", "Verify two"], references: [
    { kind: "check", destination: "check:one", label: "First" },
    { kind: "check", destination: "check:two", label: "Second" },
  ] }, "add");
  expect(result.isError, result.content[0].text).not.toBe(true);
  const id = result.details.rows[0].id;
  const op = entity === "ledger_steps" ? "steps" : "evidence";
  const first = await f.executePrepared({ action: "ledger", op, id, limit: 1 }, "first");
  expect(first.details.cursor).toBeTruthy();
  const row = f.db.prepare(`SELECT * FROM ${entity} WHERE work_id=? ORDER BY id DESC LIMIT 1`).get(id) as Record<string, unknown>;
  const body = entity === "ledger_steps" ? { ...row, disposition: "completed", result: "Replicated result" }
    : { ...row, label: "Replicated label" };
  const prior = f.db.prepare("SELECT hlc_ms FROM roam_versions WHERE entity=? AND row_key=?").get(entity, row.id) as { hlc_ms: number };
  const now = Math.max(Date.now(), prior.hlc_ms) + 1;
  const clock = wins ? now : Math.max(0, prior.hlc_ms - 1);
  const stream = randomUUID();
  const record = { seq: 1, changeId: randomUUID(), entity, rowKey: row.id, op: remove ? "delete" : "put", writerSession: sessionId,
    writerEpoch: home.admission.epoch, schema: 15, body: remove ? null : body, clock: { ms: clock, count: 0, machine, stream } };
  const header = { protocol: 1, schema: 15, batchId: `cursor-${randomUUID()}`, senderMachine: machine,
    senderStream: stream, storeKey: home.key, after: 0, through: 1, count: 1 } as const;
  const bytes = Buffer.from([header, record].map(value => JSON.stringify(value)).join("\n") + "\n");
  const root = mkdtempSync(join(dirname(scratchDbPath("cursor-import")), "cursor-import-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const batch = await validateBatch({ file: writePrivateBatch(root, bytes), byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), header }, { ...header, now });
  const before = f.db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?").pluck().get(home.key, sessionId);
  applyBatch(f.db, batch, { hubMachine: machine, now, sessionHome: () => home.admission, effects: createReplicaEffects(() => {}) });
  expect(f.db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?").pluck().get(home.key, sessionId)).toBe(before);
  const changed = f.db.prepare(`SELECT * FROM ${entity} WHERE id=?`).get(row.id) as Record<string, unknown> | undefined;
  const field = entity === "ledger_steps" ? "result" : "label";
  const expected = entity === "ledger_steps" ? "Replicated result" : "Replicated label";
  if (remove) expect(changed).toBeUndefined();
  else expect(changed?.[field]).toBe(wins ? expected : row[field]);
  const next = await f.executePrepared({ action: "ledger", op, id, limit: 1, cursor: first.details.cursor! }, "next");
  if (wins) {
    expect(next.isError).toBe(true);
    expect(next.content[0].text).toMatch(/refresh/i);
  } else {
    expect(next.isError, next.content[0].text).not.toBe(true);
  }
});

it("invalidates a history cursor when a replicated event arrives after its owner revision", async () => {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  home.release();
  f.gate.home = home.admission;
  await f.start();
  const created = await f.execute({ ...add, goal: "History owner" }, "history-add");
  const id = created.details.rows[0].id;
  const recorded = await f.execute({ action: "ledger", op: "record", id, expectedRevision: 1, checkpoint: "First checkpoint" }, "history-record");
  expect(recorded.isError, recorded.content[0].text).not.toBe(true);
  const first = await f.executePrepared({ action: "ledger", op: "history", id, limit: 1 }, "history");
  expect(first.details.cursor).toBeTruthy();
  const ownerRevision = f.db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?").pluck().get(home.key, sessionId);
  const old = f.db.prepare("SELECT * FROM ledger_events WHERE work_id=? ORDER BY rowid DESC LIMIT 1").get(id) as Record<string, unknown>;
  const eventId = randomUUID();
  const operationId = `replicated-${eventId}`;
  const change = JSON.parse(String(old.change_json));
  change.command.operationId = operationId;
  const body = { ...old, id: eventId, source_event_id: `parent:${operationId}`, decision: "Replicated checkpoint",
    change_json: JSON.stringify(change) };
  const meta = f.db.prepare("SELECT hlc_ms FROM roam_meta WHERE id=1").get() as { hlc_ms: number };
  const now = Math.max(Date.now(), meta.hlc_ms) + 1;
  const stream = randomUUID();
  const record = { seq: 1, changeId: randomUUID(), entity: "ledger_events", rowKey: eventId, op: "put", writerSession: sessionId,
    writerEpoch: home.admission.epoch, schema: 15, body, clock: { ms: now, count: 0, machine, stream } };
  const header = { protocol: 1, schema: 15, batchId: `cursor-${randomUUID()}`, senderMachine: machine,
    senderStream: stream, storeKey: home.key, after: 0, through: 1, count: 1 } as const;
  const bytes = Buffer.from([header, record].map(value => JSON.stringify(value)).join("\n") + "\n");
  const root = mkdtempSync(join(dirname(scratchDbPath("cursor-event")), "cursor-event-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const batch = await validateBatch({ file: writePrivateBatch(root, bytes), byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), header }, { ...header, now });
  applyBatch(f.db, batch, { hubMachine: machine, now, sessionHome: () => home.admission, effects: createReplicaEffects(() => {}) });
  expect(f.db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?").pluck().get(home.key, sessionId)).toBe(ownerRevision);
  expect(f.db.prepare("SELECT decision FROM ledger_events WHERE id=?").pluck().get(eventId)).toBe("Replicated checkpoint");
  const next = await f.executePrepared({ action: "ledger", op: "history", id, limit: 1, cursor: first.details.cursor! }, "history-next");
  expect(next.isError).toBe(true);
  expect(next.content[0].text).toMatch(/refresh/i);
});

it("keeps cursors across proof changes but rejects them after activation replacement", async () => {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  home.release();
  f.gate.home = home.admission;
  await f.start();
  for (let i = 0; i < 2; i++) {
    const result = await f.execute({ ...add, goal: `Generation work ${i}` }, `add-${i}`);
    expect(result.isError, result.content[0].text).not.toBe(true);
  }
  const first = await f.executePrepared({ action: "ledger", op: "list", limit: 1 }, "first");
  expect(first.details.cursor).toBeTruthy();
  const old = readBinding(f.db)!.generation;
  for (const store of [f.db, f.globalDb]) {
    store.prepare("UPDATE roam_ledger_upgrade SET proof=replace(proof,?,?)").run(old, "c".repeat(64));
  }
  const continued = await f.executePrepared({ action: "ledger", op: "list", limit: 1, cursor: first.details.cursor! }, "continued");
  expect(continued.isError, continued.content[0].text).not.toBe(true);
  await f.start();
  const next = await f.executePrepared({ action: "ledger", op: "list", limit: 1, cursor: first.details.cursor! }, "next");
  expect(next.isError).toBe(true);
  expect(next.content[0].text).toMatch(/refresh/i);
});

it("pages through converted work under a roaming home", async () => {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  const rows = Array.from({ length: 22 }, (_, index) => {
    const fields = { instance: "f".repeat(64), id: index + 1, session: sessionId,
      uuid: (index + 1).toString(16).padStart(32, "0"), seq: index + 1,
      text: `Converted work ${index}`, created: index + 1, updated: null };
    return { ...fields, digest: createHash("sha256").update(canonicalScopedJson(fields)).digest("hex") as Sha };
  });
  f.db.raw.transaction(() => copyOpenTodos(f.db, [{ kind: "native", project: home.key,
    root: sessionId, input: rows[0].digest, rows }]))();
  home.release();
  f.gate.home = home.admission;
  await f.start();
  let page = await f.executePrepared({ action: "ledger", op: "list", state: "active", limit: 20 }, "first");
  const found: string[] = [];
  for (let i = 0; i < 10; i++) {
    expect(page.isError, page.content[0].text).not.toBe(true);
    found.push(...page.details.rows.map(row => row.id));
    if (!page.details.cursor) break;
    page = await f.executePrepared({ action: "ledger", op: "list", state: "active", limit: 20,
      cursor: page.details.cursor }, `page-${i}`);
  }
  expect(new Set(found).size).toBe(22);
  expect(page.details.cursor).toBeUndefined();
});
