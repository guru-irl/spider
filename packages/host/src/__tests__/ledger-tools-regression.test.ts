import { expect, it, vi } from "vitest";
import { appendEvent, openDb } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { convertNative } from "./fixtures/ledger-upgrade";
import { add, fixture, machine, sessionId } from "./ledger-parent-fixture";
import { renderLedgerResult } from "../ledger/render";
import { renderSpiderCall } from "../render-result";

async function host(converted: boolean, count = 1) {
  const f = converted ? fixture(14, false, false, true) : fixture();
  if (converted) {
    const insert = f.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,?,?,?,?)");
    for (let i = 0; i < count; i++) insert.run((i + 1).toString(16).padStart(32, "0"), sessionId, i + 1,
      `Converted work ${i + 1}`, i + 1);
    f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
    convertNative(f.db, f.owner.project, sessionId, machine);
  }
  await f.start();
  return f;
}

it.each([false, true])("gives agents the revision in list and view text, and people only in the view card (converted=%s)", async converted => {
  const f = await host(converted);
  if (!converted) expect((await f.execute(add, "add")).isError).not.toBe(true);
  for (const op of ["list", "view"] as const) {
    const result = await f.execute({ action: "ledger", op, ...(op === "view" ? { id: "L1" } : {}) }, op);
    expect(result.isError, result.content[0].text).not.toBe(true);
    const card = renderLedgerResult(result, op, false, true, { fg: (_token, text) => text });
    const shown = card?.render(120).join("\n");
    if (op === "list") expect(shown).toMatch(/L1\b/);
    else {
      const args = { action: "ledger", op, id: "L1" };
      const title = renderSpiderCall(args, { fg: (_token: string, text: string) => text, bold: (text: string) => text }, {}).render(120).join("\n");
      expect(title).toMatch(/L1\b/);
      expect(shown).not.toMatch(/L1\b/);
    }
    expect(/revision\s+1\b/i.test(shown ?? "")).toBe(op === "view");
    const compact = renderLedgerResult(result, op, false, false, { fg: (_token, text) => text })?.render(120).join("\n");
    expect(/revision\s+1\b/i.test(compact ?? "")).toBe(op === "view");
    expect(result.content[0].text).toContain(result.details.rows[0].id);
    expect(result.content[0].text).toMatch(/L1\b/);
    expect(result.content[0].text).toMatch(/revision\s+1\b/i);
  }
});

it.each([false, true])("reads view, history and fields by number or full ID (converted=%s)", async converted => {
  const f = await host(converted);
  if (!converted) expect((await f.execute(add, "add")).isError).not.toBe(true);
  const listing = await f.execute({ action: "ledger", op: "list" });
  const id = listing.details.rows[0].id;
  for (const op of ["view", "history", "field"] as const) {
    const request = { action: "ledger" as const, op, ...(op === "field" ? { field: "goal" } : {}) };
    const byId = await f.execute({ ...request, id });
    const byNumber = await f.execute({ ...request, id: "L1" });
    expect(byId.isError, byId.content[0].text).not.toBe(true);
    expect(byNumber.details.rows).toEqual(byId.details.rows);
    if (converted) {
      const short = await f.execute({ ...request, id: id.slice("work:".length) });
      expect(short.isError).toBe(true);
      expect(short.content[0].text).toMatch(/L<number>|L1/i);
      expect(short.content[0].text).toMatch(/full.*work:/i);
    }
  }
});

it.each([false, true])("keeps a list cursor valid across unrelated activity (converted=%s)", async converted => {
  const f = await host(converted, converted ? 22 : 1);
  if (!converted) for (let i = 0; i < 21; i++) {
    const result = await f.execute({ ...add, goal: `Distinct goal ${i}` }, `add-${i}`);
    expect(result.isError, result.content[0].text).not.toBe(true);
  }
  const first = await f.executePrepared({ action: "ledger", op: "list", limit: 20 }, "first");
  expect(first.details.cursor).toBeTruthy();
  const activity = openDb(f.opened[0].raw.name);
  try { appendEvent(activity, { sessionId, ts: 1, phase: "after", tool: "read" }); }
  finally { activity.close(); }
  const second = await f.executePrepared({ action: "ledger", op: "list", limit: 20, cursor: first.details.cursor! }, "second");
  expect(second.isError, second.content[0].text).not.toBe(true);
});

it.each([false, true])("keeps a list cursor across unrelated global catalog writes (converted=%s)", async converted => {
  const f = await host(converted, converted ? 22 : 1);
  if (!converted) for (let i = 0; i < 21; i++) {
    const result = await f.execute({ ...add, goal: `Distinct goal ${i}` }, `add-${i}`);
    expect(result.isError, result.content[0].text).not.toBe(true);
  }
  const first = await f.executePrepared({ action: "ledger", op: "list", limit: 20 }, "first");
  expect(first.details.cursor).toBeTruthy();
  f.globalDb.exec("UPDATE roam_meta SET hlc_count=hlc_count+1 WHERE id=1");
  const second = await f.executePrepared({ action: "ledger", op: "list", limit: 20, cursor: first.details.cursor! }, "second");
  expect(second.isError, second.content[0].text).not.toBe(true);
});

