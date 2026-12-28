import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import {
  installLedgerSchema,
  openDb,
  openDbReadOnly,
  WORKTREE_SCHEMA,
  type Db,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { commitChange } from "@spider/ledger";
import { accentFixtureTheme } from "./fixtures/accent-theme";
import { mountLedgerStatusScreen, type StatusLifecycle, type StatusSelection, type StatusTarget } from "../ledger/status-screen";
import type { ReportProgress } from "../ledger/report-flow";

const owner = { project: "example", sessionId: "parent" } as const;
const add = (goal: string) => ({ op: "add", operationId: goal, goal, doneWhen: `Verified ${goal}`, next: "Check release" } as const);
const esc = "\x1b", right = "\x1b[C", left = "\x1b[D", down = "\x1b[B";

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "panel-"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "panel.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'local'), ('other',1,'local')`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  const { id } = commitChange(db, owner, add("Ship"));
  const selection: StatusSelection = { db, owner,
    reader: { kind: "human", readerId: "viewer", project: owner.project, sessionId: owner.sessionId, indexRevision: 1 } };
  function publish(version: number, count = 1, label = "Proof", goal = "Ship", options: {
    overview?: string; unresolved?: number; pausedCount?: number; corrects?: string;
    lastReference?: { id: string; label: string; destination: string };
    work?: Record<number, Record<string, unknown>>;
  } = {}) {
    const report = `report-${version}`;
    db.prepare(`INSERT INTO ledger_publications VALUES(?, 'example', 'parent', ?, ?, 1, ?, ?, ?, ?, ?)`)
      .run(report, version, report, `2026-01-0${version}T12:00:00Z`, options.overview ?? `Release ${version}`, options.unresolved ?? 3, options.pausedCount ?? 0, options.corrects ?? null);
    const insert = db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES(?,?,?,?)");
    insert.run(report, 0, "overview", JSON.stringify({ kind: "overview", text: options.overview ?? `Release ${version}` }));
    for (let i = 1; i <= count; i++) {
      const work = i === 1 ? id : `work-${i}`;
      insert.run(report, i, work, JSON.stringify({ kind: "section", id: work, state: "ongoing", goal: i === 1 ? goal : `Task ${i}`,
        text: `Update ${version}.${i}`, nextAction: "Verify", references: i === count && options.lastReference ? [options.lastReference] : Array.from({ length: i === 1 ? 6 : 0 }, (_, n) => ({
          id: `ref-${n}`, label: `${n} ${label}`, destination: n ? "file:///private/archive" : `https://example.org/v${version}`,
        })), ...options.work?.[i] }));
    }
  }
  return { db, selection, publish, id };
}

function panel(authorize: () => StatusSelection | undefined, theme = accentFixtureTheme(), onPublished?: () => void,
  iconStyle?: "text" | "nerd", lifecycle?: StatusLifecycle) {
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  let component!: Component;
  let refresh: (() => false | void) | undefined, minute: (() => void) | undefined;
  let closed = false, renders = 0;
  const terminal = { rows: 36, columns: 100 };
  const tui = { terminal, requestRender() { renders++; } } as unknown as TUI;
  const ui: Pick<ExtensionUIContext, "custom"> = {
    custom: (factory, options) => new Promise(resolve => {
      expect(options?.overlay).toBe(true);
      component = factory(tui, theme, {} as never, value => { closed = true; resolve(value); }) as Component;
    }),
  };
  const done = mountLedgerStatusScreen(ui, { authorize, onPublished, iconStyle, lifecycle, signal: controller.signal, subscribe(listener, repaint) {
    refresh = listener;
    minute = repaint;
    return () => { refresh = minute = undefined; };
  } });
  const render = (width = terminal.columns) => {
    const lines = component.render(width);
    expect(lines.length).toBeLessThanOrEqual(terminal.rows);
    expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
    return lines;
  };
  const text = (width = terminal.columns) => stripTerminalSequences(render(width).join("\n"));
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput?.(key); return text(); };
  return { press, text, render, terminal, refresh: () => refresh?.(), minute: () => minute?.(), renders: () => renders, async close() {
    press(esc);
    expect(closed).toBe(true);
    await done;
    expect(refresh).toBeUndefined();
  } };
}

it("opens only the selected live decision", async () => {
  const { selection, publish } = fixture();
  publish(1);
  Object.assign(selection, { decisions: () => [
    { id: "D1", title: "Choose build", revision: 1 }, { id: "D2", title: "Choose date", revision: 1 },
  ] });
  const openDecision = vi.fn();
  const p = panel(() => selection, accentFixtureTheme(), undefined, "text", { onHandle() {}, onDismiss() {}, openDecision } as StatusLifecycle);
  expect(p.text()).toMatch(/NEEDS YOU +2[\s\S]*◆ Choose build[\s\S]*◆ Choose date/);
  expect(p.text()).toContain("Enter decision");
  p.press(down, "\r");
  expect(openDecision).toHaveBeenCalledOnce();
  expect(openDecision).toHaveBeenCalledWith("D2");
  await p.close();
});

it("brings decisions back within a minute after they could not be read", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let locked = true;
  Object.assign(selection, { decisions: () => {
    if (locked) throw new Error("database is locked");
    return [{ id: "D1", title: "Choose build", revision: 1 }];
  } });
  const p = panel(() => selection);
  expect(p.text()).toContain("Decisions can't be read right now");
  expect(p.text()).toContain("Update 1.1");
  locked = false;
  p.minute();
  expect(p.text()).toMatch(/NEEDS YOU +1[\s\S]*Choose build/);
  expect(p.text()).not.toContain("can't be read");
  await p.close();
});

it("moves a published pause to due now when its date arrives", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));
  const { selection, publish } = fixture();
  // The live work is ongoing, so only the report knows this date.
  publish(1, 1, "Proof", "Rescheduled work", { work: { 1: { state: "paused", resumeWhen: "2026-02-01T00:10:00Z" } } });
  const p = panel(() => selection);
  expect(p.text()).toMatch(/WAITING FOR A DATE +1[\s\S]*Rescheduled work/);
  vi.setSystemTime(new Date("2026-02-01T00:09:00Z"));
  p.minute();
  expect(p.text()).toContain("WAITING FOR A DATE");
  vi.setSystemTime(new Date("2026-02-01T00:10:00Z"));
  p.minute();
  expect(p.text()).toMatch(/DUE NOW +1[\s\S]*Rescheduled work/);
  expect(p.text()).not.toContain("WAITING FOR A DATE");
  await p.close();
});

it("returns from links and history to the same place in the report", async () => {
  const { selection, publish } = fixture();
  publish(1, 3, "Proof", "Ship", { work: { 1: { text: `First detail. ${"extra words ".repeat(120)}Final detail.` } } });
  const p = panel(() => selection);
  p.terminal.columns = 40;
  p.terminal.rows = 24;
  p.text();
  const scrolled = p.press("\x1b[6~", "\x1b[6~");
  expect(scrolled).not.toContain("First detail");
  expect(p.press("v")).not.toBe(scrolled);
  expect(p.press(esc)).toBe(scrolled);
  expect(p.press("h")).not.toBe(scrolled);
  expect(p.press(esc)).toBe(scrolled);
  await p.close();
});

it("requires a fresh Enter after a decision changes or disappears", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let decisions = [{ id: "D1" as const, title: "First title", revision: 1 }, { id: "D2" as const, title: "Second title", revision: 1 }];
  Object.assign(selection, { decisions: () => decisions });
  const openDecision = vi.fn();
  const p = panel(() => selection, accentFixtureTheme(), undefined, "text", { onHandle() {}, onDismiss() {}, openDecision });
  expect(p.text()).toContain("First title");
  decisions = [{ ...decisions[0], title: "Changed title", revision: 2 }, decisions[1]];
  expect(p.press("\r")).toContain("Changed title");
  expect(openDecision).not.toHaveBeenCalled();
  p.press("\r");
  expect(openDecision).toHaveBeenCalledWith("D1");
  openDecision.mockClear();
  decisions = decisions.slice(1);
  p.press("\r");
  expect(openDecision).not.toHaveBeenCalled();
  expect(p.text()).not.toContain("Changed title");
  await p.close();
});

