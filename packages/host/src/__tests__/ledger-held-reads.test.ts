import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import type { Db } from "@spider/db-core";
import { assertOwner, commitChange } from "@spider/ledger";
import { expect, it, onTestFinished } from "vitest";
import { DecisionSession } from "../decisions/session";
import { createLedgerAuthority } from "../ledger/authority";
import { publicationPreview, registerHumanLedger } from "../ledger/human";
import { createResultPages } from "../ledger/result-pages";
import { mountLedgerStatusScreen, type StatusSelection } from "../ledger/status-screen";
import { installHome } from "./fixtures/ledger-upgrade";
import { add, fixture, sessionId } from "./ledger-parent-fixture";

function setup() {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  home.release();
  f.gate.home = home.admission;
  const current = createLedgerAuthority(() => ({ kind: "parent", ctx: f.ctx, admission: f.gate, db: f.db, globalDb: f.globalDb }));
  const grant = current();
  if (!grant) throw Error("Missing initial real grant");
  const { id } = commitChange(f.db, grant.owner, { ...add, operationId: "seed" });
  f.db.prepare(`INSERT INTO ledger_publications VALUES('pub', ?, 'parent', 1, 'draft', 1, '2026-01-01T12:00:00Z', 'Released', 0, 0, NULL)`)
    .run(home.key);
  const insert = f.db.prepare("INSERT INTO ledger_report_sections VALUES('pub',?,?,?)");
  insert.run(0, "overview", JSON.stringify({ kind: "overview", text: "Released" }));
  insert.run(1, id, JSON.stringify({ kind: "section", id, goal: "Ship", state: "next", references: [
    { id: "proof", label: "Evidence A", destination: "https://example.org/then" },
  ] }));
  const queries: string[] = [];
  const observed: Db = { ...f.db, prepare(sql) { queries.push(sql); return f.db.prepare(sql); } };
  const hold = () => f.db.prepare("UPDATE roam_sessions SET state='retired' WHERE session_id=?").run(sessionId);
  return { f, current, home, grant: { ...grant, db: observed }, observed, queries, hold };
}

function screen(authorize: () => StatusSelection | undefined) {
  let component!: Component;
  const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const ui: Pick<ExtensionUIContext, "custom"> = { custom: factory => new Promise(resolve => {
    component = factory(tui, theme, {} as never, resolve) as Component;
  }) };
  let refresh: (() => void) | undefined;
  const done = mountLedgerStatusScreen(ui, { authorize, subscribe(listener) { refresh = listener; return () => { refresh = undefined; }; } });
  const text = () => stripTerminalSequences(component.render(120).join("\n"));
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput?.(key); return text(); };
  return { press, text, refresh() { refresh?.(); }, async close() { press("\u001b"); await done; } };
}

it("does not read copied evidence when the root becomes held immediately after authorization", async () => {
  const { current, observed, queries, hold } = setup();
  let armed = 0;
  const p = screen(() => {
    const grant = current();
    if (!grant) return;
    if (armed && --armed === 0) hold();
    return { db: observed, owner: grant.owner, ownerLabel: "Parent", draft: "idle",
      reader: { kind: "human", readerId: "viewer", project: grant.owner.project,
        sessionId: grant.owner.sessionId, indexRevision: grant.reader.indexRevision } };
  });
  const evidenceReads = () => queries.filter(sql => sql.includes("json_each(s.payload,'$.references')")).length;
  expect(p.press("\u001b[B", "v")).toContain("Evidence A");
  expect(evidenceReads()).toBe(1);
  p.press("\u001b");
  armed = 2; // The update checks once, then the evidence selection is authorized.
  expect(p.press("v")).toContain("unavailable");
  expect(armed).toBe(0);
  expect(evidenceReads()).toBe(1);
  await p.close();
});

