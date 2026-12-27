import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { installLedgerDb } from "./fixtures/ledger-db";
import { scratchDbPath } from "@spider/db-core/testutil";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { bindAssignment, commitChange, readWork } from "@spider/ledger";
import { mountLedgerScreen, type LedgerSelection } from "../ledger/screen";
import { readLedgerBookmark, type Location } from "../ledger/screen-read";

function readLedgerScreen(selection: LedgerSelection, location: Location, focus?: string) {
  const result = readLedgerBookmark(selection, location, { selected: focus });
  if (!result) throw new Error("Ledger read unavailable");
  return result.page;
}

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
  installLedgerDb(db, "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'local'), ('other',1,'local')`);
  const selection: LedgerSelection = { db, ownerLabel: "River", staleReport: true,
    reader: { kind: "human", readerId: "viewer", project: owner.project, sessionId: owner.sessionId, indexRevision: 1 } };
  return { db, selection };
}

function panel(authorize: () => LedgerSelection | undefined, initialWork?: string) {
  let component!: Component;
  let refresh: (() => false | void) | undefined, minute: (() => void) | undefined;
  let closed = false, renders = 0;
  const terminal = { rows: 36, columns: 100 };
  const tui = { terminal, requestRender() { renders++; } } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const ui: Pick<ExtensionUIContext, "custom"> = {
    custom: (factory, options) => new Promise(resolve => {
      expect(options?.overlay).toBe(true);
      component = factory(tui, theme, {} as never, value => { closed = true; resolve(value); }) as Component;
    }),
  };
  const done = mountLedgerScreen(ui, { authorize, initialWork, subscribe(listener, repaint) {
    refresh = listener;
    minute = repaint;
    return () => { refresh = minute = undefined; };
  } });
  const text = (width = terminal.columns) => {
    const lines = component.render(width);
    expect(lines.length).toBeLessThanOrEqual(terminal.rows);
    expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
    return stripTerminalSequences(lines.join("\n"));
  };
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput?.(key); return text(); };
  return { press, text, terminal, renders: () => renders, refresh: () => refresh?.(), minute: () => minute?.(), async close() {
    press(esc);
    expect(closed).toBe(true);
    await done;
    expect(refresh).toBeUndefined();
  } };
}

it("projects only the selected page of a thousand work items", () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Seed"));
  commitChange(db, { ...owner, sessionId: "other" }, add("Other seed"));
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,revision,owner_revision,created_at,updated_at)
    SELECT 'item-'||i,'example','parent',i+1,'Item '||i,'item '||i,'Done',
      CASE WHEN i%7=0 THEN 'blocked' WHEN i%5=0 THEN 'ongoing' ELSE 'next' END,'Check',1,i+1,
      '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z' FROM n`);
  let projected = 0;
  db.raw.function("count_projection", (value: string) => { projected++; return value; });
  const prepare = db.prepare.bind(db);
  let pageQuery = "";
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("owner_revision AS position") && sql.includes("LIMIT 51")) pageQuery = sql;
    return prepare(sql.replace("coalesce((SELECT CASE WHEN e.phase=", "count_projection(coalesce((SELECT CASE WHEN e.phase=")
      .replace("), '') AS latest", "), '')) AS latest"));
  });
  onTestFinished(() => spy.mockRestore());
  const expected = db.raw.prepare(`SELECT id FROM ledger_work WHERE project=? AND session_id=?
    ORDER BY CASE state WHEN 'blocked' THEN 2 WHEN 'ongoing' THEN 1 ELSE 0 END DESC, owner_revision DESC, id DESC LIMIT 50`)
    .pluck().all(owner.project, owner.sessionId);
  const first = readLedgerBookmark(selection, { kind: "active" });
  if (!first || first.page.kind !== "active") throw Error("Wrong screen");
  expect(first.page.rows.map(row => row.id)).toEqual(expected);
  expect(projected).toBeLessThanOrEqual(51);
  const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${pageQuery}`).all({ ...owner, now: Date.now() }) as { detail: string }[];
  expect(plan.map(row => row.detail).join(" ")).toContain("ledger_history");
});

it("repaints cached ages on the minute without a data read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const { db, selection } = fixture();
  commitChange(db, owner, add("Age check"));
  const p = panel(() => selection);
  expect(p.text()).toContain("changed just now");
  const before = p.renders();
  const prepare = vi.spyOn(db, "prepare");
  onTestFinished(() => prepare.mockRestore());
  vi.setSystemTime(new Date("2026-01-01T12:01:00Z"));
  p.minute();
  expect(p.renders()).toBe(before + 1);
  expect(prepare).not.toHaveBeenCalled();
  expect(p.text()).toContain("changed 1 minute ago");
  expect(p.press("h")).toContain("1m ago");
  const inHistory = p.renders();
  prepare.mockClear();
  vi.setSystemTime(new Date("2026-01-01T12:02:00Z"));
  p.minute();
  expect(p.renders()).toBe(inHistory + 1);
  expect(prepare).not.toHaveBeenCalled();
  expect(p.text()).toContain("2m ago");
  p.press(esc);
  await p.close();
});