it("does not open a decision after access is retired", async () => {
  const { selection, publish } = fixture();
  publish(1);
  Object.assign(selection, { decisions: () => [{ id: "D1", title: "Private title", revision: 1 }] });
  const openDecision = vi.fn();
  let allowed = true;
  const p = panel(() => allowed ? selection : undefined, accentFixtureTheme(), undefined, "text", { onHandle() {}, onDismiss() {}, openDecision });
  expect(p.text()).toContain("Private title");
  allowed = false;
  expect(p.press("\r")).toContain("Status unavailable");
  expect(openDecision).not.toHaveBeenCalled();
  await p.close();
});

it("shows decisions without a report but never in history", async () => {
  const { selection, publish } = fixture();
  Object.assign(selection, { decisions: () => [{ id: "D1", title: "Choose first", revision: 1 }] });
  const p = panel(() => selection);
  expect(p.text()).toContain("Choose first");
  expect(p.text()).toContain("No published report");
  expect(p.text()).toContain("No current blockers");
  publish(1);
  p.refresh();
  expect(p.press("h")).not.toContain("Choose first");
  expect(p.press("\r")).not.toContain("Choose first");
  p.press(esc, esc);
  await p.close();
});

it("groups work and expands only the selected report", async () => {
  const { selection, publish } = fixture();
  publish(1, 7, "Proof", "First ongoing", { work: {
    2: { state: "paused", goal: "Future pause", resumeWhen: "2099-12-28" },
    3: { state: "delivered", goal: "Done" },
    4: { state: "blocked", goal: "Blocked" },
    5: { state: "next", goal: "Not started" },
    6: { goal: "Second ongoing", text: "Second detail", references: [
      { id: "proof", label: "Proof", destination: "https://example.org" },
    ] },
    7: { state: "paused", goal: "Undated pause", reason: "Waiting for a reply" },
  } });
  const p = panel(() => selection);
  p.terminal.rows = 60;
  expect(p.text()).toMatch(/BLOCKED[\s\S]*IN PROGRESS[\s\S]*WAITING FOR A DATE[\s\S]*NOT STARTED[\s\S]*DELIVERED[\s\S]*PAUSED/);
  expect(p.text()).not.toContain("Second detail");
  // The headings count everything on this page, so no second row of counts.
  expect(p.text()).not.toMatch(/\d (blocked|ongoing|next|delivered|paused)/);
  expect(p.press(down, down)).toContain("Second detail");
  await p.close();
});

it("counts only recorded live steps", async () => {
  const { db, id, selection, publish } = fixture();
  const updated = commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "add-steps",
    reason: "Add checks", addSteps: ["Check build", "Ship build", "Remove old"] });
  const started = commitChange(db, owner, { op: "record", id, expectedRevision: updated.revision,
    operationId: "start-steps", checkpoint: "Started" });
  const steps = db.prepare("SELECT id FROM ledger_steps WHERE work_id=? ORDER BY position").all(id) as { id: string }[];
  publish(1, 2);
  const p = panel(() => selection);
  expect(p.text()).toContain("0 of 3");
  expect(p.text()).toMatch(/Update 1\.1[\s\S]*Step +Check build[\s\S]*Next /);
  const collapsed = p.press(down);
  expect(collapsed).toContain("Check build");
  expect(collapsed).not.toMatch(/Step +Check build/);
  const recorded = commitChange(db, owner, { op: "record", id, expectedRevision: started.revision, operationId: "record-steps", checkpoint: "Shipping checked",
    dispositions: [{ stepId: steps[1].id, disposition: "completed", result: "Shipped" },
      { stepId: steps[2].id, disposition: "removed", reason: "Not needed" }] });
  p.refresh();
  expect(p.text()).toContain("1 of 2");
  expect(p.text()).toContain("Check build");
  expect(p.press("h", "\r")).not.toMatch(/1 of 2|Check build/);
  p.press(esc, esc);
  commitChange(db, owner, { op: "block", id, expectedRevision: recorded.revision, operationId: "block-steps",
    reason: "Waiting", waitingFor: "Approval", next: "Ask" });
  p.refresh();
  expect(p.text()).not.toContain("1 of 2");
  await p.close();
});

it("shows zero and completed steps without inventing steps for other work", async () => {
  const { db, id, selection, publish } = fixture();
  const updated = commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "eight-steps",
    reason: "Add checks", addSteps: Array.from({ length: 8 }, (_, i) => `Check ${i + 1}`) });
  const started = commitChange(db, owner, { op: "record", id, expectedRevision: updated.revision,
    operationId: "begin-eight", checkpoint: "Started" });
  publish(1, 2);
  const p = panel(() => selection);
  expect(p.text()).toContain("0 of 8");
  expect(p.press(down)).toContain("Check 1");
  expect(p.text()).not.toContain("0 of 0");
  const steps = db.prepare("SELECT id FROM ledger_steps WHERE work_id=? ORDER BY position").all(id) as { id: string }[];
  commitChange(db, owner, { op: "record", id, expectedRevision: started.revision, operationId: "finish-eight", checkpoint: "Checked",
    dispositions: steps.map(step => ({ stepId: step.id, disposition: "completed" as const, result: "Done" })) });
  p.refresh();
  expect(p.text()).toContain("8 of 8");
  expect(p.text()).not.toContain("Check 1");
  await p.close();
});

it("keeps metadata and part of a long word on narrow unselected rows", async () => {
  const { db, id, selection, publish } = fixture();
  const updated = commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "long-steps",
    reason: "Add checks", addSteps: ["Check build"] });
  commitChange(db, owner, { op: "record", id, expectedRevision: updated.revision, operationId: "start-long", checkpoint: "Started" });
  publish(1, 3, "Proof", "SupercalifragilisticexpialidociousSupercalifragilisticexpialidocious", { work: {
    2: { state: "blocked", goal: "Blocked first" }, 3: { state: "paused", goal: "Scheduled", resumeWhen: "2099-12-28" },
  } });
  const p = panel(() => selection);
  p.terminal.rows = 44;
  p.terminal.columns = 40;
  const text = p.text();
  expect(text).toContain("0 of 1");
  expect(text).toContain("Dec 28");
  expect(text).toMatch(/Supercalifragilistic\S*… +0 of 1/);
  expect(text).toContain("Esc close");
  expect(p.press(down)).toContain("0 of 1");
  await p.close();
  for (const style of ["text", "nerd"] as const) {
    const sized = panel(() => selection, accentFixtureTheme(), undefined, style);
    for (const height of [12, 24, 44]) {
      sized.terminal.rows = height;
      for (const width of [40, 58, 78, 130]) {
        sized.terminal.columns = width;
        expect(sized.press(down)).toContain("0 of 1");
        expect(sized.text()).toContain("Esc close");
        expect(sized.press(down)).toContain("Dec 28");
        expect(sized.text()).toContain("Esc close");
        sized.press("\x1b[A", "\x1b[A");
      }
    }
    await sized.close();
  }
});

it("keeps selected work across groups", async () => {
  const { id, selection, publish } = fixture();
  publish(1, 3, "Proof", "Selected work", { work: { 3: { state: "blocked" } } });
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  const p = panel(() => selection);
  expect(p.press(down)).toContain("Selected work");
  publish(2, 3, "Proof", "Selected work", { work: { 1: { state: "blocked" } } });
  selection.reader.indexRevision++;
  p.refresh();
  p.press("\r");
  expect(targets.at(-1)).toMatchObject({ workId: id, reportId: "report-2" });
  await p.close();
});

