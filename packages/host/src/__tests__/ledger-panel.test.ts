import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { installLedgerSchema, openDb, openDbReadOnly, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { expect, it, onTestFinished } from "vitest";
import { bindAssignment, commitChange, commitReviewedAdd, readWork } from "@spider/ledger";
import { mountLedgerScreen, type LedgerSelection } from "../ledger/screen";

const owner = { project: "example", sessionId: "parent", home: "native" } as const;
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
  const selection: LedgerSelection = { db, ownerLabel: "River", staleReport: true,
    reader: { kind: "human", readerId: "viewer", project: owner.project, sessionId: owner.sessionId, indexRevision: 1 } };
  return { db, selection };
}

function panel(authorize: () => LedgerSelection | undefined) {
  let component!: Component;
  let refresh: (() => void) | undefined;
  let closed = false;
  const terminal = { rows: 36, columns: 100 };
  const tui = { terminal, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const ui: Pick<ExtensionUIContext, "custom"> = {
    custom: (factory, options) => new Promise(resolve => {
      expect(options?.overlay).toBe(true);
      component = factory(tui, theme, {} as never, value => { closed = true; resolve(value); }) as Component;
    }),
  };
  const done = mountLedgerScreen(ui, { authorize, subscribe(listener) {
    refresh = listener;
    return () => { refresh = undefined; };
  } });
  const text = (width = terminal.columns) => {
    const lines = component.render(width);
    expect(lines.length).toBeLessThanOrEqual(terminal.rows);
    expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
    return stripTerminalSequences(lines.join("\n"));
  };
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput?.(key); return text(); };
  return { press, text, terminal, refresh: () => refresh?.(), async close() {
    press(esc);
    expect(closed).toBe(true);
    await done;
    expect(refresh).toBeUndefined();
  } };
}

it("pages five scoped summaries, retains selection across reordering and returns from details", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 6; i++) commitChange(db, owner, add(`Widget ${i}`));
  commitChange(db, { ...owner, sessionId: "other" }, add("Foreign"));
  const p = panel(() => selection);
  expect(p.text()).toContain("Active 6");
  expect(p.text().match(/Next +Widget/g)).toHaveLength(5);
  expect(p.text()).not.toMatch(/Foreign|Widget 1/);
  expect(p.press(right)).toContain("Widget 1");
  expect(p.text()).not.toContain("Widget 2");
  p.press(left, down);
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
  for (const label of ["Active 0", "Paused 1", "Ended 2", "1 due", "Report stale"]) expect(p.text()).toContain(label);
  expect(p.text()).not.toMatch(/Freeze|Replaced|Published/);
  expect(p.press("p")).toContain("Resume due");
  expect(p.text()).toContain("Window");
  expect(p.press("e")).toContain("Replaced");
  expect(p.text()).toContain("Published");
  p.press("a");
  await p.close();
  expect(changes()).toEqual(before);
});

it("shows live assignments, blockers and bounded historical evidence without opening destinations", async () => {
  const { db, selection } = fixture();
  const { id } = commitReviewedAdd(db, owner, { ...add("Ship"), steps: ["Confirm receipt"],
    references: [{ kind: "check", label: "Canary", destination: "https://example.org/v1" }] }, { kind: "add", warning: "Skipped" });
  db.exec(`INSERT INTO runs(id,session_id,agent,name,status,origin_machine) VALUES ('run','parent','worker','Scout','queued','local')`);
  const stepId = readWork(db, owner, id).steps[0].id;
  bindAssignment(db, owner, { runId: "run", stageId: "single", target: { id, stepId, expectedRevision: 1 } });
  commitChange(db, owner, { op: "record", id, expectedRevision: 2, operationId: "start", checkpoint: "Canary passed" });
  commitChange(db, owner, { op: "block", id, expectedRevision: 3, operationId: "wait", reason: "No approval", waitingFor: "Editor", next: "Ask" });
  const p = panel(() => selection);
  expect(p.text()).toContain("Duplicate review skipped");
  expect(p.text()).toContain("No approval");
  const detail = p.press("\r");
  for (const label of ["Verified Ship", "Scout", "Editor", "Canary"]) expect(detail).toContain(label);
  expect(p.press("s")).toContain("Confirm receipt");
  expect(p.press(esc, "v")).toContain("https://example.org/v1");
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
  const first = p.text();
  p.press("\x1b[6~");
  expect(p.text()).not.toBe(first);
  allowed = false;
  p.refresh();
  expect(p.text()).not.toMatch(/River|Long|word/);
  await p.close();
});

it("returns to the same work after its page cursor expires in details", async () => {
  const { db, selection } = fixture();
  for (let i = 1; i <= 11; i++) commitChange(db, owner, add(`Item ${i}.`));
  const p = panel(() => selection);
  expect(p.press(right, right, "\r")).toContain("Verified Item 1.");
  commitChange(db, owner, add("Newest"));
  p.refresh();
  expect(p.press(esc, "\r")).toContain("Verified Item 1.");
  expect(p.press(esc, left)).toContain("Item 2");
  expect(p.press(left)).toContain("Item 7");
  expect(p.press(left)).toContain("Newest");
  await p.close();
});

it("pages long steps on a read-only store and hides private reference destinations", async () => {
  const { db, selection } = fixture();
  commitChange(db, owner, { ...add("Check"), steps: ["Start " + "x".repeat(2050) + " end", "Last"],
    references: [{ kind: "file", label: "Receipt", destination: "/private/receipt" }] });
  const replica = openDbReadOnly(db.raw.name);
  if (!replica) throw new Error("Missing replica");
  try {
    const p = panel(() => ({ ...selection, db: replica }));
    expect(p.press("\r", "s")).toContain("Start");
    expect(p.text()).not.toContain("Last");
    expect(p.press(right)).toContain("Last");
    expect(p.press(left)).toContain("Start");
    expect(p.press(esc, "v")).toContain("Receipt");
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