it("orders active work across fifty-item pages and returns to the preceding page", () => {
  const { db, selection } = fixture();
  const ids: string[] = [];
  for (let i = 1; i <= 55; i++) ids.push(commitChange(db, owner, add(`Page item ${i}`)).id);
  commitChange(db, owner, { op: "record", id: ids[0], expectedRevision: 1, operationId: "start-block-page", checkpoint: "Started" });
  commitChange(db, owner, { op: "block", id: ids[0], expectedRevision: 2, operationId: "block-page",
    reason: "Waiting", waitingFor: "Editor", next: "Ask" });
  commitChange(db, owner, { op: "record", id: ids[1], expectedRevision: 1, operationId: "start-page", checkpoint: "Started" });
  const first = readLedgerBookmark(selection, { kind: "active" });
  if (!first || first.page.kind !== "active" || !first.next) throw Error("Wrong screen");
  expect(first.page.rows).toHaveLength(50);
  expect(first.page.rows.slice(0, 3).map(row => row.goal)).toEqual(["Page item 1", "Page item 2", "Page item 55"]);
  expect(first.page.hasNext).toBe(true);
  const second = readLedgerBookmark(selection, { kind: "active" }, { anchor: first.next, direction: "next" });
  if (!second || second.page.kind !== "active" || !second.anchor) throw Error("Wrong screen");
  expect(second.page.rows.map(row => row.goal)).toEqual(["Page item 7", "Page item 6", "Page item 5", "Page item 4", "Page item 3"]);
  expect(second.page.hasPrevious).toBe(true);
  const back = readLedgerBookmark(selection, { kind: "active" }, { anchor: second.anchor, direction: "previous" });
  if (!back || back.page.kind !== "active") throw Error("Wrong screen");
  expect(back.page.rows.map(row => row.id)).toEqual(first.page.rows.map(row => row.id));
  const anchored = readLedgerScreen(selection, { kind: "active" }, ids[2]);
  if (anchored.kind !== "active") throw Error("Wrong screen");
  expect(anchored.rows[0]?.id).toBe(ids[2]);
  expect(anchored.hasPrevious).toBe(true);
});

it("returns to a fresh root when the activation changes on a later page", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 51; i++) commitChange(db, owner, add(`Binding item ${i}.`));
  let authority = "first-binding";
  const p = panel(() => ({ ...selection, reader: { ...selection.reader, cursorAuthority: authority } }));
  expect(p.press(right, "\r")).toContain("Verified Binding item 1.");
  authority = "other-binding";
  p.refresh();
  expect(p.text()).toContain("Binding item 51.");
  expect(p.text()).not.toContain("Verified Binding item 1.");
  await p.close();
});

it("counts clipped work across the full list, including other pages", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 55; i++) commitChange(db, owner, add(`Paged item ${i}`));
  const p = panel(() => selection);
  expect(p.text()).toContain("↓ 42 more");
  const next = p.press(right);
  expect(next).toContain("↑ 50 more");
  expect(next).toContain("Paged item 5");
  expect(p.press(left)).toContain("↓ 42 more");
  await p.close();
});

it.each(["blocked", "paused", "delivered"] as const)("shows the full stored checkpoint in %s work details", async state => {
  const { db, selection } = fixture();
  const work = commitChange(db, owner, add(`Checkpoint ${state}`));
  const checkpoint = `Checkpoint begins. ${"verified progress ".repeat(75)}CHECKPOINT-END.`;
  commitChange(db, owner, { op: "record", id: work.id, expectedRevision: 1, operationId: "checkpoint", checkpoint });
  if (state === "blocked") commitChange(db, owner, { op: "block", id: work.id, expectedRevision: 2, operationId: "block",
    reason: "Waiting for approval", waitingFor: "Owner", next: "Ask" });
  if (state === "paused") commitChange(db, owner, { op: "pause", id: work.id, expectedRevision: 2, operationId: "pause",
    reason: "Waiting for capacity", resumeWhen: "Capacity returns" });
  if (state === "delivered") commitChange(db, owner, { op: "deliver", id: work.id, expectedRevision: 2, operationId: "deliver",
    outcome: "Released", verification: { kind: "check", destination: "fixture:check", label: "Verified" } });
  const p = panel(() => selection, work.id);
  expect(p.text()).toContain("Checkpoint begins.");
  expect(p.press(...Array(20).fill("\x1b[6~"))).toContain("CHECKPOINT-END.");
  p.press(esc);
  await p.close();
});

