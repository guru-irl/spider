import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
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
import { expect, it, onTestFinished } from "vitest";
import { commitChange } from "@spider/ledger";
import { mountLedgerStatusScreen, type StatusSelection, type StatusTarget } from "../ledger/status-screen";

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
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  const { id } = commitChange(db, owner, add("Ship"));
  const selection: StatusSelection = { db, owner, ownerLabel: "River", draft: "idle",
    reader: { kind: "human", readerId: "viewer", project: owner.project, sessionId: owner.sessionId, indexRevision: 1 } };
  function publish(version: number, count = 1, label = "Proof", goal = "Ship") {
    const report = `report-${version}`;
    db.prepare(`INSERT INTO ledger_publications VALUES(?, 'example', 'parent', ?, ?, 1, ?, ?, 3, 0, NULL)`)
      .run(report, version, report, `2026-01-0${version}T12:00:00Z`, `Release ${version}`);
    const insert = db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES(?,?,?,?)");
    insert.run(report, 0, "overview", JSON.stringify({ kind: "overview", text: `Release ${version}` }));
    for (let i = 1; i <= count; i++) {
      const work = i === 1 ? id : `work-${i}`;
      insert.run(report, i, work, JSON.stringify({ kind: "section", id: work, state: "ongoing", goal: i === 1 ? goal : `Task ${i}`,
        text: `Update ${version}.${i}`, nextAction: "Verify", references: Array.from({ length: i === 1 ? 6 : 0 }, (_, n) => ({
          id: `ref-${n}`, label: `${n} ${label}`, destination: n ? "file:///private/archive" : `https://example.org/v${version}`,
        })) }));
    }
  }
  return { db, selection, publish, id };
}