it("does not read a cursor anchor when the root becomes held after authorization", async () => {
  const { f, current, observed, queries, hold } = setup();
  const insert = f.db.prepare("INSERT INTO ledger_report_sections VALUES('pub',?,?,?)");
  for (let position = 2; position <= 6; position++) {
    const id = `work-${position}`;
    insert.run(position, id, JSON.stringify({ kind: "section", id, goal: `Task ${position}`, state: "next", references: [] }));
  }
  let armed = 0;
  const p = screen(() => {
    const grant = current();
    if (!grant) return;
    if (armed && --armed === 0) hold();
    return { db: observed, owner: grant.owner, ownerLabel: "Parent", draft: "idle",
      reader: { kind: "human", readerId: "viewer", project: grant.owner.project,
        sessionId: grant.owner.sessionId, indexRevision: grant.reader.indexRevision } };
  });
  const anchors = () => queries.filter(sql => sql.includes("AS anchor FROM ledger_publications")).length;
  expect(p.press("\u001b[C", "\u001b[B")).toContain("Task 6");
  p.refresh();
  expect(p.text()).toContain("Task 6");
  expect(anchors()).toBe(1);
  armed = 3; // Update, report page and then cursor anchor authorization.
  p.refresh();
  expect(armed).toBe(0);
  expect(p.text()).toContain("unavailable");
  expect(anchors()).toBe(1);
  await p.close();
});

it("rejects a status selection whose reader and checked owner name different roots", async () => {
  const { grant, observed, queries } = setup();
  const selection = { db: observed, owner: { ...grant.owner, sessionId: "sibling" }, ownerLabel: "Parent", draft: "idle" as const,
    reader: { kind: "human" as const, readerId: "viewer", project: grant.owner.project,
      sessionId: grant.owner.sessionId, indexRevision: grant.reader.indexRevision } };
  const p = screen(() => selection);
  expect(p.text()).toContain("unavailable");
  expect(p.text()).not.toContain("Released");
  expect(queries.filter(sql => sql.includes("FROM ledger_publications"))).toEqual([]);
  await p.close();
});

it("does not read the publication preview from a grant whose root is now held", () => {
  const { grant, queries, hold } = setup();
  const reads = () => queries.filter(sql => sql.includes("SELECT headline, published_at FROM ledger_publications")).length;
  expect(publicationPreview(grant)).toMatchObject({ headline: "Released" });
  expect(reads()).toBe(1);
  hold();
  expect(() => assertOwner(grant.db, grant.owner)).toThrow(/Ledger migration required/i);
  expect(publicationPreview(grant)).toBeUndefined();
  expect(reads()).toBe(1);
});

it("does not read the header stamp from a grant whose root is now held", () => {
  const { grant, queries, hold } = setup();
  const reads = () => queries.filter(sql => sql.includes("AS publication") && sql.includes("AS pending")).length;
  const human = registerHumanLedger({ registerCommand() {} }, () => grant, () => undefined, "text");
  onTestFinished(() => human.dispose());
  human.subscribeIntro(() => {}, () => grant)();
  expect(reads()).toBe(1);
  hold();
  human.subscribeIntro(() => {}, () => grant)();
  expect(reads()).toBe(1);
});

it("does not read status deadlines or pending drafts from a held root", async () => {
  const { f, grant, queries, hold } = setup();
  let component!: Component;
  const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
    component = factory(tui, theme, {} as never, resolve) as Component;
  });
  const ctx = { ...f.ctx, hasUI: true, ui: { ...f.ctx.ui, custom } } as unknown as ExtensionContext;
  const session = new DecisionSession(sessionId, ctx, { store: f.store, close() {} }, () => true, () => {});
  const human = registerHumanLedger({ registerCommand() {} }, () => grant, () => session, "text");
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); human.dispose(); session.close(); });
  const open = () => human.status.open(ctx, controller.signal, { onHandle() {}, onDismiss() {} });
  const deadlineReads = () => queries.filter(sql => sql.includes("min(due_at)")).length;
  const pendingReads = () => queries.filter(sql => sql.includes("SELECT 1 FROM ledger_pending WHERE")).length;
  const first = open();
  expect(stripTerminalSequences(component.render(120).join("\n"))).toContain("Released");
  component.handleInput?.("\u001b");
  await first;
  const before = [deadlineReads(), pendingReads()];
  expect(before[0]).toBeGreaterThan(0);
  expect(before[1]).toBeGreaterThan(0);
  hold();
  const second = open();
  expect(stripTerminalSequences(component.render(120).join("\n"))).toContain("unavailable");
  component.handleInput?.("\u001b");
  await second;
  expect([deadlineReads(), pendingReads()]).toEqual(before);
});

