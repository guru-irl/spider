import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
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
  const project = resolveProjectReadOnlyIn(f.globalDb, f.ctx.cwd, sessionId);
  let active = true;
  const current = createLedgerAuthority(() => active ? { kind: "parent", ctx: f.ctx, db: f.db, project } : undefined);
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
  const hold = () => { active = false; current(); };
  const restore = () => { active = true; current(); };
  return { f, current, home, grant: { ...grant, db: observed }, observed, queries, hold, restore };
}

function screen(authorize: () => StatusSelection | undefined) {
  let component!: Component;
  const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const ui: Pick<ExtensionUIContext, "custom"> = { custom: factory => new Promise(resolve => {
    component = factory(tui, theme, {} as never, resolve) as Component;
  }) };
  let refresh: (() => void) | undefined;
  const done = mountLedgerStatusScreen(ui, { authorize, subscribe(listener) { refresh = listener; return () => { refresh = undefined; }; } });
  const text = () => stripTerminalSequences(component.render(120).join("\n"));
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput?.(key); return text(); };
  return { press, text, refresh() { refresh?.(); }, async close() { press("\u001b"); await done; } };
}

it("does not read copied evidence when the activation is retired immediately after authorization", async () => {
  const { current, observed, queries, hold } = setup();
  let armed = 0;
  const p = screen(() => {
    const grant = current();
    if (!grant) return;
    if (armed && --armed === 0) hold();
    return { db: observed, owner: grant.owner, assertCurrent: grant.assertCanWrite,
      reader: { kind: "human", readerId: "viewer", project: grant.owner.project,
        sessionId: grant.owner.sessionId, indexRevision: grant.reader.indexRevision } };
  });
  const evidenceReads = () => queries.filter(sql => sql.includes("json_each(s.payload,'$.references')")).length;
  expect(p.press("v")).toContain("Evidence A");
  expect(evidenceReads()).toBe(1);
  p.press("\u001b");
  armed = 2; // The update checks once, then the evidence selection is authorized.
  expect(p.press("v")).toContain("unavailable");
  expect(armed).toBe(0);
  expect(evidenceReads()).toBe(1);
  await p.close();
});

