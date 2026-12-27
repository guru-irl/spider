import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@spider/db-core";
import { expect, it, vi } from "vitest";
import { logLedgerError } from "../ledger/error-log";
import { makeStatusAction } from "../ledger/status-action";
import { convertNative } from "./fixtures/ledger-upgrade";
import { add, fixture, machine, sessionId } from "./ledger-parent-fixture";
import { executeLedger } from "../ledger/action";
import { renderLedgerResult } from "../ledger/render";

async function setup(converted: boolean) {
  const f = converted ? fixture(14, false, false, true) : fixture();
  if (converted) {
    f.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,?,1,'Converted work',1)")
      .run("a".repeat(32), sessionId);
    f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
    convertNative(f.db, f.owner.project, sessionId, machine);
  }
  await f.start();
  const result = converted ? await f.execute({ action: "ledger", op: "list" }) : await f.execute(add, "add");
  expect(result.isError, result.content[0].text).not.toBe(true);
  // The initial add can launch a failed report; these tests inspect later diagnostics.
  rmSync(join(paths.globalRoot, "logs", "ledger"), { recursive: true, force: true });
  return { f, id: result.details.rows[0].id };
}

it.each([false, true])("abandons work from its full ID (converted=%s)", async converted => {
  const { f, id } = await setup(converted);
  const result = await f.execute({ action: "ledger", op: "abandon", id, expectedRevision: 1, reason: "No longer needed" }, "abandon");
  expect(result.isError, result.content[0].text).not.toBe(true);
  expect(result.details.rows[0].info?.revision).toBe(2);
});

it.each([false, true])("records a checkpoint after an update (converted=%s)", async converted => {
  const { f, id } = await setup(converted);
  const edit = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 1, reason: "Clarify", next: "Inspect" }, "edit");
  expect(edit.isError, edit.content[0].text).not.toBe(true);
  const result = await f.execute({ action: "ledger", op: "record", id, expectedRevision: 2, checkpoint: "Inspected" }, "record");
  expect(result.isError, result.content[0].text).not.toBe(true);
  expect(result.details.rows[0].info?.revision).toBe(3);
});