function panel(authorize: () => StatusSelection | undefined) {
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
  const done = mountLedgerStatusScreen(ui, { authorize, subscribe(listener) {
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

it("opens the latest milestone, pages sections and retains the selected dated version after publication", async () => {
  const { db, selection, publish } = fixture();
  for (let i = 1; i <= 6; i++) publish(i, i === 6 ? 6 : 1);
  commitChange(db, owner, add("Later"));
  const p = panel(() => selection);
  for (const label of ["Release 6", "2026-01-06", "Newer facts", "3 unresolved", "Update 6.1"]) expect(p.text()).toContain(label);
  expect(p.text()).not.toMatch(/Update 6.6|Release 5|Proof/);
  expect(p.press(right)).toContain("Update 6.6");
  expect(p.press(left)).toContain("Release 6");
  expect(p.press("h")).toContain("2026-01-05");
  expect(p.text()).not.toContain("Release 1");
  expect(p.press(right)).toContain("Release 1");
  p.press(left, down);
  publish(7);
  selection.reader.indexRevision++;
  p.refresh();
  expect(p.press("\r")).toContain("Update 5.1");
  expect(p.press(esc, "\r")).toContain("Update 5.1");
  expect(p.press(esc, esc)).toContain("Release 7");
  await p.close();
});

it("follows only explicit historical IDs, pages evidence and keeps tracked PRs separate on a read-only store", async () => {
  const { db, selection, publish, id } = fixture();
  publish(1); publish(2);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  selection.pullRequests = () => ({ rows: [{ label: "#9", title: "Live change", url: "https://example.org/current", draft: false }] });
  const ro = openDbReadOnly(db.raw.name);
  if (!ro) throw new Error("Missing replica");
  try {
    const p = panel(() => ({ ...selection, db: ro }));
    expect(p.press("h", down, "\r", down, "v")).toContain("0 Proof");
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
  selection.draft = "pending";
  const p = panel(() => selection);
  expect(p.text()).toContain("pending");
  expect(p.text()).toContain("No approval");
  publish(1);
  const changes = () => db.prepare("SELECT total_changes() AS n").get();
  const before = changes();
  selection.draft = "unavailable";
  p.refresh();
  for (const label of ["Draft unavailable", "Release 1", "No approval"]) expect(p.text()).toContain(label);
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
  p.press(down, "v");
  current = { ...selection, owner: { ...owner, sessionId: "other" }, reader: { ...selection.reader, sessionId: "other", incomplete: true } };
  expect(p.press("\r")).not.toMatch(/Proof|Release 1/);
  expect(p.text()).toContain("Incomplete");
  current = selection;
  p.refresh();
  p.press(down);
  current = undefined;
  expect(p.press("\r")).toContain("Status unavailable");
  expect(p.text()).not.toContain("Ship");
  expect(targets).toEqual([]);
  current = { ...selection, pullRequests() { throw new Error("private error"); } };
  expect(p.press("\r", "p")).not.toContain("private");
  expect(p.press(esc)).toContain("Release 1");
  await p.close();
});

it("reassembles only on request and keeps the selected item visible in a narrow pane", async () => {
  const { selection, publish } = fixture();
  publish(1, 1, "界".repeat(380));
  const p = panel(() => selection);
  expect(p.text()).toContain("Release 1");
  expect(p.press(right)).toContain("Continue");
  expect(p.text()).not.toMatch(/references|destination|Update 1.1/);
  for (let i = 0; i < 12 && p.text().includes("Continue"); i++) p.press(right);
  expect(p.text()).toContain("Update 1.1");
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
  p.press(down, "v", right);
  p.refresh();
  p.press("\r");
  expect(targets).toEqual([{ kind: "reference", reportId: "report-1", workId: id, referenceId: "ref-5" }]);
  expect(p.press(esc, esc, left)).toContain("Release 7");
  p.press(esc);
  await p.close();
});

it("retains a later section when work moves on, without replaying stale cursors", async () => {
  const { db, selection, publish } = fixture();
  publish(1, 6);
  const targets: StatusTarget[] = [];
  selection.navigate = target => { targets.push(target); };
  const p = panel(() => selection);
  expect(p.press(right, down)).toContain("Update 1.6");
  commitChange(db, owner, add("Move"));
  p.refresh();
  expect(p.text()).toContain("Newer facts");
  p.press("\r");
  expect(targets).toEqual([{ kind: "work", reportId: "report-1", workId: "work-6" }]);
  expect(p.press(left)).toContain("Release 1");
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

it("keeps the report accessible if the separate current PR page fails", async () => {
  const { selection, publish } = fixture();
  publish(1);
  selection.pullRequests = () => { throw new Error("private failure"); };
  const p = panel(() => selection);
  expect(p.text()).toContain("Release 1");
  expect(p.press("p")).toContain("Pull requests unavailable");
  expect(p.text()).not.toContain("private");
  expect(p.press(esc)).toContain("Release 1");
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
  expect(wide).toMatch(/Newer facts[\s\S]*Release 1\s+Workstream +State +Next action\s+Ship 界面 +Ongoing +Verify[\s\S]*Task 4 +Ongoing +Verify\s+ongoing · Ship 界面/);
  expect(wide).not.toMatch(/Task 5|Live goal|Live next|\u202e/);
  const [header, first, second] = wide.split("\n").filter(line => /Workstream|Ongoing/.test(line));
  for (const row of [first, second]) {
    expect(visibleWidth(row.slice(0, row.indexOf("Ongoing")))).toBe(header.indexOf("State"));
    expect(visibleWidth(row.slice(0, row.indexOf("Verify")))).toBe(header.indexOf("Next action"));
  }
  expect(p.text(32)).toMatch(/Workstream: Ship 界面\s+State: Ongoing\s+Next action: Verify/);
  expect(p.press(right)).toMatch(/Workstream +State +Next action\s+Task 5 +Ongoing +Verify\s+Task 6 +Ongoing +Verify/);
  expect(p.press(left, down, "v")).toContain("0 Proof");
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
  const pages = [p.text()];
  while (pages.length < 12 && !pages.at(-1)!.includes("Update 1.1")) pages.push(p.press(right));
  expect([...pages.join("\n").matchAll(/Ship +Ongoing +Verify/g)]).toHaveLength(1);
  expect(pages.find(page => page.includes("Continue"))).toContain("Workstream");
  expect(pages.at(-1)).toContain("Update 1.1");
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