it("unfolds dated pauses once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));
  const { selection, publish } = fixture();
  publish(1, 64, "Proof", "Ship", { work: {
    3: { kind: "paused", state: "paused" },
    61: { kind: "paused", state: "paused", goal: "Date only", resumeWhen: "2026-03-01" },
    62: { kind: "paused", state: "paused", goal: "Offset date", resumeWhen: "2026-02-02T00:00:00+05:00" },
    63: { kind: "paused", state: "paused", goal: "Malformed", resumeWhen: "after March" },
    64: { state: "paused", goal: "Undated changed", reason: "Waiting for a reply" },
  } });
  const p = panel(() => selection);
  p.terminal.rows = 100;
  expect(p.text()).toContain("2 unchanged pauses");
  const later = p.press(right);
  expect(later).toContain("WAITING FOR A DATE");
  expect(later.match(/Date only/g)).toHaveLength(1);
  expect(later).toContain("Offset date");
  expect(later).toContain("Undated changed");
  expect(later).not.toMatch(/Malformed|unchanged pause/);
  vi.setSystemTime(new Date("2026-03-02T00:00:00Z"));
  p.refresh();
  expect(p.text()).toContain("DUE NOW");
  p.press("h", "\r", right);
  expect(p.text()).toContain("WAITING FOR A DATE");
  expect(p.text()).not.toContain("DUE NOW");
  p.press(esc, esc);
  await p.close();
});

it("repaints the report age on the minute without a data read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const { db, selection, publish } = fixture();
  publish(1);
  const p = panel(() => selection);
  expect(p.text()).toContain("just now");
  const before = p.renders();
  const prepare = vi.spyOn(db, "prepare");
  onTestFinished(() => prepare.mockRestore());
  vi.setSystemTime(new Date("2026-01-01T12:01:00Z"));
  p.minute();
  expect(p.renders()).toBe(before + 1);
  expect(prepare).not.toHaveBeenCalled();
  expect(p.text()).toContain("1 minute ago");
  await p.close();
});

it("shows only failures newer than the report while keeping its age at every width", async () => {
  const { selection, publish } = fixture();
  publish(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T13:00:00Z"));
  let progress: ReportProgress = {
    kind: "failed", reason: "Old failure", at: Date.parse("2026-01-01T11:00:00Z"), attempt: new AbortController().signal,
  };
  selection.refresh = { progress: () => progress, subscribe: () => () => {}, request: () => undefined };
  const p = panel(() => selection);
  expect(p.text()).not.toContain("Old failure");
  expect(p.text()).toContain("1 hour ago");
  progress = { kind: "failed", reason: "New failure", at: Date.parse("2026-01-01T12:30:00Z"), attempt: new AbortController().signal };
  for (const height of [12, 24, 44]) {
    p.terminal.rows = height;
    for (const width of [40, 58, 78, 130]) {
      const text = p.text(width);
      expect(text).toContain("Couldn't write the report");
      expect(text).toContain("New failure");
      expect(text).toContain("1 hour ago");
    }
  }
  await p.close();
});

it("hides an unsolicited failure without a report, but shows the failure of this screen's refresh", async () => {
  const { selection } = fixture();
  const attempt = new AbortController().signal;
  let progress: ReportProgress = {
    kind: "failed", reason: "No report model is available.", at: 100, attempt: new AbortController().signal,
  };
  selection.refresh = {
    progress: () => progress, subscribe: () => () => {},
    request: () => { progress = { kind: "requested", attempt }; return undefined; },
  };
  const p = panel(() => selection);
  expect(p.text()).not.toContain("No report model");
  p.press("r");
  progress = { kind: "failed", reason: "No report model is available.", at: 101, attempt };
  expect(p.text()).toContain("No report model");
  progress = { kind: "failed", reason: "Another automatic failure", at: 102, attempt: new AbortController().signal };
  expect(p.text()).not.toContain("Another automatic failure");
  await p.close();
});

it("shows a refused refresh reason without replacing the existing report age", async () => {
  const { selection, publish } = fixture();
  publish(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T13:00:00Z"));
  const progress: ReportProgress = { kind: "idle" };
  selection.refresh = { progress: () => progress, subscribe: () => () => {},
    request: () => ({ kind: "failed", reason: "Status access unavailable." }) };
  const p = panel(() => selection);
  const text = p.press("r");
  expect(text).toContain("Status access unavailable.");
  expect(text).toContain("1 hour ago");
  await p.close();
});

it("clears an up-to-date receipt when facts change, including in history", async () => {
  const { selection, publish } = fixture();
  publish(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T13:00:00Z"));
  const progress: ReportProgress = { kind: "idle" };
  selection.refresh = { progress: () => progress, subscribe: () => () => {}, request: () => ({ kind: "current" }) };
  const p = panel(() => selection);
  expect(p.press("r")).toContain("Already up to date");
  selection.draftPending = true;
  p.refresh();
  expect(p.text()).not.toContain("Already up to date");
  expect(p.text()).toContain("Draft pending");
  expect(p.text()).toContain("1 hour ago");
  expect(p.press("r")).toContain("Already up to date");
  p.press("h");
  publish(2);
  p.refresh();
  expect(p.press(esc)).not.toContain("Already up to date");
  expect(p.text()).toContain("Release 2");
  await p.close();
});

it("reconciles publication while history is open without repainting progress", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let notify!: () => void, published = 0;
  let progress: ReportProgress = { kind: "idle" };
  selection.refresh = { progress: () => progress, subscribe: listener => { notify = listener; return () => {}; }, request: () => undefined };
  const p = panel(() => selection, accentFixtureTheme(), () => { published++; });
  p.press("h");
  let renders = p.renders();
  progress = { kind: "writing" };
  notify();
  expect(p.renders()).toBe(renders);
  progress = { kind: "published" };
  notify();
  expect(p.renders()).toBe(renders);
  expect(published).toBe(1);
  p.press(esc);
  progress = { kind: "writing" };
  renders = p.renders();
  notify();
  expect(p.renders()).toBe(renders + 1);
  publish(2);
  progress = { kind: "published" };
  notify();
  expect(published).toBe(2);
  expect(p.text()).toContain("Release 1");
  p.refresh();
  expect(p.text()).toContain("Release 2");
  await p.close();
});

it("opens the full latest report and retains the selected dated version after publication", async () => {
  const { db, selection, publish } = fixture();
  for (let i = 1; i <= 6; i++) publish(i, i === 6 ? 6 : 1);
  commitChange(db, owner, add("Later"));
  const p = panel(() => selection);
  for (const label of ["Release 6", "Older report, facts have changed since", "3 to review", "Update 6.1", "Task 6"]) expect(p.text()).toContain(label);
  expect(p.text()).not.toContain("Update 6.6");
  expect(p.press(...Array(5).fill(down))).toContain("Update 6.6");
  p.press(...Array(5).fill("\x1b[A"));
  expect(p.text()).not.toMatch(/2026-01-06|Release 5|Proof|←→ page/);
  expect(p.press("h")).toContain("Jan 5");
  expect(p.text()).not.toContain("Release 1");
  expect(p.press(right)).toContain("Release 1");
  p.press(left, down);
  publish(7);
  selection.reader.indexRevision++;
  p.refresh();
  const earlier = p.press("\r");
  expect(earlier).toContain("Update 5.1");
  expect(earlier).toMatch(/Jan 5, \d\d:\d\d.*earlier report/);
  expect(p.press(esc, "\r")).toContain("Update 5.1");
  expect(p.press(esc, esc)).toContain("Release 7");
  await p.close();
});

it("seeks a selected history report in the same snapshot as its page", async () => {
  const { db, selection, publish } = fixture();
  for (let i = 1; i <= 6; i++) publish(i);
  const p = panel(() => selection);
  p.press("h", down, down, down, down); // Version 2, the last row of the first page.
  publish(7);
  const writer = openDb(db.raw.name);
  const prepare = db.prepare.bind(db);
  let inserted = false;
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (!inserted && sql.includes("SELECT version+1 AS anchor")) {
      inserted = true;
      writer.prepare(`INSERT INTO ledger_publications VALUES
        ('report-8','example','parent',8,'report-8',1,'2026-01-08T12:00:00Z','Release 8',0,0,NULL)`).run();
    }
    return prepare(sql);
  });
  onTestFinished(() => { spy.mockRestore(); writer.close(); });
  selection.reader.indexRevision++;
  p.refresh();
  expect(inserted).toBe(true);
  expect(p.text()).toContain("Release 2");
  expect(p.text()).not.toContain("Status unavailable");
  p.press(esc);
  await p.close();
});