it("shows every permitted step in selected detail and full view", async () => {
  const { db, selection } = fixture();
  const goal = `A goal ${"long ".repeat(45)}end`;
  const next = `A next action ${"long ".repeat(45)}end`;
  const doneWhen = `Done when ${"long ".repeat(45)}end`;
  const created = commitChange(db, owner, { ...add(goal), next, doneWhen,
    steps: Array.from({ length: 100 }, (_, i) => `Step ${i + 1}`),
    references: [{ kind: "file", label: "private", destination: "/private/secret" }] });
  const steps = readWork(db, owner, created.id).steps;
  commitChange(db, owner, { op: "record", id: created.id, expectedRevision: 1, operationId: "progress",
    checkpoint: "Progress recorded", dispositions: [{ stepId: steps[0].id, disposition: "completed", result: "Done" },
      { stepId: steps[1].id, disposition: "removed", reason: "No longer needed" }] });
  commitChange(db, owner, add("Another item"));
  const page = readLedgerScreen(selection, { kind: "active" }, created.id);
  if (page.kind !== "active") throw Error("Wrong screen");
  const row = page.rows.find(item => item.id === created.id)!;
  expect(row).toMatchObject({ goal, next, displayNumber: 1, progress: { done: 1, total: 99 } });
  expect(typeof row.changedAt).toBe("number");
  expect(page.selected).toMatchObject({ work: { id: created.id, goal, next }, completion: doneWhen, linkCount: 1 });
  expect(page.selected?.steps).toHaveLength(99);
  expect(page.selected?.steps[0]).toMatchObject({ text: "Step 1", done: true });
  expect(page.selected?.steps.at(-1)).toMatchObject({ text: "Step 100", done: false });
  expect(page.selected?.steps.some(step => step.text === "Step 2")).toBe(false);
  expect(JSON.stringify(page.selected)).not.toContain("/private/secret");
  const p = panel(() => selection, created.id);
  expect(p.text()).toContain("Steps  1 of 99");
  expect(p.press(...Array(120).fill("\x1b[6~"))).toContain("Step 100");
  p.press(esc);
  await p.close();
});

it("blanks the screen when authorization is revoked after a focus read", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Private first"));
  commitChange(db, owner, add("Private second"));
  let armed = false;
  let checks = 0;
  const p = panel(() => ({ ...selection, assertCurrent() {
    if (armed && ++checks === 2) throw Error("Revoked during read");
  } }));
  expect(p.text()).toContain("Private second");
  armed = true;
  const after = p.press(down);
  expect(checks).toBe(2);
  expect(after).toContain("Ledger unavailable");
  expect(after).not.toContain("Private");
  await p.close();
});

it("retries the initial detail after its first data read fails", async () => {
  const { db, selection } = fixture();
  const initial = commitChange(db, owner, add("Initial retry"));
  commitChange(db, owner, add("Root neighbor"));
  let fail = true;
  const p = panel(() => ({ ...selection, get staleReport() {
    if (fail) { fail = false; throw Error("One data read failed"); }
    return selection.staleReport;
  } }), initial.id);
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.press("\r")).toContain("Verified Initial retry");
  expect(p.text()).not.toContain("Root neighbor");
  expect(p.press(esc)).toContain("Root neighbor");
  await p.close();
});

it("opens initialWork in full view and returns to the active list", async () => {
  const { db, selection } = fixture();
  const initial = commitChange(db, owner, add("Chosen"));
  commitChange(db, owner, add("Newer"));
  const p = panel(() => selection, initial.id);
  expect(p.text()).toContain("Verified Chosen");
  expect(p.text()).not.toContain("L2");
  expect(p.press(esc)).toContain("Newer");
  await p.close();
});

it("pages history and links forward and back without exposing cursors", async () => {
  const { db, selection } = fixture();
  const created = commitChange(db, owner, add("Paged work"));
  for (let i = 1; i <= 8; i++) commitChange(db, owner, { op: "record", id: created.id,
    expectedRevision: i, operationId: `record-${i}`, checkpoint: `Checkpoint ${i}`,
    references: [{ kind: "check", label: `Proof ${i}`, destination: `https://example.org/${i}` }] });
  const p = panel(() => selection);
  const historyFirst = p.press("h");
  expect(historyFirst).toContain("Checkpoint 8");
  expect(historyFirst).not.toContain("Checkpoint 2");
  const historyNext = p.press(right);
  expect(historyNext).toContain("Checkpoint 2");
  expect(historyNext).not.toContain("Checkpoint 8");
  expect(p.press(left)).toContain("Checkpoint 8");
  const first = p.press(esc, "v");
  const second = p.press(right);
  for (let i = 1; i <= 8; i++) {
    expect([first, second].filter(output => output.includes(`Proof ${i}`))).toHaveLength(1);
  }
  expect(p.press(left)).toBe(first);
  expect(first + second).not.toMatch(/work:|cursor/i);
  p.press(esc);
  await p.close();
});