it("guides a converted Next item through checkpoint and verified delivery", async () => {
  const { f, id } = await setup(true);
  expect(id).toBe(`work:["todo","${sessionId}","${"a".repeat(32)}"]`);
  const view = () => f.executePrepared({ action: "ledger", op: "view", id });
  const initial = await view();
  expect(initial.details.rows[0].info).toMatchObject({ state: "next", revision: 1 });
  const verification = { kind: "check", destination: "check:verified", label: "Verified outcome" };
  const direct = await f.executePrepared({ action: "ledger", op: "deliver", id, expectedRevision: 1,
    outcome: "Already completed", verification }, "direct-deliver");
  expect(direct.isError).toBe(true);
  expect.soft(direct.content[0].text).toMatch(/record.*checkpoint/i);
  expect.soft(direct.content[0].text).toMatch(/new revision/i);
  expect.soft(direct.content[0].text).toMatch(/verification.*kind.*destination.*label/i);
  const missingOutcome = await f.executePrepared({ action: "ledger", op: "deliver", id, expectedRevision: 1,
    verification }, "missing-outcome");
  expect.soft(missingOutcome.content[0].text).toMatch(/verification.*kind.*destination.*label/i);
  expect.soft(missingOutcome.content[0].text).toMatch(/record.*checkpoint.*new revision/i);
  const resume = await f.executePrepared({ action: "ledger", op: "resume", id, expectedRevision: 1,
    reason: "Finished elsewhere" }, "resume-missing-next");
  expect(resume.isError).toBe(true);
  expect.soft(resume.content[0].text).toMatch(/resume.*reason.*next/i);
  expect.soft(resume.content[0].text).toMatch(/record.*checkpoint/i);
  expect.soft(resume.content[0].text).toMatch(/new revision/i);
  expect.soft(resume.content[0].text.split("\n")[0]).toBe("Ledger resume needs next.");
  const resumeNext = await f.executePrepared({ action: "ledger", op: "resume", id, expectedRevision: 1,
    reason: "Finished elsewhere", next: "Verify" }, "resume-next");
  expect(resumeNext.isError).toBe(true);
  expect.soft(resumeNext.content[0].text).toMatch(/record.*checkpoint/i);
  expect.soft(resumeNext.content[0].text).toMatch(/new revision/i);
  expect.soft(resumeNext.content[0].text).toMatch(/resume.*reason.*next/i);
  const missing = await f.executePrepared({ action: "ledger", op: "deliver", id, expectedRevision: 1,
    outcome: "Already completed" }, "missing-verification");
  expect(missing.isError).toBe(true);
  expect.soft(missing.content[0].text).toMatch(/verification.*kind.*destination.*label/i);
  expect.soft(missing.content[0].text).toMatch(/record.*checkpoint/i);
  expect.soft(missing.content[0].text).toMatch(/new revision/i);
  expect.soft(missing.content[0].text.split("\n")[0]).toBe("Ledger deliver needs verification.");
  const card = (expanded: boolean) => renderLedgerResult(missing, "deliver", true, expanded,
    { fg: (_token, text) => text })!.render(160).join("\n");
  expect.soft(card(false)).toContain("Ledger deliver needs verification.");
  expect.soft(card(false)).not.toContain("Delivery requires");
  expect.soft(card(true)).toContain("Delivery requires verification with kind, destination and label.");
  const invalid = await f.execute({ action: "ledger", op: "deliver", id, expectedRevision: 1,
    outcome: "Already completed", verification: { kind: "check", label: "Verified" } } as never, "invalid-verification");
  expect(invalid.isError).toBe(true);
  expect.soft(invalid.content[0].text).toMatch(/verification.*kind.*destination.*label/i);
  expect.soft(invalid.content[0].text).toMatch(/record.*checkpoint.*new revision/i);
  expect((await view()).details.rows[0].info).toMatchObject({ state: "next", revision: 1 });
  const progress = await f.executePrepared({ action: "ledger", op: "record", id, expectedRevision: 1,
    checkpoint: "Work completed elsewhere; verifying the outcome" }, "record-completion");
  expect(progress.isError, progress.content[0].text).not.toBe(true);
  expect(progress.details.rows[0].info?.revision).toBe(2);
  expect((await view()).details.rows[0].info).toMatchObject({ state: "ongoing", revision: 2 });
  const noEvidence = await f.executePrepared({ action: "ledger", op: "deliver", id, expectedRevision: 2,
    outcome: "Outcome verified" }, "ongoing-without-verification");
  expect(noEvidence.isError).toBe(true);
  expect(noEvidence.content[0].text).toMatch(/verification.*kind.*destination.*label/i);
  expect((await view()).details.rows[0].info).toMatchObject({ state: "ongoing", revision: 2 });
  const delivered = await f.executePrepared({ action: "ledger", op: "deliver", id, expectedRevision: 2,
    outcome: "Outcome verified", verification }, "verified-delivery");
  expect(delivered.isError, delivered.content[0].text).not.toBe(true);
  expect(delivered.details.rows[0].info?.revision).toBe(3);
  expect((await view()).details.rows[0].info).toMatchObject({ state: "delivered", revision: 3 });
  const evidence = await f.executePrepared({ action: "ledger", op: "evidence", id });
  expect(JSON.stringify(evidence.details.rows)).toContain("check:verified");
});