function humanPanel(s: ReturnType<typeof setup>) {
  let component!: Component, pendingRead = false, workRead = false, armed = 0, armedWork = false;
  const db: Db = { ...s.observed,
    prepare(sql) {
      if (sql.includes("SELECT 1 FROM ledger_pending WHERE")) pendingRead = true;
      if (sql.includes("JOIN ledger_work w ON w.project=p.project")) workRead = true;
      return s.observed.prepare(sql);
    },
    transaction(fn) {
      const run = s.f.db.transaction(fn);
      return () => {
        pendingRead = workRead = false;
        const result = run();
        if (pendingRead && armed && --armed === 0 || workRead && armedWork) {
          armedWork = false;
          s.hold();
        }
        return result;
      };
    },
  };
  const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
    component = factory(tui, theme, {} as never, resolve) as Component;
  });
  const ctx = { ...s.f.ctx, hasUI: true, ui: { ...s.f.ctx.ui, custom } } as unknown as ExtensionContext;
  const session = new DecisionSession(sessionId, ctx, { store: s.f.store, close() {} }, () => true, () => {});
  const human = registerHumanLedger({ registerCommand() {} }, () => ({ ...s.grant, db }), () => session, "text");
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); human.dispose(); session.close(); });
  const done = human.status.open(ctx, controller.signal, { onHandle() {}, onDismiss() {} });
  const outcome = done.then(() => undefined, error => error);
  const text = () => stripTerminalSequences(component.render(120).join("\n"));
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput?.(key); return text(); };
  return { press, text, arm(count: number) { armed = count; }, armWork() { armedWork = true; },
    remaining: () => armed, outcome: () => outcome, async close() {
    controller.abort();
    await done;
  } };
}

it("does not read a copied link after a root is held between selection and navigation", async () => {
  const s = setup(), panel = humanPanel(s);
  const links = () => s.queries.filter(sql => sql.includes("SELECT r.value->>'destination' FROM ledger_publications")).length;
  expect(panel.press("\u001b[B", "v", "\r")).toContain("https://example.org/then");
  expect(links()).toBe(1);
  expect(panel.press("\u001b")).toContain("Evidence A");
  panel.arm(2); // Pending check for the input, then the reference selection.
  expect(panel.press("\r")).toContain("unavailable");
  expect(panel.remaining()).toBe(0);
  expect(links()).toBe(1);
  await panel.close();
});

it("does not read the selected work after a root is held between selection and navigation", async () => {
  const s = setup(), panel = humanPanel(s);
  const workReads = () => s.queries.filter(sql => sql.includes("JOIN ledger_work w ON w.project=p.project")).length;
  expect(panel.press("\u001b[B")).toContain("Ship");
  expect(workReads()).toBe(0);
  panel.arm(2); // Pending check for the input, then the work selection.
  const view = panel.press("\r");
  expect(panel.remaining()).toBe(0);
  expect(workReads()).toBe(0);
  expect(view).toContain("unavailable");
  await panel.close();
});

it("ends navigation quietly when the root becomes held as the status overlay closes", async () => {
  const s = setup(), panel = humanPanel(s);
  const workReads = () => s.queries.filter(sql => sql.includes("JOIN ledger_work w ON w.project=p.project")).length;
  panel.press("\u001b[B");
  panel.armWork();
  panel.press("\r");
  expect(await panel.outcome()).toBeUndefined();
  expect(workReads()).toBe(1);
  await panel.close();
});

it("does not discover result assignments from a grant whose root is now held", () => {
  const { grant, queries, hold } = setup();
  const reads = () => queries.filter(sql => sql.includes("FROM ledger_assignments a LEFT JOIN ledger_work")).length;
  const pages = createResultPages(grant.db, grant.owner, run => run(), run => run());
  pages.enqueue(null);
  pages.advance();
  expect(reads()).toBe(1);
  hold();
  pages.enqueue(null);
  expect(() => pages.advance()).toThrow(/Ledger migration required/i);
  expect(reads()).toBe(1);
});