it("retains a cursor when another owner changes but invalidates it when this owner changes", async () => {
  const f = await host(false);
  for (let i = 0; i < 3; i++) {
    const result = await f.execute({ ...add, goal: `Own work ${i}` }, `add-${i}`);
    expect(result.isError, result.content[0].text).not.toBe(true);
  }
  const first = await f.executePrepared({ action: "ledger", op: "list", limit: 1 }, "first");
  expect(first.details.cursor).toBeTruthy();
  f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(machine);
  commitChange(f.db, { ...f.owner, sessionId: "other" }, { op: "add", operationId: "other-add",
    goal: "Other owner work", doneWhen: "Done", next: "Check" });
  const second = await f.executePrepared({ action: "ledger", op: "list", limit: 1, cursor: first.details.cursor! }, "second");
  expect(second.isError, second.content[0].text).not.toBe(true);
  const updated = await f.execute({ action: "ledger", op: "update", id: first.details.rows[0].id,
    expectedRevision: 1, reason: "Changed", next: "New action" }, "update");
  expect(updated.isError, updated.content[0].text).not.toBe(true);
  const stale = await f.executePrepared({ action: "ledger", op: "list", limit: 1, cursor: first.details.cursor! }, "stale");
  expect(stale.isError).toBe(true);
  expect(stale.content[0].text).toMatch(/refresh/i);
});

it("keeps list paging across publication while invalidating a mixed FTS search", async () => {
  const f = await host(false);
  for (let i = 0; i < 2; i++) {
    const result = await f.execute({ ...add, goal: `Common goal ${i}` }, `add-${i}`);
    expect(result.isError, result.content[0].text).not.toBe(true);
  }
  const list = await f.executePrepared({ action: "ledger", op: "list", limit: 1 }, "list");
  const request = { action: "search" as const, query: "Common", kinds: ["ledger", "status"], limit: 1 };
  const search = await f.executePrepared(request, "search");
  expect(list.details.cursor).toBeTruthy();
  expect(search.details.cursor, search.content[0].text).toBeTruthy();
  const before = f.db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?").pluck().get(f.owner.project, sessionId);
  f.db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
    published_at,headline,unresolved,paused_count) VALUES ('published',?,?,1,'group',?,'2026-01-01T00:00:00.000Z','Common status',0,0)`)
    .run(f.owner.project, sessionId, before);
  f.db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES ('published',0,'overview',?)")
    .run(JSON.stringify({ kind: "overview", text: "Common status" }));
  expect(f.db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?").pluck().get(f.owner.project, sessionId)).toBe(before);
  const staleSearch = await f.executePrepared({ ...request, cursor: search.details.cursor! }, "search-next");
  expect(staleSearch.isError).toBe(true);
  const freshSearch = await f.executePrepared({ action: "search", query: "status", kinds: ["status"] }, "search-fresh");
  expect(freshSearch.isError, freshSearch.content[0].text).not.toBe(true);
  expect(JSON.stringify(freshSearch.details.rows)).toContain("Common status");
  const next = await f.executePrepared({ action: "ledger", op: "list", limit: 1, cursor: list.details.cursor! }, "list-next");
  expect(next.isError, next.content[0].text).not.toBe(true);
});

it("rejects a cursor after the parent activation and authority are replaced", async () => {
  const f = await host(false);
  for (let i = 0; i < 2; i++) await f.execute({ ...add, goal: `Own work ${i}` }, `add-${i}`);
  const first = await f.executePrepared({ action: "ledger", op: "list", limit: 1 }, "first");
  expect(first.details.cursor).toBeTruthy();
  f.gate.kind = "blocked";
  await expect(f.execute({ action: "ledger", op: "list", limit: 1, cursor: first.details.cursor })).rejects.toThrow(/ownership/i);
  f.gate.kind = "ordinary";
  await f.start();
  const second = await f.executePrepared({ action: "ledger", op: "list", limit: 1, cursor: first.details.cursor! }, "second");
  expect(second.isError).toBe(true);
  expect(second.content[0].text).toMatch(/refresh/i);
});

it("pages through twenty-two todos after a real v14 to v15 conversion", async () => {
  const f = await host(true, 22);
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

it.each([false, true])("continues a list immediately after the first page (converted=%s)", async converted => {
  const f = await host(converted);
  for (let i = 0; i < 21; i++) {
    const result = await f.execute({ ...add, goal: `Distinct goal ${i}` }, `add-${i}`);
    expect(result.isError, result.content[0].text).not.toBe(true);
  }
  const first = await f.execute({ action: "ledger", op: "list", limit: 20 }, "page-1");
  expect(first.details.cursor).toBeTruthy();
  const second = await f.execute({ action: "ledger", op: "list", limit: 20, cursor: first.details.cursor }, "page-2");
  expect(second.isError, second.content[0].text).not.toBe(true);
  expect(new Set([...first.details.rows, ...second.details.rows].map(row => row.id)).size).toBe(converted ? 22 : 21);
});