it("follows only explicit historical IDs, pages evidence and keeps tracked PRs separate on a read-only store", async () => {
  const { db, selection, publish, id } = fixture();
  publish(1); publish(2);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  selection.pullRequests = () => [{ label: "#9", title: "Live change", url: "https://example.org/current", draft: false }];
  const ro = openDbReadOnly(db.raw.name);
  if (!ro) throw new Error("Missing replica");
  try {
    const p = panel(() => ({ ...selection, db: ro }));
    expect(p.press("h", down, "\r", "v")).toContain("0 Proof");
    expect(p.text()).not.toMatch(/Live change|private|5 Proof|current/);
    expect(targets).toEqual([]);
    expect(p.press(right)).toContain("5 Proof");
    p.press(left, "\r", esc, "\r");
    expect(targets).toEqual([{ kind: "reference", reportId: "report-1", workId: id, referenceId: "ref-0" },
      { kind: "work", reportId: "report-1", workId: id }]);
    expect(p.press("p")).toContain("Live change");
    expect(p.press(esc)).toContain("Update 1.1");
    p.press(esc, esc);
    await p.close();
  } finally { ro.close(); }
});

it("shows current blockers while drafting without replacing or writing the last publication", async () => {
  const { db, selection, publish, id } = fixture();
  commitChange(db, owner, { op: "record", id, expectedRevision: 1, operationId: "start", checkpoint: "Ready" });
  commitChange(db, owner, { op: "block", id, expectedRevision: 2, operationId: "wait", reason: "No approval", waitingFor: "Editor", next: "Ask" });
  selection.draftPending = true;
  const p = panel(() => selection);
  expect(p.text()).toContain("pending");
  expect(p.text()).toContain("No approval");
  publish(1);
  const changes = () => db.prepare("SELECT total_changes() AS n").get();
  const before = changes();
  p.refresh();
  for (const label of ["Draft pending", "Release 1", "No approval"]) expect(p.text()).toContain(label);
  await p.close();
  expect(changes()).toEqual(before);
});

it("clears stale targets on selection changes, loss of access or a failed read", async () => {
  const { selection, publish } = fixture();
  publish(1);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  let current: StatusSelection | undefined = selection;
  const p = panel(() => current);
  p.press("v");
  current = { ...selection, owner: { ...owner, sessionId: "other" }, reader: { ...selection.reader, sessionId: "other", incomplete: true } };
  expect(p.press("\r")).not.toMatch(/Proof|Release 1/);
  expect(p.text()).toContain("incomplete");
  current = selection;
  p.refresh();
  p.press(down);
  current = undefined;
  expect(p.press("\r")).toContain("Status unavailable");
  expect(p.text()).not.toContain("Ship");
  expect(targets).toEqual([]);
  current = { ...selection, pullRequests() { throw new Error("private error"); } };
  expect(p.press("\r", "p")).not.toContain("private");
  expect(p.text()).toContain("Release 1");
  await p.close();
});

it("reads large historical pages once while keeping copied table rows and last evidence", async () => {
  const { db, selection, publish } = fixture();
  publish(1, 66, "界".repeat(800), "Historical ship", {
    lastReference: { id: "last-ref", label: "Last copied proof", destination: "https://example.org/last" },
    work: { 5: { state: "abandoned" }, 22: { state: "abandoned" }, 62: { state: "abandoned" },
      66: { goal: "Final historical task" } },
  });
  publish(2);
  selection.table = true;
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  const prepare = db.prepare.bind(db);
  let reportReads = 0;
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("substr(s.payload, CASE WHEN")) reportReads++;
    return prepare(sql);
  });
  onTestFinished(() => spy.mockRestore());
  const p = panel(() => selection);
  p.terminal.rows = 400;
  p.press("h", down);
  reportReads = 0;
  const first = p.press("\r");
  expect(reportReads).toBe(1);
  expect(first).toContain("Historical ship");
  expect(first).toContain("Task 61");
  expect(first).not.toContain("Update 1.61");
  expect(first).not.toContain("Update 1.5\n");
  expect(p.press(...Array(58).fill(down))).toContain("Update 1.61");
  reportReads = 0;
  const later = p.press(right);
  expect(reportReads).toBe(1);
  expect(later).toContain("Final historical task");
  expect(later).toContain("3 closed items");
  expect(later).not.toContain("Task 62");
  expect(p.press(down, down, down, "v")).toContain("Last copied proof");
  p.press("\r");
  expect(targets).toEqual([{ kind: "reference", reportId: "report-1", workId: "work-66", referenceId: "last-ref" }]);
  p.press(esc, esc, esc);
  await p.close();
});

it("reassembles split sections before first paint and keeps narrow evidence reachable", async () => {
  const { selection, publish } = fixture();
  publish(1, 1, "界".repeat(380));
  const p = panel(() => selection);
  expect(p.text()).toContain("Release 1");
  expect(p.text()).toContain("Update 1.1");
  expect(p.text()).not.toMatch(/Continue|references|destination/);
  p.terminal.rows = 7;
  p.terminal.columns = 22;
  expect(p.press("v", down)).toContain("1 界");
  p.text(4);
  p.press(esc);
  await p.close();
});

it("keeps a later history page and evidence selection through a refresh", async () => {
  const { selection, publish, id } = fixture();
  for (let i = 1; i <= 6; i++) publish(i);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  const p = panel(() => selection);
  expect(p.press("h", right)).toContain("Release 1");
  publish(7);
  selection.reader.indexRevision++;
  p.refresh();
  expect(p.press("\r")).toContain("Update 1.1");
  p.press("v", right);
  publish(8);
  selection.reader.indexRevision++;
  p.refresh();
  expect(p.text()).toContain("5 Proof");
  p.press("\r");
  expect(targets).toEqual([{ kind: "reference", reportId: "report-1", workId: id, referenceId: "ref-5" }]);
  expect(p.press(esc, esc, left)).toContain("Release 8");
  p.press(esc);
  await p.close();
});

it("returns to the first evidence page when the saved offset no longer has rows", async () => {
  const { db, selection, publish, id } = fixture();
  publish(1);
  const p = panel(() => selection);
  expect(p.press("v", right)).toContain("5 Proof");
  const { position, payload } = db.prepare(`SELECT position, json_remove(payload,'$.references[5]') AS payload
    FROM ledger_report_sections WHERE publication_id='report-1' AND section_id=?`).get(id) as { position: number; payload: string };
  db.prepare("DELETE FROM ledger_report_sections WHERE publication_id='report-1' AND section_id=?").run(id);
  db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES('report-1',?,?,?)").run(position, id, payload);
  p.refresh();
  expect(p.text()).toContain("Published evidence");
  expect(p.text()).toContain("0 Proof");
  expect(p.text()).not.toContain("← page");
  expect(p.press(esc)).toContain("Release 1");
  await p.close();
});

it("retains a later section when work moves on, without replaying stale cursors", async () => {
  const { db, selection, publish } = fixture();
  publish(1, 61);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  const p = panel(() => selection);
  expect(p.text()).toContain("→ page");
  expect(p.text()).not.toContain("Update 1.60");
  expect(p.press(right)).toContain("Update 1.60");
  commitChange(db, owner, add("Move"));
  p.refresh();
  expect(p.text()).toContain("Older report, facts have changed since");
  p.press("\r");
  expect(targets).toEqual([{ kind: "work", reportId: "report-1", workId: "work-60" }]);
  expect(p.press(left)).toContain("Release 1");
  await p.close();
});

it("keeps the scrolled report in place on an owner update without rendering from paint", async () => {
  const { selection, publish } = fixture();
  const work = { 1: { text: `First detail. ${"extra words ".repeat(55)}Final detail.` } };
  publish(1, 1, "Proof", "Ship", { work });
  const p = panel(() => selection);
  p.terminal.rows = 12;
  p.terminal.columns = 40;
  const opened = p.text();
  const scrolled = p.press("\x1b[6~");
  expect(scrolled).not.toBe(opened);
  publish(2, 1, "Proof", "Ship", { work });
  selection.reader.indexRevision++;
  const beforePaint = p.renders();
  p.text();
  expect(p.renders()).toBe(beforePaint);
  p.refresh();
  const body = (text: string) => text.split("\n").filter(line => !line.includes("Status")).join("\n");
  expect(body(p.text())).toBe(body(scrolled));
  await p.close();
});