it("directs blocked and paused work to resume before delivery", async () => {
  const { f, id } = await setup(false);
  await f.executePrepared({ action: "ledger", op: "record", id, expectedRevision: 1, checkpoint: "Started" }, "start");
  const blocked = await f.executePrepared({ action: "ledger", op: "block", id, expectedRevision: 2,
    reason: "Waiting", waitingFor: "Approval", next: "Check approval" }, "block");
  expect(blocked.isError, blocked.content[0].text).not.toBe(true);
  const verification = { kind: "check", destination: "check:verified", label: "Verified outcome" };
  const checkRefusal = async (revision: number) => {
    const reply = await f.executePrepared({ action: "ledger", op: "deliver", id, expectedRevision: revision,
      outcome: "Outcome verified", verification }, `delivery-${revision}`);
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/resume.*reason.*next/i);
    expect(reply.content[0].text).toMatch(/new revision/i);
    expect(reply.content[0].text).toMatch(/verification.*kind.*destination.*label/i);
  };
  await checkRefusal(3);
  const resumed = await f.executePrepared({ action: "ledger", op: "resume", id, expectedRevision: 3,
    reason: "Approval received", next: "Check" }, "resume");
  expect(resumed.isError, resumed.content[0].text).not.toBe(true);
  const paused = await f.executePrepared({ action: "ledger", op: "pause", id, expectedRevision: 4,
    reason: "Deferred", resumeWhen: "Capacity returns" }, "pause");
  expect(paused.isError, paused.content[0].text).not.toBe(true);
  await checkRefusal(5);
  const view = await f.executePrepared({ action: "ledger", op: "view", id });
  expect(view.details.rows[0].info).toMatchObject({ state: "paused", revision: 5 });
});

it.each([false, true])("directs checkpoint updates to record without changing work (converted=%s)", async converted => {
  const { f, id } = await setup(converted);
  const result = await f.executePrepared({ action: "ledger", op: "update", id, expectedRevision: 1,
    reason: "Progress", checkpoint: "Checked" }, "invalid-update");
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(/checkpoint.*record|record.*checkpoint/i);
  const view = await f.execute({ action: "ledger", op: "view", id });
  expect(view.details.rows[0].info?.revision).toBe(1);
});

it.each([false, true])("distinguishes server errors from stale revisions and missing IDs (converted=%s)", async converted => {
  const { f, id } = await setup(converted);
  const db = f.opened[0];
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const stale = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 9,
    reason: "Changed", next: "Next" }, "stale");
  expect(stale.content[0].text).toMatch(/revision 1/i);
  const missing = await f.execute({ action: "ledger", op: "view", id: "L999" });
  expect(missing.content[0].text).toMatch(/not found/i);
  db.exec("CREATE TEMP TRIGGER fail_ledger BEFORE UPDATE ON ledger_work BEGIN SELECT RAISE(ABORT,'synthetic ledger database failure'); END");
  const failure = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 1,
    reason: "Changed", next: "Next" }, "fail");
  expect(failure.isError).toBe(true);
  expect(failure.content[0].text).toMatch(/server error/i);
  expect(failure.content[0].text).not.toContain("synthetic");
  const file = join(paths.globalRoot, "logs", "ledger", "host.log");
  expect(failure.content[0].text).toContain(file);
  expect(log).not.toHaveBeenCalled();
  const text = readFileSync(file, "utf8");
  expect(text).toContain("ledger");
  expect(text).toContain("SQLITE_CONSTRAINT_TRIGGER");
  expect(text).not.toContain("synthetic");
  const reference = /reference ([a-f0-9]{12})/.exec(failure.content[0].text)?.[1];
  expect(reference).toBeTruthy();
  expect(JSON.parse(text.trim()).ref).toBe(reference);
  if (process.platform !== "win32") {
    expect(statSync(join(paths.globalRoot, "logs", "ledger")).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
});

it.each([false, true])("logs status database failures without reporting access denial (converted=%s)", async converted => {
  const { f } = await setup(converted);
  const db = f.opened[0];
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  db.exec("CREATE TEMP TRIGGER fail_status BEFORE INSERT ON ledger_report_causes BEGIN SELECT RAISE(ABORT,'synthetic status database failure'); END");
  const reply = await f.execute({ action: "status", op: "refresh" }, "fail-status");
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toMatch(/server error/i);
  expect(reply.content[0].text).not.toContain("synthetic");
  const file = join(paths.globalRoot, "logs", "ledger", "host.log");
  expect(reply.content[0].text).toContain(file);
  expect(log).not.toHaveBeenCalled();
  const text = readFileSync(file, "utf8");
  expect(text).toContain("status");
  expect(text).toContain("SQLITE_CONSTRAINT_TRIGGER");
  expect(text).not.toContain("synthetic");
});