it("wraps the full long public link without exposing a private destination", async () => {
  const { db, selection } = fixture();
  const url = `https://example.org/${"long-path/".repeat(20)}finish`;
  const oversized = `https://example.org/${"x".repeat(2001)}`;
  const created = commitChange(db, owner, { ...add("Long links"), references: [
    { kind: "check", label: "Public link", destination: url },
    { kind: "file", label: "Private link", destination: "/private/secret-receipt" },
    { kind: "check", label: "Oversized link", destination: oversized },
  ] });
  const evidence = readLedgerScreen(selection, { kind: "evidence", id: created.id });
  if (evidence.kind !== "evidence") throw Error("Wrong screen");
  expect(evidence.rows.find(row => row.label === "Public link")?.reference).toBe(url);
  expect(evidence.rows.find(row => row.label === "Oversized link")?.reference).toBeUndefined();
  const p = panel(() => selection);
  const output = p.press("v");
  expect(output.replace(/\s/g, "")).toContain(url);
  expect(output).not.toContain("/private/secret-receipt");
  p.press(esc);
  await p.close();
});

it("retains selection across reordering and returns from details", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 6; i++) commitChange(db, owner, add(`Widget ${i}`));
  commitChange(db, { ...owner, sessionId: "other" }, add("Foreign"));
  const p = panel(() => selection);
  expect(p.text()).toContain("Active 6");
  expect(p.text().split("───")[0].match(/Widget [1-6]/g)).toHaveLength(6);
  expect(p.text()).not.toContain("Foreign");
  p.press(down);
  commitChange(db, owner, add("Newer"));
  p.refresh();
  expect(p.text()).toContain("Active 7");
  expect(p.press("\r")).toContain("Verified Widget 5");
  expect(p.press(esc, "\r")).toContain("Verified Widget 5");
  p.press(esc);
  await p.close();
});

it("keeps due pauses and both kinds of ended work separate without changing work", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, add("Freeze"));
  commitChange(db, owner, { op: "pause", id, operationId: "pause", expectedRevision: 1, reason: "Window", resumeWhen: "2001-01-01T00:00:00Z" });
  const old = commitChange(db, owner, add("Old"));
  commitChange(db, owner, { op: "abandon", id: old.id, operationId: "stop", expectedRevision: 1, reason: "Replaced" });
  const sent = commitChange(db, owner, add("Sent"));
  commitChange(db, owner, { op: "record", id: sent.id, operationId: "start", expectedRevision: 1, checkpoint: "Ready" });
  commitChange(db, owner, { op: "deliver", id: sent.id, operationId: "finish", expectedRevision: 2, outcome: "Published",
    verification: { kind: "check", label: "Verified", destination: "receipt" } });
  const changes = () => db.prepare("SELECT total_changes() AS count").get();
  const before = changes();
  const p = panel(() => selection);
  for (const label of ["Active 0", "Paused 1", "Ended 2", "1 due", "report is out of date"]) expect(p.text()).toContain(label);
  expect(p.text()).not.toMatch(/Freeze|Replaced|Published/);
  expect(p.press("p")).toContain("Resumes when");
  expect(p.text()).toContain("Window");
  expect(p.text()).not.toContain("2001-01-01T00:00:00Z");
  expect(p.press("e")).toContain("Published");
  expect(p.press(down)).toContain("Replaced");
  p.press("a");
  await p.close();
  expect(changes()).toEqual(before);
});

it("shows live assignments, blockers and bounded historical evidence without opening destinations", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, { ...add("Ship"), steps: ["Confirm receipt"],
    references: [{ kind: "check", label: "Canary", destination: "https://example.org/v1" }] });
  db.exec(`INSERT INTO runs(id,session_id,agent,name,status,origin_machine) VALUES ('run','parent','worker','Scout','queued','local')`);
  const stepId = readWork(db, owner, id).steps[0].id;
  bindAssignment(db, owner, { runId: "run", stageId: "single", target: { id, stepId, expectedRevision: 1 } });
  commitChange(db, owner, { op: "record", id, expectedRevision: 2, operationId: "start", checkpoint: "Canary passed" });
  commitChange(db, owner, { op: "block", id, expectedRevision: 3, operationId: "wait", reason: "No approval", waitingFor: "Editor", next: "Ask" });
  const p = panel(() => selection);
  expect(p.text()).toContain("No approval");
  const detail = p.press("\r");
  for (const label of ["Verified Ship", "Scout", "Editor", "1 link", "Confirm receipt"]) expect(detail).toContain(label);
  expect(p.press("v")).toContain("https://example.org/v1");
  expect(p.text()).toContain("Canary");
  expect(p.press(esc, "h")).toContain("Canary passed");
  p.press(esc, esc);
  await p.close();
});