it("retains history page three and both directions after a publication", async () => {
  const { selection, publish } = fixture();
  for (let i = 1; i <= 16; i++) publish(i);
  const p = panel(() => selection);
  expect(p.press("h", right, right)).toContain("Release 6");
  publish(17);
  selection.reader.indexRevision++;
  p.refresh();
  expect(p.text()).toContain("Release 6");
  const previous = p.press(left);
  expect(previous).toContain("Release 11");
  expect(previous).not.toContain("Release 17");
  expect(p.press(right)).toContain("Release 6");
  expect(p.press("\r")).toContain("Update 6.1");
  expect(p.press(esc)).toContain("Release 6");
  p.press(esc);
  await p.close();
});

it("keeps page three of a report and its previous page across publication", async () => {
  const { selection, publish } = fixture();
  publish(1, 180);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  const p = panel(() => selection);
  expect(p.press(right, right)).toContain("Update 1.120");
  publish(2, 180);
  selection.reader.indexRevision++;
  p.refresh();
  expect(p.text()).toContain("Update 2.120");
  expect(p.press(left)).toContain("Update 2.60");
  expect(p.press(right)).toContain("Update 2.120");
  p.press("\r");
  expect(targets).toEqual([{ kind: "work", reportId: "report-2", workId: "work-120" }]);
  await p.close();
});

it("keeps every blocker reachable and the selected blocker across an owner write", async () => {
  const { db, selection, publish } = fixture();
  publish(1);
  for (let i = 0; i < 12; i++) {
    const work = commitChange(db, owner, add(`Blocker item ${i}`));
    const started = commitChange(db, owner, { op: "record", id: work.id, expectedRevision: work.revision,
      operationId: `start-all-${i}`, checkpoint: "Started" });
    commitChange(db, owner, { op: "block", id: work.id, expectedRevision: started.revision,
      operationId: `block-all-${i}`, reason: `Waiting ${i}`, waitingFor: "Approval", next: `Ask ${i}` });
  }
  const ordered = db.prepare(`SELECT goal FROM ledger_work WHERE project=? AND session_id=? AND state='blocked'
    ORDER BY updated_at DESC, id ASC`).all(owner.project, owner.sessionId) as { goal: string }[];
  const p = panel(() => selection);
  p.terminal.rows = 12;
  expect(p.press("b")).toContain(ordered[0].goal);
  const last = p.press(...Array(11).fill(down));
  expect(last).toContain(ordered[11].goal);
  expect(last).not.toContain("page");
  commitChange(db, owner, add("Unrelated work"));
  selection.reader.indexRevision++;
  p.refresh();
  expect(p.text()).toContain(ordered[11].goal);
  expect(p.press("\x1b[A")).toContain(ordered[10].goal);
  p.press(esc);
  await p.close();
});

it("does not reveal blockers when access ends during their read", async () => {
  const { db, selection, publish, id } = fixture();
  publish(1);
  commitChange(db, owner, { op: "record", id, expectedRevision: 1, operationId: "begin-private", checkpoint: "Started" });
  commitChange(db, owner, { op: "block", id, expectedRevision: 2, operationId: "block-private",
    reason: "Private blocker", waitingFor: "Approval", next: "Ask" });
  let allowed = true, read = false;
  selection.assertCurrent = () => { if (!allowed) throw new Error("retired"); };
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes("SELECT id, goal, reason, next FROM ledger_work")) return statement;
    return new Proxy(statement, { get(target, key) {
      if (key === "all") return (...args: unknown[]) => { const result = target.all(...args); read = true; allowed = false; return result; };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  });
  onTestFinished(() => spy.mockRestore());
  const p = panel(() => allowed ? selection : undefined);
  expect(p.text()).toContain("Release 1");
  expect(p.press("b")).toContain("Status unavailable");
  expect(read).toBe(true);
  expect(p.text()).not.toMatch(/Private blocker|Release 1|Ship/);
  await p.close();
});

it("resolves the binding at entry and completion of an authorized refresh", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let resolutions = 0;
  const p = panel(() => { resolutions++; return selection; });
  resolutions = 0;
  p.refresh();
  expect(resolutions).toBe(2);
  expect(p.text()).toContain("Release 1");
  await p.close();
});

it("retains an authorized view on a failed pending read and retries without another change", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let fail = false, pending = false;
  Object.defineProperty(selection, "draftPending", { get() {
    if (fail) { fail = false; throw new Error("temporary pending read failure"); }
    return pending;
  } });
  const p = panel(() => selection);
  expect(p.text()).toContain("Release 1");
  pending = true;
  fail = true;
  const renders = p.renders();
  expect(p.refresh()).toBe(false);
  expect(p.renders()).toBe(renders);
  expect(p.text()).toContain("Release 1");
  expect(p.text()).not.toContain("Draft pending");
  p.refresh();
  expect(p.text()).toContain("Draft pending");
  await p.close();
});

it("blanks and requests paint when access disappears during a failed data read", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let allowed = true, fail = false;
  Object.defineProperty(selection, "draftPending", { get() {
    if (fail) { fail = false; allowed = false; throw new Error("temporary pending read failure"); }
    return false;
  } });
  const p = panel(() => allowed ? selection : undefined);
  expect(p.text()).toContain("Release 1");
  fail = true;
  const renders = p.renders();
  expect(p.refresh()).not.toBe(false);
  expect(p.renders()).toBe(renders + 1);
  expect(p.text()).toContain("Status unavailable");
  await p.close();
});

it("blanks immediately when the final snapshot assertion fails once", async () => {
  const { selection, publish } = fixture();
  publish(1);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  let armed = false, fail = false, failed = false;
  selection.assertCurrent = () => {
    if (fail) { fail = false; failed = true; throw new Error("access revoked"); }
  };
  Object.defineProperty(selection, "draftPending", { get() {
    if (armed) { armed = false; fail = true; }
    return false;
  } });
  const p = panel(() => selection);
  expect(p.text()).toContain("Release 1");
  armed = true;
  p.refresh();
  expect(failed).toBe(true);
  expect(p.text()).toContain("Status unavailable");
  expect(p.text()).not.toMatch(/Release|Ship|Proof/);
  p.press("\r");
  expect(targets).toEqual([]);
  await p.close();
});

it("selects the nearest surviving row instead of a vanished report target", async () => {
  const { selection, publish } = fixture();
  publish(1, 3);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  const p = panel(() => selection);
  p.press(down, down);
  publish(2, 2);
  selection.reader.indexRevision++;
  p.press("\r");
  expect(targets).toEqual([]);
  expect(p.text()).toContain("Update 2.2");
  p.press("\r");
  expect(targets).toEqual([{ kind: "work", reportId: "report-2", workId: "work-2" }]);
  await p.close();
});

it("discards an input when the binding changes to the same selected ID", async () => {
  const first = fixture(), second = fixture();
  first.publish(1, 2, "Proof", "Ship", { work: { 1: { state: "paused" } } });
  second.publish(1, 2, "Proof", "Ship", { work: { 1: { state: "paused" } } });
  const targets: StatusTarget[] = [];
  second.selection.navigate = target => { targets.push(target); };
  let current = first.selection, armed = false, calls = 0;
  const p = panel(() => {
    if (armed && ++calls === 2) current = second.selection;
    return current;
  });
  expect(p.text()).toContain("Task 2");
  armed = true;
  p.press("\r");
  expect(targets).toEqual([]);
  await p.close();
});

it("does not read or repaint for an unhandled key", async () => {
  const { db, selection, publish } = fixture();
  publish(1);
  const p = panel(() => selection);
  expect(p.press("b")).toContain("No current blockers");
  const prepare = vi.spyOn(db, "prepare");
  onTestFinished(() => prepare.mockRestore());
  const renders = p.renders();
  p.press("\r");
  expect(prepare).not.toHaveBeenCalled();
  expect(p.renders()).toBe(renders);
  p.press(esc);
  await p.close();
});