it("bounds diagnostic storage and excludes private exception text", async () => {
  await setup(false);
  const file = join(paths.globalRoot, "logs", "ledger", "host.log");
  const secret = "private checkpoint and token";
  for (let i = 0; i < 700; i++) logLedgerError("ledger", new Error(secret));
  expect(statSync(file).size).toBeLessThanOrEqual(256 * 1024);
  expect(readFileSync(file, "utf8")).not.toContain(secret);
});

it("bounds an already oversized diagnostic file", async () => {
  await setup(false);
  const dir = join(paths.globalRoot, "logs", "ledger"), file = join(dir, "host.log");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, Buffer.alloc(300 * 1024));
  expect(logLedgerError("ledger", new Error("private"))).toContain(file);
  expect(statSync(file).size).toBeLessThanOrEqual(256 * 1024);
});

it("tightens existing diagnostic permissions where supported", async () => {
  await setup(false);
  const dir = join(paths.globalRoot, "logs", "ledger"), file = join(dir, "host.log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, "");
  chmodSync(dir, 0o755);
  chmodSync(file, 0o644);
  expect(logLedgerError("ledger", new Error("private"))).toContain(file);
  if (process.platform !== "win32") {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
});

it("does not write through hard links or POSIX symlinks", async () => {
  await setup(false);
  const dir = join(paths.globalRoot, "logs", "ledger"), file = join(dir, "host.log");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(paths.globalRoot, "target");
  writeFileSync(target, "unchanged");
  linkSync(target, file);
  expect(logLedgerError("ledger", new Error("private"))).toMatch(/unavailable/i);
  expect(readFileSync(target, "utf8")).toBe("unchanged");
  unlinkSync(file);
  if (process.platform !== "win32") {
    symlinkSync(target, file);
    expect(logLedgerError("ledger", new Error("private"))).toMatch(/unavailable/i);
    expect(readFileSync(target, "utf8")).toBe("unchanged");
  }
});

it("does not claim to have logged an error when the log directory is unavailable", async () => {
  const { f, id } = await setup(false);
  mkdirSync(join(paths.globalRoot, "logs"), { recursive: true });
  writeFileSync(join(paths.globalRoot, "logs", "ledger"), "not a directory");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  f.opened[0].exec("CREATE TEMP TRIGGER fail_log BEFORE UPDATE ON ledger_work BEGIN SELECT RAISE(ABORT,'private'); END");
  const reply = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 1,
    reason: "Changed", next: "Next" }, "fail-log");
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toMatch(/log.*unavailable/i);
  expect(reply.content[0].text).not.toMatch(/check.*host\.log/i);
  expect(stderr).not.toHaveBeenCalled();
});

it.each(["Ledger authority changed.", "Ledger owner unavailable."])
("does not log ordinary authority failures: %s", async message => {
  await setup(false);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const reply = await executeLedger({ authorize: () => { throw new Error(message); } },
    { action: "ledger", op: "list" }, "authority");
  const status = makeStatusAction({} as never, () => { throw new Error(message); }, {} as never)(
    { action: "status", op: "refresh" }, { sessionId, toolCallId: "authority" });
  expect(reply.content[0].text).toMatch(/access unavailable/i);
  expect(status.text).toMatch(/access unavailable/i);
  expect(existsSync(join(paths.globalRoot, "logs", "ledger", "host.log"))).toBe(false);
  expect(stderr).not.toHaveBeenCalled();
});