it("does not reveal a later report page when activation ends during its read", async () => {
  const { f, current, observed, hold } = setup();
  const insert = f.db.prepare("INSERT INTO ledger_report_sections VALUES('pub',?,?,?)");
  for (let position = 2; position <= 61; position++) {
    const id = `work-${position}`;
    insert.run(position, id, JSON.stringify({ kind: "section", id, goal: `Task ${position}`, state: "next", references: [] }));
  }
  let armed = false, retiredDuringRead = false;
  const db: Db = { ...observed, prepare(sql) {
    const statement = observed.prepare(sql);
    if (!sql.includes("SELECT s.section_id AS id")) return statement;
    return new Proxy(statement, { get(target, key) {
      if (key === "all") return (...args: unknown[]) => {
        const result = target.all(...args);
        if (armed) { armed = false; retiredDuringRead = true; hold(); }
        return result;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  } };
  const p = screen(() => {
    const grant = current();
    if (!grant) return;
    return { db, owner: grant.owner, assertCurrent: grant.assertCanWrite,
      reader: { kind: "human", readerId: "viewer", project: grant.owner.project,
        sessionId: grant.owner.sessionId, indexRevision: grant.reader.indexRevision } };
  });
  expect(p.press("\u001b[C")).toContain("Task 60");
  armed = true;
  p.refresh();
  expect(retiredDuringRead).toBe(true);
  expect(p.text()).toContain("unavailable");
  expect(p.text()).not.toMatch(/Task 60|Released|Ship/);
  expect(p.press("\u001b[D")).not.toMatch(/Task 60|Released|Ship/);
  await p.close();
});

it("rejects a status selection whose reader and checked owner name different roots", async () => {
  const { grant, observed, queries } = setup();
  const selection = { db: observed, owner: { ...grant.owner, sessionId: "sibling" },
    reader: { kind: "human" as const, readerId: "viewer", project: grant.owner.project,
      sessionId: grant.owner.sessionId, indexRevision: grant.reader.indexRevision } };
  const p = screen(() => selection);
  expect(p.text()).toContain("unavailable");
  expect(p.text()).not.toContain("Released");
  expect(queries.filter(sql => sql.includes("FROM ledger_publications"))).toEqual([]);
  await p.close();
});

it("does not read the publication preview from a grant whose activation is retired", () => {
  const { grant, queries, hold } = setup();
  const reads = () => queries.filter(sql => sql.includes("SELECT headline, published_at FROM ledger_publications")).length;
  expect(publicationPreview(grant)).toMatchObject({ headline: "Released" });
  expect(reads()).toBe(1);
  hold();
  expect(grant.assertCanWrite).toThrow(/authority/i);
  expect(publicationPreview(grant)).toBeUndefined();
  expect(reads()).toBe(1);
});

it("does not read the header stamp from a grant whose activation is retired", () => {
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

it("does not read status deadlines or pending drafts from a retired activation", async () => {
  const { f, grant, queries, hold } = setup();
  let component!: Component;
  const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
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
  await open();
  expect([deadlineReads(), pendingReads()]).toEqual(before);
});

function humanPanel(s: ReturnType<typeof setup>) {
  let component!: Component, workRead = false, armedWork = false;
  let retireDuring: "link" | "work" | undefined, retiredDuring = false;
  const db: Db = { ...s.observed,
    prepare(sql) {
      const work = sql.includes("JOIN ledger_work w ON w.project=p.project");
      const link = sql.includes("SELECT r.value->>'destination' FROM ledger_publications");
      if (work) workRead = true;
      const statement = s.observed.prepare(sql);
      if (!(work || link)) return statement;
      const wrapped = new Proxy(statement, {
        get(target, property) {
          if (property === "pluck") return (...args: Parameters<typeof statement.pluck>) => { target.pluck(...args); return wrapped; };
          if (property === "get") return (...args: unknown[]) => {
            const result = target.get(...args);
            if (retireDuring === (work ? "work" : "link")) {
              retireDuring = undefined;
              retiredDuring = true;
              s.hold();
              s.restore();
            }
            return result;
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return wrapped;
    },
    transaction(fn) {
      const run = s.f.db.transaction(fn);
      return () => {
        workRead = false;
        const result = run();
        if (workRead && armedWork) { armedWork = false; s.hold(); }
        return result;
      };
    },
  };
  const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
    component = factory(tui, theme, {} as never, resolve) as Component;
  });
  const ctx = { ...s.f.ctx, hasUI: true, ui: { ...s.f.ctx.ui, custom } } as unknown as ExtensionContext;
  const session = new DecisionSession(sessionId, ctx, { store: s.f.store, close() {} }, () => true, () => {});
  const human = registerHumanLedger({ registerCommand() {} }, () => {
    const grant = s.current();
    return grant && { ...grant, db };
  }, () => session, "text");
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); human.dispose(); session.close(); });
  const done = human.status.open(ctx, controller.signal, { onHandle() {}, onDismiss() {} });
  const outcome = done.then(() => undefined, error => error);
  const text = () => stripTerminalSequences(component.render(120).join("\n"));
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput?.(key); return text(); };
  return { press, text, reconcile: human.reconcile, armRead(kind: "link" | "work") { retireDuring = kind; }, armWork() { armedWork = true; },
    retiredDuring: () => retiredDuring, outcome: () => outcome, async close() {
    controller.abort();
    await done;
  } };
}

it("does not show a copied link when activation ends during its read", async () => {
  const s = setup(), panel = humanPanel(s);
  const links = () => s.queries.filter(sql => sql.includes("SELECT r.value->>'destination' FROM ledger_publications")).length;
  expect(panel.press("v", "\r")).toContain("https://example.org/then");
  expect(links()).toBe(1);
  expect(panel.press("\u001b")).toContain("Evidence A");
  panel.armRead("link");
  const view = panel.press("\r");
  expect(panel.retiredDuring()).toBe(true);
  expect(view).toContain("unavailable");
  expect(view).not.toContain("https://example.org/then");
  expect(links()).toBe(2); // The row was read, but its final grant check must fail.
  await panel.close();
});

it("does not navigate to selected work when activation ends during its read", async () => {
  const s = setup(), panel = humanPanel(s);
  const workReads = () => s.queries.filter(sql => sql.includes("JOIN ledger_work w ON w.project=p.project")).length;
  expect(panel.text()).toContain("Ship");
  expect(workReads()).toBe(0);
  panel.armRead("work");
  const view = panel.press("\r");
  expect(panel.retiredDuring()).toBe(true);
  expect(view).toContain("unavailable");
  expect(view).not.toContain("Ship");
  expect(workReads()).toBe(1); // The row was read, but its final grant check must fail.
  await panel.close();
});

it("ends navigation quietly when the activation is retired as the status overlay closes", async () => {
  const s = setup(), panel = humanPanel(s);
  const workReads = () => s.queries.filter(sql => sql.includes("JOIN ledger_work w ON w.project=p.project")).length;
  expect(panel.text()).toContain("Ship");
  panel.armWork();
  panel.press("\r");
  expect(await panel.outcome()).toBeUndefined();
  expect(workReads()).toBe(1);
  await panel.close();
});

it("does not discover result assignments from a grant whose activation is retired", () => {
  const { grant, queries, hold } = setup();
  const reads = () => queries.filter(sql => sql.includes("FROM ledger_assignments a LEFT JOIN ledger_work")).length;
  const pages = createResultPages(grant.db, grant.owner, run => { grant.assertCanWrite(); run(); }, run => run());
  pages.enqueue(null);
  pages.advance();
  expect(reads()).toBe(1);
  hold();
  pages.enqueue(null);
  expect(() => pages.advance()).toThrow(/authority/i);
  expect(reads()).toBe(1);
});


it("shows only open decisions from the admitted session's native decision store", async () => {
  const s = setup();
  const decision = s.f.store.post({ title: "Choose a time", why: "The next release needs a date so testing can start.",
    question: "Which day works?", waiting: false, multiSelect: false, options: [
      { label: "Monday", effect: "Start testing at the beginning of the week." },
      { label: "Friday", effect: "Start testing at the end of the week." },
    ] });
  const panel = humanPanel(s);
  expect(panel.text()).toContain("Choose a time");
  expect(panel.text()).not.toContain("Which day works?");
  s.f.store.withdraw(decision.id, "The release has been scheduled.");
  panel.reconcile();
  expect(panel.text()).not.toContain("Choose a time");
  await panel.close();
});