it("rejects an empty reader identity and hides unavailable actions", async () => {
  const { selection, publish } = fixture();
  publish(1);
  selection.reader.readerId = "";
  const p = panel(() => selection);
  expect(p.text()).toContain("Status unavailable");
  selection.reader.readerId = "viewer";
  expect(p.press("\r", down)).not.toMatch(/current PRs|Enter open/);
  expect(p.text()).toContain("Update 1.1");
  await p.close();
});

it("does not repaint an old report after revocation, even before a refresh signal", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let authorized = true;
  const p = panel(() => authorized ? selection : undefined);
  expect(p.text()).toContain("Release 1");
  authorized = false;
  expect(p.text()).not.toMatch(/Release|Update|River/);
  await p.close();
});

it("keeps all tracked PRs reachable and retains the selection when tracking changes", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let version = 1;
  selection.pullRequests = () => Array.from({ length: 20 }, (_, i) => ({
    label: `#${i + 1}`, title: `Title ${i + 1} v${version}`, url: "https://example.org/pr", draft: false,
  }));
  const p = panel(() => selection);
  p.terminal.rows = 12;
  expect(p.press("p")).toContain("Title 1 v1");
  expect(p.press(...Array(19).fill(down))).toContain("Title 20 v1");
  version = 2;
  p.refresh();
  expect(p.text()).toContain("Title 20 v2");
  expect(p.text()).not.toContain("page");
  expect(p.press("\x1b[A")).toContain("Title 19 v2");
  p.press(esc);
  await p.close();
});

it("retains PR scroll on a transient read failure and retries", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let fail = false;
  selection.pullRequests = () => {
    if (fail) { fail = false; throw new Error("Temporary native read failure"); }
    return [{ label: "#1", title: `Start ${"details ".repeat(32)}End`, url: "https://example.org/pr", draft: false }];
  };
  const p = panel(() => selection);
  p.terminal.rows = 7; p.terminal.columns = 44;
  expect(p.press("p")).toContain("Start");
  const scrolled = p.press(...Array(5).fill("\x1b[6~"));
  expect(scrolled).toContain("End");
  fail = true;
  expect(p.refresh()).toBe(false);
  expect(p.text()).toBe(scrolled);
  p.refresh();
  expect(p.text()).toBe(scrolled);
  p.press(esc);
  await p.close();
});

it("keeps retained reports reachable and selected as new reports arrive", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let newest = 12;
  selection.retained = () => Array.from({ length: newest }, (_, i) => ({
    id: `v${newest - i}`, at: Date.parse("2026-01-01T12:00:00Z"), lines: [`Kept report ${newest - i}`],
  }));
  const p = panel(() => selection);
  p.terminal.rows = 12;
  expect(p.press("l")).toContain("Kept report 12");
  expect(p.press(...Array(11).fill(down))).toContain("Kept report 1");
  newest++;
  p.refresh();
  expect(p.text()).toContain("Kept report 1");
  expect(p.text()).not.toContain("page");
  expect(p.press("\x1b[A")).toContain("Kept report 2");
  p.press(esc);
  await p.close();
});

it("clears the view when access is retired during a retained report read", async () => {
  const { selection, publish } = fixture();
  publish(1);
  let allowed = true;
  selection.assertCurrent = () => { if (!allowed) throw new Error("retired"); };
  selection.retained = () => { allowed = false; return [{ id: "v1", at: 1, lines: ["Private retained report"] }]; };
  const p = panel(() => allowed ? selection : undefined);
  expect(p.text()).toContain("Release 1");
  expect(p.press("l")).toContain("Status unavailable");
  expect(p.text()).not.toMatch(/Release 1|Private retained report/);
  await p.close();
});

it("keeps the report accessible if the separate current PR page fails", async () => {
  const { selection, publish } = fixture();
  publish(1);
  selection.pullRequests = () => { throw new Error("private failure"); };
  const p = panel(() => selection);
  expect(p.text()).toContain("Release 1");
  const renders = p.renders();
  expect(p.press("p")).toContain("Release 1");
  expect(p.renders()).toBe(renders);
  expect(p.text()).not.toContain("private");
  await p.close();
});

it("removes overview emphasis but preserves section text", async () => {
  const { selection, publish } = fixture();
  publish(1, 1, "Proof", "Ship", { overview: "**Release is ready.** Work continues.",
    work: { 1: { text: "**Checks passed.** Deploy follows." } } });
  const p = panel(() => selection);
  expect(p.text()).toContain("Release is ready.");
  expect(p.text()).toContain("Checks passed.");
  expect(p.text()).not.toContain("**Release");
  expect(p.text()).toContain("**Checks passed.");
  await p.close();
});

it("places the table between the saved overview and details without changing evidence selection", async () => {
  const { db, selection, publish, id } = fixture();
  publish(1, 6, "Proof", "Ship 界面\u001b[31m\u202e");
  publish(2);
  commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "edit", reason: "Changed",
    goal: "Live goal", next: "Live next" });
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  selection.table = true;
  const p = panel(() => selection);
  expect(p.press("h")).not.toContain("Workstream");
  const wide = p.press(down, "\r");
  expect(wide).toMatch(/Older report, facts have changed since[\s\S]*Release 1[\s\S]*Workstream +State +Next action\s+Ship 界面 +Ongoing +Verify[\s\S]*Task 6 +Ongoing +Verify\s+IN PROGRESS +6\s+▌ ● Ship 界面/);
  expect(wide).not.toMatch(/Live goal|Live next|\u202e/);
  const [header, first, second] = wide.split("\n").filter(line => /Workstream|Ongoing/.test(line));
  for (const row of [first, second]) {
    expect(visibleWidth(row.slice(0, row.indexOf("Ongoing")))).toBe(header.indexOf("State"));
    expect(visibleWidth(row.slice(0, row.indexOf("Verify")))).toBe(header.indexOf("Next action"));
  }
  expect(p.text(32)).toMatch(/Workstream: Ship 界面\s+State: Ongoing\s+Next action: Verify/);
  expect(p.press("v")).toContain("0 Proof");
  p.press("\r", esc, "\r");
  expect(targets).toEqual([{ kind: "reference", reportId: "report-1", workId: id, referenceId: "ref-0" },
    { kind: "work", reportId: "report-1", workId: id }]);
  selection.table = false;
  p.refresh();
  expect(p.text()).not.toContain("Workstream");
  expect(p.text()).toContain("Update 1.1");
  p.press(esc, esc);
  await p.close();
});

it("shows a split section in the table once and keeps its final evidence reachable", async () => {
  const { selection, publish } = fixture();
  publish(1, 2, "界".repeat(380));
  selection.table = true;
  const p = panel(() => selection);
  const briefing = p.text();
  expect([...briefing.matchAll(/Ship +Ongoing +Verify/g)]).toHaveLength(1);
  expect(briefing).toContain("Update 1.1");
  expect(briefing).not.toContain("Continue");
  expect(p.press("v")).toContain("0 界");
  p.press(esc);
  await p.close();
});

it("does not invent table rows for missing, incomplete or overview-only reports", async () => {
  const { selection, publish } = fixture();
  selection.table = true;
  const p = panel(() => selection);
  expect(p.text()).toContain("No published report");
  selection.reader.incomplete = true;
  p.refresh();
  expect(p.text()).toContain("Report unavailable");
  expect(p.text()).not.toContain("Workstream");
  selection.reader.incomplete = false;
  publish(1, 0);
  p.refresh();
  expect(p.text()).toContain("Release 1");
  expect(p.text()).not.toMatch(/Workstream|No published report|unavailable/);
  await p.close();
});