it("asks for a retry when another connection holds the write lock", async () => {
  const { f, id } = await setup(false);
  f.opened[0].pragma("busy_timeout = 0");
  f.db.exec("BEGIN IMMEDIATE");
  try {
    const ledger = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 1,
      reason: "Changed", next: "Next" }, "busy-ledger");
    const status = await f.execute({ action: "status", op: "refresh" }, "busy-status");
    for (const reply of [ledger, status]) {
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toMatch(/refresh.*retry/i);
      expect(reply.content[0].text).not.toMatch(/server error/i);
    }
  } finally { f.db.exec("ROLLBACK"); }
});

it("asks for a retry when the work revision changes during a write", async () => {
  const { f, id } = await setup(false);
  f.opened[0].exec("CREATE TEMP TRIGGER race BEFORE UPDATE ON ledger_work BEGIN SELECT RAISE(IGNORE); END");
  const reply = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 1,
    reason: "Changed", next: "Next" }, "race");
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toMatch(/refresh.*retry/i);
  expect(reply.content[0].text).not.toMatch(/server error/i);
});

it.each(["SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED_SHAREDCACHE"])("retries %s during host setup", async code => {
  const reply = await executeLedger({ authorize: () => { throw Object.assign(new Error("unavailable"), { code }); } },
    { action: "ledger", op: "list" }, "busy");
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toMatch(/refresh.*retry/i);
  expect(reply.content[0].text).not.toMatch(/server error/i);
});

it("explains status preference storage setup failures with retry guidance", async () => {
  const { f } = await setup(false);
  const reply = await f.execute({ action: "status", op: "preferences", table: true }, "preferences");
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toMatch(/preferences/i);
  expect(reply.content[0].text).toMatch(/refresh.*retry/i);
  expect(reply.content[0].text).not.toMatch(/server error/i);
});

it("asks for a retry when session history is unavailable for preferences", async () => {
  const f = fixture();
  Object.assign(f.ctx.sessionManager, {
    getHeader: () => ({ type: "session", id: sessionId, timestamp: "2026-01-01T00:00:00.000Z" }),
    getSessionFile: () => join(paths.globalRoot, "session.jsonl"),
    getEntries: () => { throw new Error("private session history"); },
  });
  await f.start();
  await f.execute(add, "add");
  for (const patch of [{}, { table: true }]) {
    const reply = await f.execute({ action: "status", op: "preferences", ...patch }, "history-unavailable");
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/preferences.*refresh.*retry/i);
    expect(reply.content[0].text).not.toContain("private");
  }
});

it.each(["storage", "unexpected"] as const)("classifies %s preference write failures", async kind => {
  const f = fixture();
  Object.assign(f.ctx.sessionManager, {
    getHeader: () => ({ type: "session", id: sessionId, timestamp: "2026-01-01T00:00:00.000Z" }),
    getSessionFile: () => join(paths.globalRoot, "session.jsonl"),
  });
  f.actionCtx.pi.appendEntry = () => {
    if (kind === "storage") throw Object.assign(new Error("private path"), { code: "EACCES" });
    throw new TypeError("private preference text");
  };
  await f.start();
  await f.execute(add, "add");
  const reply = await f.execute({ action: "status", op: "preferences", table: true }, "preferences-write");
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).not.toContain("private");
  if (kind === "storage") expect(reply.content[0].text).toMatch(/preferences.*refresh.*retry/i);
  else expect(reply.content[0].text).toMatch(/server error/i);
});

it("reports cancellation during a granted write rather than a server failure", async () => {
  const { f, id } = await setup(false);
  const controller = new AbortController();
  const reply = await executeLedger({ authorize: () => ({ db: f.opened[0],
    reader: { kind: "parent", owner: f.owner, indexRevision: 1 },
    assertCanWrite: () => controller.abort() }) },
  { action: "ledger", op: "record", id, expectedRevision: 1, checkpoint: "Checked" }, "cancel", controller.signal);
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toMatch(/cancelled/i);
});

it.each([false, true])("requests a status refresh for existing work (converted=%s)", async converted => {
  const { f } = await setup(converted);
  const result = await f.execute({ action: "status", op: "refresh" }, "refresh");
  expect(result.isError, result.content[0].text).not.toBe(true);
  expect(result.details).toMatchObject({ requested: true });
});
