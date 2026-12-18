import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import {
  installLedgerSchema,
  openDb,
  WORKTREE_SCHEMA,
  type Db,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import type { SessionId } from "../../../herdr/src/contracts";
import { commitChange, requestReport, type Owner } from "@spider/ledger";
import { DecisionSession } from "../decisions/session";
import { openDecisionStore } from "../decisions/store";
import { readLedgerFeed } from "../herdr/ledger-feed";
import { readIntroLedger } from "../intro/stats";
import type { LedgerGrant } from "../ledger/authority";
import { registerHumanLedger } from "../ledger/human";

const sessionId = "parent" as SessionId;
const owner = { project: "example", sessionId, home: "native" } as const;
const other = { ...owner, sessionId: "other" };
const add = (goal: string) => ({ op: "add", operationId: goal, goal, doneWhen: "Verified", next: "Check" } as const);

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "summary-"));
  let handle: Db | undefined;
  let session: DecisionSession | undefined;
  let dispose: (() => void) | undefined;
  onTestFinished(() => {
    try { dispose?.(); session?.close(); handle?.close(); }
    finally { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const db = handle = openDb(join(root, "summary.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'local'),('other',1,'local')`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  const changes = () => db.prepare("SELECT total_changes()").pluck().get() as number;
  let admitted = true;
  const current = (): LedgerGrant | undefined => admitted ? { db, owner,
    reader: { kind: "parent", owner, indexRevision: changes() }, assertCanWrite() { throw Error("Passive view"); } } : undefined;
  const human = registerHumanLedger({ registerCommand() {} }, current, () => session, "text");
  dispose = human.dispose;
  let component!: Component;
  const tui = { terminal: { rows: 48, columns: 110 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const ui: Pick<ExtensionUIContext, "custom"> = {
    custom: factory => new Promise(resolve => {
      component = factory(tui, theme, {} as never, value => resolve(value)) as Component;
    }),
  };
  const ctx = { mode: "tui", hasUI: true, sessionManager: { getSessionId: () => sessionId }, ui } as unknown as ExtensionContext;
  function openStatus() {
    session = new DecisionSession(sessionId, ctx, { store: openDecisionStore(db, sessionId), close() {} },
      () => admitted, () => {}, async () => { throw Error("Unexpected fetch"); });
    return human.status.open(ctx, new AbortController().signal, { onHandle() {}, onDismiss() {} });
  }
  const header = () => readIntroLedger(current(), sessionId, Date.now());
  const feed = () => db.transaction(() => readLedgerFeed(db, sessionId, current()?.owner ?? null, Date.now(), (_, text) => text))();
  const screen = () => stripTerminalSequences(component.render(110).join("\n"));
  const key = (value: string) => component.handleInput?.(value);
  function compare(active: number, paused: number, staleReport: boolean, due = 0, nextDue: number | null = null) {
    const counts = { active, paused, ended: 0, review: 0, due, staleReport };
    const text = screen();
    expect(text).toContain(`Active ${active}`);
    expect(text).toContain(`Paused ${paused}`);
    expect(text.includes("Report stale")).toBe(staleReport);
    expect(Number(text.match(/(\d+) due/)?.[1] ?? 0)).toBe(due);
    expect.soft(header()).toEqual({ counts, nextDue });
    expect.soft(feed()).toMatchObject({ ledger: { ready: true, ...counts }, nextDue: nextDue ?? Infinity });
  }
  return { db, changes, openStatus, open: () => human.command.handler("", ctx), key, screen, compare, header, feed,
    revoke() { admitted = false; } };
}

it("denies missing or mismatched grants before querying the feed store", () => {
  const f = fixture();
  commitChange(f.db, owner, add("Private"));
  const read = (grant: Owner | null | undefined) => readLedgerFeed(f.db, sessionId, grant, 123, (_, text) => text);
  expect(read(owner).ledger.ready).toBe(true);
  const prepare = vi.spyOn(f.db, "prepare");
  onTestFinished(() => prepare.mockRestore());
  for (const grant of [undefined, null, other]) {
    expect(read(grant)).toEqual({ ledger: { ready: false }, nextDue: 123 });
  }
  expect(prepare).not.toHaveBeenCalled();
});

it("distinguishes an empty owner, unpublished work, covered work, a new request and newer facts", async () => {
  const f = fixture();
  commitChange(f.db, other, add("Private"));
  f.db.exec(`INSERT INTO ledger_publications VALUES('foreign', 'example', 'other', 3, 'private', 1,
    '2026-01-01T12:00:00Z', 'Private', 0, 0, NULL)`);
  const done = f.open();
  f.compare(0, 0, false);
  const { id } = commitChange(f.db, owner, add("Release"));
  const clear = () => f.db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(owner.project, sessionId);
  clear();
  vi.advanceTimersByTime(1000);
  f.compare(1, 0, true);
  const publish = (version: number) => f.db.prepare(`INSERT INTO ledger_publications VALUES(?, ?, ?, ?, 'draft', ?,
    '2026-01-01T12:00:00Z', 'Published', 0, 0, NULL)`).run(`pub-${version}`, owner.project, sessionId, version, version);
  publish(1);
  vi.advanceTimersByTime(1000);
  f.compare(1, 0, false);
  requestReport(f.db, owner, { eventId: "refresh-covered-report", ready: false });
  vi.advanceTimersByTime(1000);
  f.compare(1, 0, true);
  clear();
  commitChange(f.db, owner, { op: "update", operationId: "revise", id, expectedRevision: 1, next: "Ship", reason: "Ready" });
  const before = f.changes();
  vi.advanceTimersByTime(1000);
  f.compare(1, 0, true);
  expect(f.db.prepare("SELECT session_id FROM ledger_pending").pluck().all()).toEqual([other.sessionId]);
  expect(f.changes()).toBe(before);
  publish(2);
  vi.advanceTimersByTime(1000);
  f.compare(1, 0, false);
  f.key("\x1b");
  await done;
});

it("refreshes dated pauses at midnight and at an offset timestamp without resuming free-form conditions", async () => {
  const f = fixture();
  const midnight = Date.parse("2026-04-02T00:00:00Z");
  vi.setSystemTime(midnight - 1000);
  for (const resumeWhen of ["2026-04-02", "2026-04-02T01:00:01+01:00", "2026-01-01 after approval", "12345"]) {
    const { id } = commitChange(f.db, owner, add(resumeWhen));
    commitChange(f.db, owner, { op: "pause", id, operationId: `pause-${id}`, expectedRevision: 1, reason: "Wait", resumeWhen });
  }
  const before = f.changes();
  const done = f.open();
  f.key("p");
  vi.advanceTimersByTime(999);
  f.compare(0, 4, true, 0, midnight);
  expect(f.screen()).not.toContain("Resume due");
  vi.advanceTimersByTime(1);
  f.compare(0, 4, true, 1, midnight + 1000);
  expect(f.screen().match(/Resume due/g)).toHaveLength(1);
  vi.advanceTimersByTime(1000);
  f.compare(0, 4, true, 2);
  expect(f.screen().match(/Resume due/g)).toHaveLength(2);
  f.key("\x1b");
  f.key("\x1b");
  await done;
  expect(f.changes()).toBe(before);
});

it("hides the previous summary and work immediately when the grant disappears", async () => {
  const f = fixture();
  commitChange(f.db, owner, add("Release"));
  commitChange(f.db, other, add("Private"));
  const before = f.changes();
  const done = f.open();
  f.compare(1, 0, true);
  expect(f.screen()).toContain("Release");
  expect(f.screen()).not.toContain("Private");
  expect(JSON.stringify(f.feed())).not.toContain("Private");
  f.revoke();
  expect(f.header()).toBeUndefined();
  expect(f.feed().ledger).toEqual({ ready: false });
  expect(f.screen()).toContain("Ledger unavailable");
  expect(f.screen()).not.toMatch(/Release|Private|Active 1/);
  f.key("\x1b");
  await done;
  expect(f.changes()).toBe(before);
});

it("shows newer facts in Status without claiming a draft until this owner requests one", async () => {
  const f = fixture();
  commitChange(f.db, other, add("Private"));
  const { id } = commitChange(f.db, owner, add("Release"));
  f.db.exec(`INSERT INTO ledger_publications VALUES('pub', 'example', 'parent', 1, 'draft', 1,
    '2026-01-01T12:00:00Z', 'Published', 0, 0, NULL);
    INSERT INTO ledger_report_sections VALUES('pub', 0, 'overview', '{"kind":"overview","text":"Published"}');
    DELETE FROM ledger_pending WHERE session_id='parent'`);
  commitChange(f.db, owner, { op: "update", operationId: "revise", id, expectedRevision: 1, next: "Ship", reason: "Ready" });
  const before = f.changes();
  const done = f.openStatus();
  expect(f.screen()).toContain("Newer facts");
  expect(f.screen()).not.toContain("Draft pending");
  expect(f.changes()).toBe(before);
  requestReport(f.db, owner, { eventId: "refresh-newer-facts", ready: false });
  const requested = f.changes();
  vi.advanceTimersByTime(1000);
  expect(f.screen()).toContain("Draft pending");
  f.key("\x1b");
  await done;
  expect(f.changes()).toBe(requested);
});

it("rejects a retained grant when the worktree no longer recognizes the owner", async () => {
  const f = fixture();
  commitChange(f.db, owner, add("Release"));
  const done = f.open();
  f.compare(1, 0, true);
  f.db.exec("UPDATE sessions SET parent_session_id='other' WHERE id='parent'");
  const before = f.changes();
  expect(f.header()).toBeUndefined();
  expect(f.feed().ledger).toEqual({ ready: false });
  expect(f.screen()).toContain("Ledger unavailable");
  expect(f.screen()).not.toContain("Release");
  f.key("\x1b");
  await done;
  expect(f.changes()).toBe(before);
});