it.each([9, 12])("counts stored paused parts and sections for old and new reports (stored %i)", async stored => {
  const { publish, selection } = fixture();
  const work: Record<number, Record<string, string>> = {
    1: { state: "paused" }, 2: { state: "paused" }, 75: { state: "paused", goal: "Later paused work" },
  };
  for (let i = 3; i <= 11; i++) work[i] = { kind: "paused" };
  publish(1, 75, "Proof", "First paused work", { pausedCount: stored, work });
  const p = panel(() => selection);
  p.terminal.rows = 260;
  const first = p.text();
  expect(first).toContain("12 paused");
  expect(first).toContain("9 unchanged pauses");
  expect(first).toContain("First paused work");
  expect(first).not.toContain("Later paused work");
  const later = p.press(right);
  expect(later).toContain("Later paused work");
  expect(later).toContain("12 paused");
  expect(later).not.toContain("unchanged pause");
  publish(2, 0);
  p.refresh();
  const earlier = p.press("h", down, "\r");
  expect(earlier).toContain("12 paused");
  expect(earlier).toContain("9 unchanged pauses");
  p.press(esc, esc);
  await p.close();
});

it("collapses an earlier publication's abandoned sections below live work without hiding live rows or making empty pages", async () => {
  const { publish, selection } = fixture();
  const abandoned = Object.fromEntries(Array.from({ length: 195 }, (_, i) => [i + 2, { state: "abandoned", goal: "Old abandoned work" }]));
  publish(1, 197, "Proof", "First live item", { work: { ...abandoned, 197: { goal: "Last live item" } } });
  publish(2);
  selection.table = true;
  const theme = accentFixtureTheme();
  const p = panel(() => selection, theme);
  expect(p.text()).not.toContain("closed item");
  const earlier = p.press("h", down, "\r");
  expect(earlier).toMatch(/First live item[\s\S]*Last live item[\s\S]*195 closed items/);
  expect(earlier.match(/closed items/g)).toHaveLength(1);
  expect(earlier).not.toMatch(/Old abandoned work|Abandoned|→ page|195 abandoned|Update 1\.2\b/);
  expect(p.render().join("\n")).toContain(theme.fg("muted", "195 closed items"));
  p.press(esc, esc);
  await p.close();
});

it("counts the whole report on each page, including earlier reports", async () => {
  const { selection, publish } = fixture();
  const work: Record<number, Record<string, string>> = {
    1: { state: "blocked" }, 2: { state: "next" }, 3: { state: "delivered" },
    4: { state: "paused" }, 5: { kind: "paused" }, 6: { state: "abandoned" },
  };
  for (let i = 62; i <= 68; i++) work[i] = { state: "blocked" };
  publish(1, 75, "Proof", "Ship", { pausedCount: 1, work });
  const p = panel(() => selection);
  p.terminal.rows = 260;
  p.terminal.columns = 130;
  const counts = (text: string) => {
    for (const count of ["8 blocked", "62 ongoing", "1 next", "1 delivered", "2 paused"]) expect(text).toContain(count);
  };
  counts(p.text());
  counts(p.press(right));
  p.press(left);
  publish(2, 0);
  p.refresh();
  counts(p.press("h", down, "\r"));
  counts(p.press(right));
  p.press(left, esc, esc);
  await p.close();
});

it("keeps page directions visible at 40 columns alongside scrolling and refresh", async () => {
  const { selection, publish } = fixture();
  publish(1, 125);
  selection.navigate = () => {};
  selection.refresh = { progress: () => ({ kind: "idle" }), subscribe: () => () => {}, request: () => undefined };
  selection.pullRequests = () => [];
  selection.retained = () => [];
  const p = panel(() => selection);
  p.terminal.columns = 40;
  p.terminal.rows = 24;
  expect(p.text()).toContain("→ page");
  expect(p.text()).toContain("PgDn more");
  expect(p.press(right)).toContain("←→ page");
  expect(p.press(right)).toContain("← page");
  await p.close();
});

it("does not anchor a refreshed report to an unchanged pause without a row", async () => {
  const { selection, publish } = fixture();
  publish(1, 72);
  const p = panel(() => selection);
  p.press(...Array(50).fill(down)); // Select work-51 on the first page.
  publish(2, 72, "Proof", "Earlier blocker", { work: {
    1: { state: "blocked" }, 51: { kind: "paused", state: "paused" },
  } });
  p.refresh();
  const first = p.press(...Array(60).fill("\x1b[A"));
  expect(first).toContain("Earlier blocker");
  expect(first).toContain("→ page");
  expect(first).not.toContain("← page");
  await p.close();
});

it("does not let counted pauses push live work off the first page", async () => {
  const { selection, publish } = fixture();
  const work: Record<number, Record<string, string>> = {};
  for (let i = 1; i <= 70; i++) work[i] = { kind: "paused", state: "paused" };
  work[71] = { goal: "New item" };
  work[72] = { goal: "New blocker", state: "blocked" };
  publish(1, 72, "Proof", "Ship", { pausedCount: 70, work });
  const p = panel(() => selection);
  const text = p.text();
  expect(text).toContain("70 unchanged pauses");
  expect(text.indexOf("New blocker")).toBeGreaterThan(0);
  expect(text.indexOf("New item")).toBeGreaterThan(text.indexOf("New blocker"));
  await p.close();
});