it("marks incomplete reads, scrolls a narrow view and clears the overlay on revocation", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Long " + "word ".repeat(80)));
  let allowed = true;
  const p = panel(() => allowed ? { ...selection, reader: { ...selection.reader, incomplete: true } } : undefined);
  expect(p.text()).toMatch(/incomplete/i);
  p.terminal.rows = 12;
  p.terminal.columns = 25;
  expect(p.text()).not.toContain("Done when");
  const first = p.press("\r");
  p.press("\x1b[6~");
  expect(p.text()).not.toBe(first);
  allowed = false;
  p.refresh();
  expect(p.text()).not.toMatch(/River|Long|word/);
  await p.close();
});

it("returns to the same work after its page cursor expires in details", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 51; i++) commitChange(db, owner, add(`Item ${i}.`));
  const p = panel(() => selection);
  expect(p.press(right, "\r")).toContain("Verified Item 1.");
  commitChange(db, owner, add("Newest"));
  p.refresh();
  expect(p.press(esc, "\r")).toContain("Verified Item 1.");
  expect(p.press(esc, left)).toContain("Item 51.");
  expect(p.press(left)).toContain("Newest");
  await p.close();
});

it("scrolls long inline steps on a read-only store and hides private reference destinations", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, { ...add("Check"), steps: ["Start " + "x".repeat(2050) + " end", "Last"],
    references: [{ kind: "file", label: "Receipt", destination: "/private/receipt" }] });
  const replica = openDbReadOnly(db.raw.name);
  if (!replica) throw new Error("Missing replica");
  try {
    const p = panel(() => ({ ...selection, db: replica }));
    p.terminal.rows = 12;
    expect(p.press("\r")).toContain("Start");
    expect(p.text()).not.toContain("Last");
    for (let i = 0; i < 30; i++) p.press("\x1b[6~");
    expect(p.text()).toContain("Last");
    expect(p.press("v")).toContain("Receipt");
    expect(p.text()).not.toContain("/private/");
    p.press(esc, esc);
    await p.close();
  } finally { replica.close(); }
});

it("resets to the new authorized owner instead of replaying details", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Initial"));
  commitChange(db, { ...owner, sessionId: "other" }, add("Elsewhere"));
  let grant = selection;
  const p = panel(() => grant);
  expect(p.press("\r")).toContain("Verified Initial");
  grant = { ...selection, ownerLabel: "Lake", reader: { ...selection.reader, sessionId: "other" } };
  p.refresh();
  expect(p.text()).toContain("Elsewhere");
  expect(p.text()).not.toMatch(/River|Initial|Details/);
  await p.close();
});

it("retains a scrolled detail through an owner update", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, { ...add("Scrolling"),
    steps: Array.from({ length: 20 }, (_, i) => `Bookmark step ${i + 1}`) });
  const p = panel(() => selection);
  p.terminal.rows = 12;
  const start = p.press("\r");
  for (let i = 0; i < 10; i++) p.press("\x1b[6~");
  const before = p.text();
  expect(before).not.toBe(start);
  const anchor = before.match(/Bookmark step \d+/)?.[0];
  expect(anchor).toBeTruthy();
  commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "scroll-update", reason: "Update", next: "New action" });
  p.refresh();
  expect(p.text()).toContain(anchor);
  expect(p.press(esc, "\r")).toContain("Verified Scrolling");
  p.press(esc);
  await p.close();
});

it("shows a new first-page work item without moving the selection", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Selected first"));
  const p = panel(() => selection);
  expect(p.text()).toContain("Selected first");
  commitChange(db, owner, add("New first"));
  p.refresh();
  expect(p.text()).toContain("New first");
  expect(p.press("\r")).toContain("Verified Selected first");
  p.press(esc);
  await p.close();
});

it("retains page three and its selection when an owner inserts ahead", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 105; i++) commitChange(db, owner, add(`Bookmark item ${i}.`));
  const p = panel(() => selection);
  p.press(right, right, down, down);
  expect(p.text()).toContain("Bookmark item 5.");
  expect(p.text()).toContain("Bookmark item 3.");
  commitChange(db, owner, add("Inserted ahead"));
  p.refresh();
  expect(p.text()).toContain("Bookmark item 5.");
  expect(p.press("\r")).toContain("Verified Bookmark item 3.");
  expect(p.press(esc, left)).toContain("Bookmark item 55.");
  expect(p.press(left)).toContain("Bookmark item 105.");
  expect(p.press(left)).toContain("Inserted ahead");
  expect(p.press(right, right, right, "\r")).toContain("Verified Bookmark item 5.");
  p.press(esc);
  await p.close();
});

