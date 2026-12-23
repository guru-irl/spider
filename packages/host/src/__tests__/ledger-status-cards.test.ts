import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  openDb,
  installLedgerSchema,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished } from "vitest";
import { assertOwner, commitChange, fitReply, readReport } from "@spider/ledger";
import type { LedgerGrant } from "../ledger/authority";
import { createReportFlow, type ReportOutcome } from "../ledger/report-flow";
import { makeStatusAction } from "../ledger/status-action";
import { renderSpiderCall, renderSpiderResult } from "../render-result";
import { toToolResult } from "../result";

const theme = {
  fg: (_token: string, text: string) => text,
  bg: (_token: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
};
const plain = (lines: string[]) => lines.map(stripTerminalSequences).join("\n");
function card(op: string, reply: unknown, expanded = true, width = 120) {
  const { content, details, isError } = toToolResult(reply);
  return renderSpiderResult({ content, details }, { expanded }, theme,
    { args: { action: "status", op }, iconStyle: "text", isError }).render(width);
}

function fixture(label = "Build log", goal = "Ship cache") {
  const machine = "11111111-1111-4111-8111-111111111111";
  const tree = createReplica("worktree", machine);
  const jobs: Promise<ReportOutcome>[] = [];
  const lifetime = new AbortController();
  onTestFinished(async () => {
    lifetime.abort();
    await Promise.allSettled(jobs);
    tree.close();
  });
  const { db } = tree;
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  const owner = { project: tree.storeKey, sessionId: "parent" } as const;
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  const grant: LedgerGrant = { db, owner, reader: { kind: "parent", owner, indexRevision: 1 }, assertCanWrite: () => assertOwner(db, owner) };
  const flow = createReportFlow(grant, {
    historyDbPath: db.raw.name, noticeAuthor: () => "Quill", signal: lifetime.signal, maxTurns: 1, timeoutMs: 30_000,
    skills: { "status-report": "Report", "show-me-your-work": "Evidence", unslop: "Edit", bro: "Plain" },
    resolveModel: () => undefined, track: job => jobs.push(job),
  });
  const handle = makeStatusAction(grant, () => grant, flow);
  const call = (op: string, fields: Record<string, unknown> = {}, toolCallId = op) => handle({ action: "status", op, ...fields }, { sessionId: "parent", toolCallId });
  let work = commitChange(db, owner, { op: "add", operationId: "add", goal, doneWhen: "Verified", next: "Review logs",
    references: [{ kind: "check", label, destination: "https://example.org/build" }] });
  const referenceIds = db.prepare("SELECT id FROM ledger_references WHERE work_id=?").pluck().all(work.id);
  async function publish(text: string) {
    if (jobs.length) work = commitChange(db, owner, { op: "record", operationId: text, id: work.id,
      expectedRevision: work.revision, checkpoint: text });
    const receipt = call("set", { ownerRevision: work.ownerRevision, parts: [
      { kind: "overview", text, unresolvedReviewCount: 0 },
      { kind: "section", id: work.id, sourceRevision: work.revision, text: "Tests passed", referenceIds },
    ] }, `publish-${work.revision}`);
    expect(await jobs.at(-1)).toMatchObject({ status: "published" });
    return receipt;
  }
  return { call, publish, grant, sectionId: work.id, jobs, referenceIds };
}

it("shows one dated publication, its overview, work, next action and linked evidence without JSON", async () => {
  const { call, publish } = fixture();
  const receipt = plain(card("set", await publish("Ready for review")));
  expect(receipt).toContain("Report requested.");
  expect(receipt).not.toMatch(/published|saved/i);
  const view = call("view");
  const summary = plain(card("view", view, false));
  expect(summary).toContain("Ready for review");
  expect(summary).toContain("Tests passed");
  expect(summary).not.toMatch(/example.org|"kind"/);
  const body = plain(card("view", view));
  expect(body.match(/v1 published .*Z, newer facts: no/g)).toHaveLength(1);
  for (const value of ["Ready for review", "Ship cache", "Tests passed", "Next: Review logs", "Build log", "https://example.org/build"]) {
    expect(body).toContain(value);
  }
  expect(body).not.toMatch(/"kind"|sourceRevision|referenceIds/);
});

it("points refresh to the version that already covers the latest changes", async () => {
  const { call, publish, jobs, grant: { db } } = fixture();
  await publish("Review complete");
  const writer = openDb(db.raw.name);
  onTestFinished(() => writer.close());
  db.pragma("busy_timeout = 0");
  const reply = writer.transaction(() => call("refresh"), "immediate")();
  expect(reply.text).toContain("Report v1 is current. Use status view");
  expect(plain(card("refresh", reply))).toContain("Report v1 is current.");
  expect(jobs).toHaveLength(1);
});

it("distinguishes requests, replays, empty pages, incomplete coverage and errors", () => {
  const { call, grant } = fixture();
  expect(plain(card("refresh", call("refresh")))).toContain("Report requested.");
  expect(plain(card("refresh", call("refresh")))).toContain("No new report requested.");
  expect(plain(card("view", call("view")))).toContain("No matching published report.");
  grant.reader.incomplete = true;
  expect(plain(card("history", call("history")))).toContain("Incomplete results.");
  const failed = plain(card("view", call("view", { version: 0 })));
  expect(failed).toContain("Invalid status request");
  expect(failed).not.toMatch(/no matching|requested/i);
});

it("keeps history newest first with freshness per version and no opaque row labels", async () => {
  const { call, publish } = fixture();
  await publish("Planning");
  await publish("Ready");
  const history = call("history");
  const body = plain(card("history", history));
  expect(body).toMatch(/v2 published .*Z, newer facts: no[\s\S]*Ready[\s\S]*v1 published .*Z, newer facts: yes[\s\S]*Planning/);
  for (const row of history.details.rows) expect(body).not.toContain(row.id);
});

it("keeps review and pause counts visible and labels a correction once", async () => {
  const { call, publish } = fixture();
  await publish("Corrected");
  const view = call("view");
  for (const row of view.details.rows) {
    row.info = { ...row.info, unresolvedReviewCount: 3, pausedCount: 2, corrects: "earlier-report" };
  }
  const body = plain(card("view", view));
  expect(body.match(/3 unresolved reviews/g)).toHaveLength(1);
  expect(body).toContain("2 paused");
  expect(body).toContain("Corrects earlier-report");
});

it("keeps first and last evidence fragments and signals continuation without exposing the cursor", async () => {
  const { call, publish, sectionId } = fixture(`Start ${"a".repeat(2400)} End`);
  await publish("Review");
  const reportId = call("history").details.rows[0].id;
  const first = call("view", { reportId, sectionId });
  expect(first.details.cursor).toBeTruthy();
  for (const expanded of [false, true]) {
    const body = plain(card("view", first, expanded));
    expect(body).toMatch(/more/i);
    expect(body.replace(/\s/gu, "")).not.toContain(first.details.cursor!);
  }
  expect(plain(card("view", first))).toMatch(/fragment[\s\S]*Start/i);
  const replay = plain(card("view", first.text));
  expect(replay.replace(/\s/gu, "")).not.toContain(first.details.cursor!);
  expect(replay).toMatch(/more available/i);
  const last = call("view", { reportId, sectionId, cursor: first.details.cursor });
  expect(last.details.cursor).toBeUndefined();
  expect(plain(card("view", last))).toMatch(/fragment[\s\S]*End[\s\S]*example.org/i);
});

it("cleans decoded terminal controls, bidi overrides and line breaks at narrow widths", async () => {
  const { call, publish } = fixture("Build\u001b]52;c;bad\u0007 log\u202e");
  await publish("Ready\u001b[31m now\u001b[0m\nReview\u2066");
  const view = call("view");
  for (const width of [1, 8, 35, 80]) {
    const lines = card("view", view, true, width);
    expect(lines.every(row => visibleWidth(row) <= width)).toBe(true);
    expect(lines.join("")).not.toMatch(/\u001b\[31m|\u001b\]|\u0007|\u202e|\u2066|\n/);
    if (width === 80) expect(plain(lines)).toContain("Build log");
  }
});

it("labels only status operations and safe version numbers, never payloads or cursor values", () => {
  for (const op of ["history", "refresh", "view", "set", "pr", "preferences", "unknown"]) {
    const component = renderSpiderCall({ action: "status", op, version: 7, sub: "private", cursor: "secret", reportId: "hidden",
      instructions: "private writing request" },
      theme, { titleDetails: [{ text: "payload", agent: false }] });
    const label = plain(component.render(90));
    if (op !== "unknown") expect(label).toContain(op);
    if (op === "view") expect(label).toContain("v7");
    expect(label).not.toMatch(/secret|payload|private|hidden|unknown/);
    expect("handleInput" in component).toBe(false);
  }
});

it("leaves earlier status text, PR receipts and decisions independent", () => {
  expect(plain(card("set", "Saved status report 7.\nCache planning\nNow:\n- Measure writes\nNext:\n- Compare options")))
    .toContain("report 7 · Cache planning");
  expect(plain(card("pr", "No pull requests."))).toContain("No pull requests.");
  const decision = renderSpiderResult(toToolResult("Posted D1: Cache strategy"), { expanded: true }, theme,
    { args: { action: "ask", op: "post" } });
  expect(plain(decision.render(80))).toContain("D1 posted · Cache strategy");
});

it("draws published facts, including a pause and an absent next action, only in the expanded view", async () => {
  const { call, grant, sectionId, jobs, referenceIds } = fixture();
  const { db, owner, reader } = grant;
  const add = (goal: string) => commitChange(db, owner, { op: "add", operationId: goal, goal, doneWhen: "Done", next: "Old action" });
  const hold = add("界面\u001b[31m checks\u001b[0m\u202e");
  const pause = commitChange(db, owner, { op: "pause", operationId: "hold", id: hold.id, expectedRevision: 1,
    reason: "Not ready", resumeWhen: "After\nrelease" });
  const old = add("Retire beta");
  const started = commitChange(db, owner, { op: "record", operationId: "start", id: old.id, expectedRevision: 1, checkpoint: "Ready" });
  const end = commitChange(db, owner, { op: "deliver", operationId: "finish", id: old.id, expectedRevision: started.revision,
    outcome: "Retired", verification: { kind: "check", label: "Verified", destination: "receipt" } });
  call("set", { ownerRevision: end.ownerRevision, parts: [
    { kind: "overview", text: "Plain overview", unresolvedReviewCount: 0 },
    { kind: "section", id: sectionId, sourceRevision: 1, text: "Plain detail", referenceIds },
    { kind: "section", id: pause.id, sourceRevision: pause.revision, text: "On hold", referenceIds: [] },
    { kind: "section", id: end.id, sourceRevision: end.revision, text: "Stopped",
      referenceIds: db.prepare("SELECT id FROM ledger_references WHERE work_id=?").pluck().all(end.id) },
  ] });
  expect(await jobs.at(-1)).toMatchObject({ status: "published" });
  commitChange(db, owner, { op: "update", operationId: "edit", id: sectionId, expectedRevision: 1,
    reason: "New plan", goal: "Live work", next: "Live action" });
  const report = fitReply(readReport(db, reader, 1, undefined, true));
  const wide = plain(card("view", report));
  const lines = wide.split("\n").filter(line => line.trim());
  expect(lines[0]).toContain("newer facts: yes");
  expect(lines.slice(1, 9).map(line => line.trim().replace(/ +/gu, " "))).toEqual([
    "1 paused", "Plain overview", "Workstream State Next action", "Ship cache Next Review logs",
    "界面 checks Paused After release", "Retire beta Delivered None recorded", "next · Ship cache", "Plain detail",
  ]);
  const [header, first, second, third] = lines.slice(3);
  const column = (line: string, value: string) => visibleWidth(line.slice(0, line.indexOf(value)));
  for (const [row, state, action] of [[first, "Next", "Review logs"], [second, "Paused", "After release"], [third, "Delivered", "None recorded"]]) {
    expect(column(row, state)).toBe(column(header, "State"));
    expect(column(row, action)).toBe(column(header, "Next action"));
  }
  for (const width of [1, 8, 32, 62, 120]) {
    const lines = card("view", report, true, width);
    expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
    expect(lines.join("")).not.toMatch(/Live work|Live action|\u001b\[31m|\u202e|\n/);
    if (width === 32) expect(plain(lines)).toMatch(/Workstream: 界面 checks\s+State: Paused\s+Next action: After release/);
  }
  const normal = call("view", { version: 1 });
  expect(plain(card("view", normal))).not.toContain("Workstream");
  expect(card("view", report, false)).toEqual(card("view", normal, false));
  expect(fitReply(readReport(db, reader, 1, undefined, false)).details).toEqual(normal.details);
  expect(plain(card("history", call("history")))).not.toContain("Workstream");
  expect(fitReply(readReport(db, { kind: "worker" }, 1, undefined, true)).isError).toBe(true);
});

it("counts bounded table fields once across byte and storage splits without losing publication text", async () => {
  const goal = `Build ${"界".repeat(2200)} tail`;
  const { call, grant: { db, reader }, publish, sectionId } = fixture("Last link", goal);
  await publish("Plain overview");
  const reportId = call("history").details.rows[0].id;
  const selector = { reportId, sectionId };
  let cursor: string | undefined;
  let text = "";
  for (let i = 0; i < 8; i++) {
    const page = fitReply(readReport(db, reader, selector, cursor, true), 8192 - 1024);
    expect(page.isError).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192 - 1024);
    const row = page.details.rows[0];
    const rendered = plain(card("view", page));
    if (!cursor) {
      expect(rendered).toMatch(/Workstream +State +Next action\s+Build +.*Next +Review logs[\s\S]*Section fragment:/);
      expect(row.text).not.toContain("Review logs");
      expect(row.info?.workstream).toMatch(/^Build 界{1,160}…$/u);
      expect(page.details.cursor).toBeTruthy();
    } else {
      expect(row.info).not.toHaveProperty("workstream");
      expect(rendered).not.toContain("Workstream");
    }
    text += row.text;
    cursor = page.details.cursor;
    if (!cursor) break;
    expect(rendered).toContain("More available");
    expect(rendered.replace(/\s/gu, "")).not.toContain(cursor);
  }
  expect(cursor).toBeUndefined();
  expect(JSON.parse(text)).toMatchObject({ goal, nextAction: "Review logs", references: [{ label: "Last link" }] });
});
