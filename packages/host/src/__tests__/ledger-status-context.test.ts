import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { Db } from "@spider/db-core";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { readNotifications } from "../notifications/store";
import { expect, it, vi } from "vitest";
import * as reportRuntime from "../ledger/report-runtime";
import * as reportModel from "../ledger/report-model";
import { renderSpiderResult } from "../render-result";
import { fixture, add, sessionId } from "./ledger-parent-fixture";

const overview = { kind: "overview", text: "Verification is pending", unresolvedReviewCount: 0 };
const view = { action: "status", op: "view" } as const;

function section(db: Db) {
  // The fixture has added one work item. Its plucked primary key is TEXT NOT NULL.
  const id = db.prepare("SELECT id FROM ledger_work").pluck().get() as string;
  return { kind: "section", id, sourceRevision: 1, text: "Check delivery", referenceIds: [] };
}
const notices = (db: Db) => readNotifications(db, sessionId as SessionId, Date.now());

const preferences = { action: "status", op: "preferences" } as const;
const instructions = "Keep release blockers first.";

function persistentParent() {
  const f = fixture(15, false, true);
  const dir = join(f.ctx.cwd, "sessions");
  let manager = SessionManager.create(f.ctx.cwd, dir, { id: sessionId });
  manager.appendMessage({ role: "user", timestamp: 1, content: "Report progress" });
  Object.assign(f.ctx, { sessionManager: manager });
  f.actionCtx.pi.appendEntry = (type, data) => { manager.appendCustomEntry(type, data); };
  async function resume() {
    manager.appendCompaction("Earlier work", null, 20);
    manager = SessionManager.open(manager.getSessionFile()!, dir);
    Object.assign(f.ctx, { sessionManager: manager });
    await f.start();
  }
  return { f, resume };
}

const automaticHeadline = "The package is ready to test";

function automaticDraft(text = "Run the package checks") {
  const runtimes = vi.spyOn(reportRuntime, "createReportRuntime");
  const observed: unknown[] = [];
  const provider = reportModel.createReportModelProvider;
  vi.spyOn(reportModel, "createReportModelProvider").mockImplementation(options => ({
    ...provider(options),
    resolveModel: () => ({
      async section(_, prompt) {
        observed.push(JSON.parse(prompt).writingInstructions);
        return JSON.stringify({ text });
      },
      async overview(_, prompt) {
        observed.push(JSON.parse(prompt).writingInstructions);
        return JSON.stringify({ text: automaticHeadline, unresolvedReviewCount: 0 });
      },
    }),
  }));
  async function published() {
    const result = runtimes.mock.results.at(-1);
    if (result?.type !== "return" || !result.value) throw Error("Missing report runtime");
    await result.value.drain();
    return result.value;
  }
  return { observed, published };
}

it("uses the saved note in both stages of the next milestone after compaction and resume", async () => {
  const { f, resume } = persistentParent();
  const draft = automaticDraft();
  await f.start();
  const saved = await f.execute({ ...preferences, instructions }, "save");
  expect(saved.isError).not.toBe(true);
  await resume();
  expect((await f.executePrepared(preferences, "read")).content[0].text).toContain(instructions);
  expect(draft.observed).toEqual([]);
  expect(notices(f.db)).toEqual([]);
  await f.executePrepared(add, "ship");
  await draft.published();
  expect(draft.observed).toEqual([instructions, instructions]);
  const published = await f.executePrepared(view);
  expect(published.content[0].text).toContain(automaticHeadline);
  expect(JSON.stringify(published)).not.toContain(instructions);
  expect(notices(f.db)).toMatchObject([{ message: automaticHeadline }]);
});