it("keeps the later page when its leading and selected work vanish", async () => {
  const { db, selection } = fixture();
  const ids = Array.from({ length: 55 }, (_, i) => commitChange(db, owner, add(`Gone anchor ${i + 1}.`)).id);
  const p = panel(() => selection);
  expect(p.press(right, down)).toContain("Verified Gone anchor 4.");
  for (const id of [ids[4], ids[3]]) {
    db.prepare("DELETE FROM ledger_events WHERE work_id=?").run(id);
    db.prepare("DELETE FROM ledger_work WHERE id=?").run(id);
  }
  p.refresh();
  expect(p.press("\r")).toContain("Verified Gone anchor 2.");
  expect(p.press(esc, left)).toContain("Gone anchor 55.");
  await p.close();
});

it("does not offer a next page without a boundary after work vanishes", async () => {
  const { db, selection } = fixture();
  const ids = Array.from({ length: 51 }, (_, i) => commitChange(db, owner, add(`Stale page ${i + 1}.`)).id);
  const p = panel(() => selection);
  db.prepare("DELETE FROM ledger_events WHERE work_id=?").run(ids[0]);
  db.prepare("DELETE FROM ledger_work WHERE id=?").run(ids[0]);
  const empty = p.press(right);
  expect(empty).toContain("No active items.");
  expect(p.press(right)).toContain("No active items.");
  await p.close();
});

it("does not offer an empty previous page after the bookmark moves to the head", async () => {
  const { db, selection } = fixture();
  const ids = Array.from({ length: 55 }, (_, i) => commitChange(db, owner, add(`Moved item ${i + 1}.`)).id);
  const p = panel(() => selection);
  expect(p.press(right)).toContain("Moved item 5.");
  commitChange(db, owner, { op: "record", id: ids[4], expectedRevision: 1, operationId: "move-bookmark", checkpoint: "Started" });
  p.refresh();
  expect(p.text()).toContain("Verified Moved item 5.");
  expect(p.press(left)).toContain("Verified Moved item 5.");
  expect(p.press("\r")).toContain("Verified Moved item 5.");
  p.press(esc);
  await p.close();
});

it("keeps later History and Links pages through updates and Back", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, add("Paged bookmark"));
  for (let i = 1; i <= 14; i++) commitChange(db, owner, { op: "record", id,
    expectedRevision: i, operationId: `bookmark-record-${i}`, checkpoint: `Bookmark checkpoint ${i}`,
    references: [{ kind: "check", label: `Bookmark proof ${i}`, destination: `https://example.org/${i}` }] });
  commitChange(db, { ...owner, sessionId: "other" }, { ...add("Foreign bookmark"),
    references: [{ kind: "check", label: "Foreign proof", destination: "https://example.org/foreign" }] });
  const p = panel(() => selection);
  p.press("h", right, right);
  const history = p.text();
  expect(history).toContain("Bookmark checkpoint 2");
  expect(history).not.toContain("Bookmark checkpoint 8");
  commitChange(db, owner, add("First update"));
  p.refresh();
  expect(p.text()).toContain("Bookmark checkpoint 2");
  expect(p.text()).not.toMatch(/Bookmark checkpoint 8|Foreign/);
  expect(p.press(left)).toContain("Bookmark checkpoint 8");
  expect(p.press(left)).toContain("Bookmark checkpoint 14");
  expect(p.press(right, right, esc, "v", right, right)).toContain("Bookmark proof");
  const links = p.text();
  const lastProof = links.match(/Bookmark proof \d+/)?.[0];
  expect(lastProof).toBeTruthy();
  expect(links).not.toContain("Foreign");
  commitChange(db, owner, add("Second update"));
  p.refresh();
  const exactProof = new RegExp(`${lastProof}(?!\\d)`);
  expect(p.text()).toMatch(exactProof);
  expect(p.text()).not.toContain("Foreign");
  expect(p.press(left)).not.toMatch(exactProof);
  expect(p.press(right, esc, "\r")).toContain("Verified Paged bookmark");
  p.press(esc);
  await p.close();
});

it("selects the nearest surviving row when the focused work leaves its filter", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Survivor A"));
  const selected = commitChange(db, owner, add("Leaving B"));
  commitChange(db, owner, add("Survivor C"));
  const p = panel(() => selection);
  expect(p.press(down)).toContain("Leaving B");
  commitChange(db, owner, { op: "pause", id: selected.id, expectedRevision: 1, operationId: "leave-filter", reason: "Wait", resumeWhen: "Later" });
  p.refresh();
  expect(p.text()).not.toContain("Leaving B");
  expect(p.press("\r")).toContain("Verified Survivor A");
  p.press(esc);
  await p.close();
});

it("checks the grant after a successful absent-work lookup", () => {
  const { selection } = fixture();
  let checks = 0;
  expect(() => readLedgerScreen({ ...selection, assertCurrent() {
    if (++checks === 2) throw Error("Revoked after absent lookup");
  } }, { kind: "details", id: "missing-work" })).toThrow("Revoked after absent lookup");
  expect(checks).toBe(2);
});