it("lays out the briefing with safe text, blocked work first, and only useful actions", async () => {
  const { publish, selection } = fixture();
  publish(1, 7, "Proof", "Ship", {
    pausedCount: 2, unresolved: 0,
    overview: "We tested 6.1, e.g. Release notes in index.ts were checked. Keep the extra note.",
    work: {
      1: { state: "next" },
      2: { state: "paused", resumeWhen: "After release" },
      4: { state: "delivered", outcome: "Finished cleanly" },
      5: { state: "blocked", text: "Checked once. Await editor. Verify.", blocker: "Await editor" },
      6: { state: "abandoned", outcome: "Closed" },
      7: { kind: "paused", state: "paused" },
    },
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:44:00Z"));
  selection.navigate = () => {};
  const theme = accentFixtureTheme();
  const p = panel(() => selection, theme);
  const rows = p.text(130).split("\n");
  expect(rows.find(line => line.includes("Status"))).toMatch(/Status +44 minutes ago/);
  expect(p.render(130).join("\n")).toContain(theme.bold("We tested 6.1, e.g. Release notes in index.ts were checked."));
  expect(rows).toContainEqual(expect.stringMatching(/^  Keep the extra note\. *$/));
  expect(rows).toContainEqual(expect.stringMatching(/▲ 1 blocked +● 1 ongoing +○ 1 next.*■ 2 paused/));
  const glyphs = rows.filter(line => /(?:Task [23456]|Ship)/.test(line));
  expect(glyphs.map(line => line.trim().split(/ {2,}/)[0])).toEqual(["▌ ▲ Task 5", "● Task 3", "○ Ship", "✓ Task 4", "■ Task 2"]);
  const rendered = rows.join("\n");
  expect(rendered.match(/Await editor/g)).toHaveLength(1);
  expect(rendered).toMatch(/Checked once\.\s+▌ +Blocked by +Await editor\.\s+▌ +Next +Verify/);
  expect(rendered).not.toMatch(/Outcome +Finished cleanly/);
  expect(rendered).toContain("1 unchanged pause");
  expect(rendered).toContain("1 closed item");
  expect(rendered).not.toMatch(/After release|Update 1.2|Parent|River|unresolved|to review|Task 7|v links|p PRs|l earlier reports/);
  expect(rendered).toContain("Enter open in Ledger");
  expect(p.press(down, down, down)).toMatch(/Outcome +Finished cleanly/);
  p.press("\x1b[A");
  expect(p.text()).toContain("v links");
  expect(p.text()).toContain("6 links");
  p.press(down, down);
  expect(p.text()).toMatch(/■ Task 2\s+▌ +Update 1\.2\s+▌ +Resumes when +After release/);
  await p.close();
});

it("shows the resume date of an unselected pause that is due", async () => {
  const { publish, selection } = fixture();
  publish(1, 2, "Proof", "Ship", { unresolved: 0, pausedCount: 1,
    work: { 2: { state: "paused", resumeWhen: "2000-01-01" } } });
  const p = panel(() => selection);
  expect(p.text(130)).toMatch(/Resumes when +2000-01-01/);
  await p.close();
});

it("keeps literal asterisks in stored section text", async () => {
  const { publish, selection } = fixture();
  publish(1, 1, "Proof", "Ship", { unresolved: 0, overview: "**Summary** is ready.",
    work: { 1: { text: "Checked packages/**/src and 2**10 calls." } } });
  const p = panel(() => selection);
  expect(p.text(130)).toContain("Checked packages/**/src and 2**10 calls.");
  expect(p.text(130)).toContain("Summary is ready.");
  await p.close();
});

it("shows why blocked work has stopped once and keeps the progress note of older reports", async () => {
  const { publish, selection } = fixture();
  publish(1, 2, "Proof", "New blocker", { unresolved: 0, work: {
    1: { state: "blocked", text: "Key expired. Waiting for a new key.", blocker: "Key expired", waitingFor: "a new key" },
    2: { state: "blocked", text: "Checked again.", blocker: "Approval missing.", waitingFor: "the editor" },
  } });
  const p = panel(() => selection);
  p.terminal.rows = 50;
  const text = p.text(130);
  for (const fact of ["Key expired", "a new key"]) expect(text.split(fact)).toHaveLength(2);
  expect(text).not.toMatch(/Approval missing|the editor|Checked again/);
  const second = p.press(down);
  for (const fact of ["Approval missing", "the editor", "Checked again"]) expect(second.split(fact)).toHaveLength(2);
  expect(second).not.toMatch(/Key expired|a new key/);
  await p.close();
});

it("does not repeat a truncated blocker excerpt beside the full raw fields", async () => {
  const { publish, selection } = fixture();
  publish(1, 1, "Proof", "Ship", { unresolved: 0, work: { 1: {
    state: "blocked", text: "Access expired. Waiting for A replacement access…", blocker: "Access expired.",
    waitingFor: "A replacement access token from the vendor",
  } } });
  const p = panel(() => selection);
  const text = p.text(130);
  expect(text.split("Access expired")).toHaveLength(2);
  expect(text.split("A replacement access")).toHaveLength(2);
  expect(text).toContain("token from the vendor");
  await p.close();
});

it("shows a delivered outcome once when the section repeats its excerpt", async () => {
  const { publish, selection } = fixture();
  publish(1, 1, "Proof", "Ship", { unresolved: 0, work: { 1: {
    state: "delivered", text: "Installed on all machines. Sessions restored.",
    outcome: "Installed on all machines. Sessions restored. The deployment passed.",
  } } });
  const p = panel(() => selection);
  const text = p.text(130);
  expect(text.match(/Installed on all machines/g)).toHaveLength(1);
  expect(text).toContain("The deployment passed.");
  await p.close();
});

it("shows only true warnings and dates retained reports without displaying their stored keys", async () => {
  const { selection, publish } = fixture();
  publish(1, 0);
  publish(2, 0, "Proof", "Ship", { unresolved: 0, corrects: "report-1" });
  selection.reader.incomplete = true;
  selection.retained = () => [{ id: "v99", at: Date.parse("2026-01-01T12:00:00Z"),
    lines: ["Retained headline", "now: Saved fact"] }];
  const theme = accentFixtureTheme();
  const p = panel(() => selection, theme);
  expect(p.text()).toMatch(/incomplete.*corrected/);
  expect(p.render().join("\n")).toContain(theme.fg("warning", "incomplete"));
  expect(p.text()).not.toMatch(/report-1|Older report, facts have changed since|unresolved|to review/);
  expect(p.press("l")).toMatch(/Jan 1, \d\d:\d\d[\s\S]*Retained headline[\s\S]*Saved fact/);
  expect(p.text()).not.toMatch(/v99|2026-01-01T/);
  p.press(esc);
  await p.close();
});

it("fills selected rows with the real background and fits the viewport in both dimensions", async () => {
  const { selection, publish } = fixture();
  const goal = "Keep the long goal intact despite a tight pane and a visible evidence count";
  publish(1, 2, "Proof", goal, { work: { 2: { goal: "Unselected heading far too long to fit without cutting at a word" } } });
  const theme = accentFixtureTheme();
  const p = panel(() => selection, theme);
  const [before, after] = theme.bg("selectedBg", "CHECK").split("CHECK");
  for (const height of [12, 24, 44]) {
    p.terminal.rows = height;
    for (const width of [40, 58, 78, 130]) {
      const rows = p.render(width);
      const selected = rows.filter(line => stripTerminalSequences(line).startsWith("▌"));
      expect(selected.length).toBeGreaterThan(0);
      for (const line of selected) {
        expect(visibleWidth(line)).toBe(width);
        expect(line.startsWith(before)).toBe(true);
        expect(line.endsWith(after)).toBe(true);
        expect(line.slice(before.length, -after.length)).not.toMatch(/\x1b\[(?:0|49)m/);
      }
      const text = p.text(width);
      const footer = text.split("\n").filter(line => /Esc close|↑↓ move|v links|h history|b blockers/.test(line));
      expect(footer.length).toBeLessThanOrEqual(2);
      expect(footer.join(" ")).toContain("Esc close");
    }
  }
  expect(p.text(40)).toMatch(/Unselected heading far too long…/);
  expect(p.text(40).replace(/6 links|[▌○●]|\s+/g, " ").replace(/ +/g, " ")).toContain(goal);
  await p.close();
});

it("opens long summaries at the top and offers PgDn only while more is below", async () => {
  const { selection, publish } = fixture();
  publish(1, 1, "Proof", "Ship", { overview: `Summary begins here. ${"More summary words for a long report. ".repeat(30)}Summary ends here.`, unresolved: 0 });
  const p = panel(() => selection);
  p.terminal.columns = 40; p.terminal.rows = 24;
  const opened = p.text();
  expect(opened).toContain("Summary begins here.");
  expect(opened).toContain("PgDn more");
  expect(opened).not.toContain("Summary ends here.");
  expect(p.press("\x1b[6~")).not.toContain("Summary begins here.");
  const bottom = p.press(...Array(12).fill("\x1b[6~"));
  expect(bottom).toContain("Summary ends here.");
  expect(bottom).not.toContain("PgDn more");
  await p.close();
});

it("opens a small pane on the summary and returns to it from the first item", async () => {
  const { selection, publish } = fixture();
  publish(1, 4, "Proof", "Ship", {
    overview: `Summary starts here. ${"The release remains ready for its next careful review. ".repeat(7)}`,
    unresolved: 0,
    work: { 1: { text: `First detail. ${"extra words ".repeat(30)}Final detail.` } },
  });
  const p = panel(() => selection);
  p.terminal.columns = 40;
  p.terminal.rows = 24;
  const opened = p.text();
  const lines = opened.split("\n");
  const title = lines.findIndex(line => line.includes("Status"));
  expect(title).toBe(1);
  expect(lines.slice(title + 1).find(line => line.trim())).toContain("Summary starts here.");
  expect(opened).toMatch(/IN PROGRESS[\s\S]*Ship/);
  expect(opened).not.toContain("Final detail");
  expect(p.press("\x1b[6~")).toContain("Final detail");
  expect(p.press(down)).toMatch(/▌ ● Task 2\s+▌ +Update 1\.2/);
  expect(p.press("\x1b[A")).toBe(opened);
  p.terminal.rows = 12;
  expect(p.text().split("\n")[0]).toContain("Status");
  await p.close();
});

it("pages through a tall briefing and reveals the complete selected block when it fits", async () => {
  const { selection, publish } = fixture();
  publish(1, 4, "Proof", "Ship", { overview: "Release 1 is ready for one more check before it ships.",
    work: { 3: { text: `First detail. ${"extra words ".repeat(55)}Final detail.` } } });
  const p = panel(() => selection);
  p.terminal.rows = 12;
  p.terminal.columns = 40;
  expect(p.text()).toContain("Release 1 is ready");
  expect(p.text()).toContain("PgDn more");
  expect(p.press(down)).toMatch(/Task 2[\s\S]*Update 1.2[\s\S]*Next +Verify/);
  expect(p.press(down)).toMatch(/Task 3[\s\S]*First detail/);
  const paged = p.press("\x1b[6~");
  expect(paged).not.toMatch(/First detail|Task 3/);
  expect(p.press("\x1b[5~")).toContain("First detail");
  expect(p.press(down)).toMatch(/Task 4[\s\S]*Update 1.4[\s\S]*Next +Verify/);
  await p.close();
});