it.each([false, true])("warns only the authorized parent about omitted instructions (resume: %s)", async resumeFirst => {
  const { f, resume } = persistentParent();
  f.ctx.hasUI = false;
  const notify = vi.spyOn(f.ctx.ui, "notify");
  // Escaping the section leaves space for the facts but not the note in the overview.
  const draft = automaticDraft("\\".repeat(3900));
  const longNote = instructions.padEnd(512, "x");
  await f.start();
  expect((await f.executePrepared({ ...preferences, instructions: longNote, table: true }, "save")).isError).not.toBe(true);
  await f.executePrepared(add, "ship");
  const runtime = await draft.published();
  expect(draft.observed).toEqual([longNote, undefined]);
  expect(notify).not.toHaveBeenCalled();
  const warning = /writing instructions/i;
  const denied = runtime.status(view, { sessionId: "other" });
  expect(denied.isError).toBe(true);
  expect(denied.text).not.toMatch(warning);
  const failed = await f.executePrepared({ ...view, cursor: "bad" });
  expect(failed.isError).toBe(true);
  expect(failed.content[0].text).not.toMatch(warning);
  const history = await f.executePrepared({ action: "status", op: "history" });
  expect(history.content[0].text).not.toMatch(warning);
  if (resumeFirst) await resume();
  const target = { ...view, reportId: history.details.rows[0].id, sectionId: section(f.db).id };
  const first = await f.executePrepared(target);
  expect(first.details.cursor).toBeTruthy();
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8192);
  expect(JSON.stringify(first)).not.toContain(instructions);
  expect(JSON.stringify(first.details)).not.toMatch(warning);
  expect(warning.test(first.content[0].text)).toBe(!resumeFirst);
  const again = await f.executePrepared(target);
  expect(again.content[0].text).not.toMatch(warning);
  expect(notices(f.db)).toMatchObject([{ message: automaticHeadline }]);
  expect(f.db.prepare("SELECT headline FROM ledger_publications").pluck().all()).toEqual([automaticHeadline]);
});

it("switches tables in both full readers without replacing a published parent draft", async () => {
  const { f, resume } = persistentParent();
  await f.start();
  await f.executePrepared(add, "ship");
  await f.executePrepared({ action: "status", op: "set", ownerRevision: 1, parts: [overview, section(f.db)] }, "write");
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text,
    bold: (text: string) => text, italic: (text: string) => text };
  async function readers() {
    const { content, details } = await f.executePrepared(view);
    const card = renderSpiderResult({ content, details }, { expanded: true }, theme,
      { args: view, iconStyle: "text" }).render(120).map(stripTerminalSequences).join("\n");
    const opened = f.commands.get("status")!.handler("", f.ctx);
    const screen = f.text();
    f.text("\x1b");
    await opened;
    return [card, screen];
  }
  await f.execute({ ...preferences, table: true }, "show");
  await resume();
  for (const text of await readers()) {
    expect(text).toMatch(/Workstream\s+State\s+Next action/i);
    expect(text).toContain(overview.text);
    expect(text).toContain("Check delivery");
  }
  await f.executePrepared({ ...preferences, table: false }, "hide");
  for (const text of await readers()) {
    expect(text).not.toMatch(/Workstream\s+State\s+Next action/i);
    expect(text).toContain(overview.text);
  }
  expect(f.db.prepare("SELECT version FROM ledger_publications").pluck().all()).toEqual([1]);
  expect(notices(f.db)).toHaveLength(1);
});

it("prepares registered status arguments before Pi validates and executes them", async () => {
  const f = fixture();
  await f.start();
  expect(f.tool.prepareArguments).toBeTypeOf("function");
  expect((await f.executePrepared(add, "ship")).details.rows).toHaveLength(1);
  const workSection = section(f.db);
  const direct = { action: "status", op: "set", ownerRevision: 1, parts: [overview, workSection] };
  expect(await f.executePrepared(direct, "write")).toMatchObject({ details: { requested: true } });
  const latest = await f.executePrepared({ ...view, version: 1 });
  expect(latest.content[0].text).toContain(overview.text);
  expect(latest.content[0].text).toContain(workSection.text);
  expect(latest.details.rows[0].info).toMatchObject({ version: 1 });
  expect(latest.details.rows[1].id).toBe(workSection.id);
  const committed = () => ({
    causes: f.db.prepare("SELECT event_id FROM ledger_report_causes ORDER BY event_id").all(),
    publications: f.db.prepare("SELECT version, headline FROM ledger_publications ORDER BY version").all(),
    pending: f.db.prepare("SELECT * FROM ledger_pending").all(),
    notices: notices(f.db),
    changes: f.opened[0].prepare("SELECT total_changes()").pluck().get(),
  });
  const before = committed();
  expect(before.causes).toContainEqual({ event_id: "status:write" });
  expect(before.publications).toEqual([{ version: 1, headline: overview.text }]);
  await expect(f.executePrepared({ ...view, version: null }, "invalid")).rejects.toThrow(/Validation failed/);
  expect(committed()).toEqual(before);
  expect(await f.executePrepared({ ...view, version: 1 })).toEqual(latest);
});