it("returns from vanished work to the nearest surviving row", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Remaining A"));
  const gone = commitChange(db, owner, add("Vanished B"));
  commitChange(db, owner, add("Remaining C"));
  const p = panel(() => selection);
  expect(p.press(down, "\r")).toContain("Verified Vanished B");
  db.prepare("DELETE FROM ledger_events WHERE work_id=?").run(gone.id);
  db.prepare("DELETE FROM ledger_work WHERE id=?").run(gone.id);
  p.refresh();
  expect(p.text()).not.toContain("Vanished B");
  expect(p.press("\r")).toContain("Verified Remaining A");
  p.press(esc);
  await p.close();
});

it("does not keep vanished detail if the return-list read fails", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Remaining work"));
  const gone = commitChange(db, owner, add("Gone during return"));
  let armed = false, reads = 0;
  const p = panel(() => ({ ...selection, get staleReport() {
    if (armed && ++reads === 2) { armed = false; throw Error("One data read failed"); }
    return selection.staleReport;
  } }));
  expect(p.press("\r")).toContain("Verified Gone during return");
  db.prepare("DELETE FROM ledger_events WHERE work_id=?").run(gone.id);
  db.prepare("DELETE FROM ledger_work WHERE id=?").run(gone.id);
  armed = true;
  expect(p.refresh()).toBe(false);
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.text()).not.toContain("Gone during return");
  p.refresh();
  expect(p.text()).toContain("Remaining work");
  expect(p.press("\r")).toContain("Verified Remaining work");
  p.press(esc);
  await p.close();
});

it("keeps the previous authorized view and retries a failed data read", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, add("Before retry"));
  let fail = false, faulted = false;
  const p = panel(() => ({ ...selection, get staleReport() {
    if (fail) { fail = false; faulted = true; throw Error("One data read failed"); }
    return selection.staleReport;
  } }));
  expect(p.text()).toContain("Before retry");
  commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "retry-update", reason: "Change", goal: "After retry" });
  fail = true;
  const renders = p.renders();
  expect(p.refresh()).toBe(false);
  expect(p.renders()).toBe(renders);
  expect(faulted).toBe(true);
  expect(p.text()).toContain("Before retry");
  expect(p.text()).not.toContain("After retry");
  p.refresh();
  expect(p.text()).toContain("After retry");
  expect(p.press("\r")).toContain("Verified Before retry");
  p.press(esc);
  await p.close();
});

it("blanks on a one-shot paint-time denial and never reuses initialWork", async () => {
  const { db, selection } = fixture();
  const initial = commitChange(db, owner, add("Private initial"));
  commitChange(db, owner, add("Fresh root"));
  let deny = false;
  const p = panel(() => ({ ...selection, assertCurrent() {
    if (deny) { deny = false; throw Error("Grant revoked"); }
  } }), initial.id);
  expect(p.text()).toContain("Verified Private initial");
  const renders = p.renders();
  deny = true;
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.renders()).toBe(renders);
  expect(p.text()).not.toContain("Private initial");
  expect(p.press("\r")).toContain("Fresh root");
  expect(p.text()).not.toContain("Verified Private initial");
  await p.close();
});

it("honors a page key after an owner update invalidates its cursor", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 55; i++) commitChange(db, owner, add(`Cursor item ${i}.`));
  const p = panel(() => selection);
  expect(p.text()).toContain("Cursor item 55.");
  commitChange(db, owner, add("Cursor update"));
  expect(p.press(right)).toContain("Cursor item 5.");
  expect(p.press("\r")).toContain("Verified Cursor item 5.");
  p.press(esc);
  await p.close();
});

it("requests an immediate blank when a replacement binding cannot read", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Old private"));
  commitChange(db, { ...owner, sessionId: "other" }, add("New owner"));
  let replacement = false;
  const p = panel(() => replacement ? { ...selection, reader: { ...selection.reader, sessionId: "other" },
    get staleReport(): boolean { throw Error("Data temporarily unavailable"); } } : selection);
  expect(p.text()).toContain("Old private");
  const renders = p.renders();
  replacement = true;
  expect(p.refresh()).toBe(false);
  expect(p.renders()).toBeGreaterThan(renders);
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.text()).not.toContain("Old private");
  await p.close();
});

it("blanks immediately when only the final refresh assertion fails", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, add("Final assertion private"));
  let armed = false, checks = 0, revoked = false;
  const p = panel(() => ({ ...selection, assertCurrent() {
    if (armed && ++checks === 2) { armed = false; revoked = true; throw Error("One-shot revocation"); }
  } }));
  expect(p.text()).toContain("Final assertion private");
  commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "final-assertion-update", reason: "Update", goal: "Final assertion changed" });
  armed = true;
  p.refresh();
  expect(revoked).toBe(true);
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.text()).not.toContain("Final assertion");
  expect(p.press("\r")).toContain("Final assertion changed");
  await p.close();
});

it("does not retain old text when a failed data read also fails its final assertion", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, add("Private before failure"));
  let armed = false, checks = 0, revoked = false;
  const p = panel(() => ({ ...selection, get staleReport() {
    if (armed) throw Error("Data temporarily unavailable");
    return selection.staleReport;
  }, assertCurrent() {
    if (armed && ++checks === 2) { armed = false; revoked = true; throw Error("Grant revoked"); }
  } }));
  expect(p.text()).toContain("Private before failure");
  commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "failed-data-revoke", reason: "Update", goal: "After failure" });
  armed = true;
  p.refresh();
  expect(revoked).toBe(true);
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.text()).not.toContain("Private before failure");
  expect(p.press("\r")).toContain("After failure");
  await p.close();
});

it("discards a failed focus change instead of replaying the key on retry", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Second choice"));
  commitChange(db, owner, add("First choice"));
  let fail = false, faulted = false;
  const p = panel(() => ({ ...selection, get staleReport() {
    if (fail) { fail = false; faulted = true; throw Error("One data read failed"); }
    return selection.staleReport;
  } }));
  expect(p.text()).toContain("Verified First choice");
  fail = true;
  expect(p.press(down)).toContain("Verified First choice");
  expect(faulted).toBe(true);
  p.refresh();
  expect(p.press("\r")).toContain("Verified First choice");
  p.press(esc);
  await p.close();
});

it("keeps a split Links row at its fragment offset after an owner update", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, { ...add("Split link"), references: [{ kind: "check", destination: "https://example.org",
    label: `Start fragment ${"x".repeat(2050)} END-FRAGMENT` }] });
  const p = panel(() => selection);
  expect(p.press("v")).toContain("Start fragment");
  expect(p.text()).not.toContain("END-FRAGMENT");
  expect(p.press(right)).toContain("END-FRAGMENT");
  commitChange(db, owner, add("Other work"));
  p.refresh();
  expect(p.text()).toContain("END-FRAGMENT");
  expect(p.press(left)).toContain("Start fragment");
  expect(p.press(right)).toContain("END-FRAGMENT");
  p.press(esc);
  await p.close();
});

it("does not retain history when link authorization throws", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Private history"));
  let revoke = false;
  const p = panel(() => ({ ...selection, historyLink() {
    if (revoke) throw Error("Link grant retired");
    return undefined;
  } }));
  expect(p.press("h")).toContain("Private history");
  revoke = true;
  p.refresh();
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.text()).not.toContain("Private history");
  await p.close();
});

it("retries a transient database failure while resolving a history link", async () => {
  const { db, selection } = fixture();
  const { id } = commitChange(db, owner, add("Before link retry"));
  let fail = false, faulted = false;
  const p = panel(() => ({ ...selection, historyLink() {
    if (fail) { fail = false; faulted = true; throw Object.assign(Error("Busy"), { code: "SQLITE_BUSY" }); }
    return { reference: "https://example.org/history" };
  } }));
  expect(p.press("h")).toContain("Before link retry");
  commitChange(db, owner, { op: "update", id, expectedRevision: 1, operationId: "link-retry", reason: "Update", goal: "After link retry" });
  fail = true;
  expect(p.refresh()).toBe(false);
  expect(faulted).toBe(true);
  expect(p.text()).toContain("Before link retry");
  p.refresh();
  expect(p.text()).toContain("After link retry");
  p.press(esc);
  await p.close();
});

it("does not retain history when a returned historical link is malformed", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, add("Private malformed history"));
  let malformed = false;
  const p = panel(() => ({ ...selection, historyLink() {
    return { get reference() {
      if (malformed) throw Error("Malformed publication");
      return "https://example.org/history";
    } };
  } }));
  expect(p.press("h")).toContain("Private malformed history");
  malformed = true;
  p.refresh();
  expect(p.text()).toContain("Ledger unavailable");
  expect(p.text()).not.toContain("Private malformed history");
  await p.close();
});

it("opens a permitted historical link in the same selection and returns to the event", async () => {
  const { db, selection } = fixture();
  const prior = commitChange(db, owner, add("Prior"));
  const current = commitChange(db, owner, add("Current"));
  const event = db.prepare("SELECT id FROM ledger_events WHERE work_id=?").get(current.id) as { id: string };
  let reads = 0;
  const p = panel(() => ({ ...selection, historyLink(workId, eventId) {
    reads++;
    if (workId === current.id && eventId === event.id) return { reference: "Release 4", targetId: prior.id };
  } }));
  p.press("\r");
  expect(reads).toBe(0);
  expect(p.press("h")).toContain("Release 4");
  expect(p.press("\r")).toContain("Verified Prior");
  expect(p.press(esc)).toContain("Release 4");
  p.press(esc, esc);
  await p.close();
});
