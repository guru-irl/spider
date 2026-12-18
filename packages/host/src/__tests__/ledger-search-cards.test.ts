import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  installLedgerSchema,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished } from "vitest";
import { runSearch } from "../../../context/src/actions/search";
import type { LedgerSearchPort } from "../../../context/src/search";
import { fitReply, searchLedger, commitChange } from "@spider/ledger";
import { renderSpiderCall, renderSpiderResult } from "../render-result";
import { toToolResult } from "../result";

const theme = {
  fg: (_token: string, text: string) => text,
  bg: (_token: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
};
const plain = (lines: string[]) => lines.map(stripTerminalSequences).join("\n");
const compact = (lines: string[]) => plain(lines).replace(/\s+/gu, " ");

function fixture() {
  const machine = "11111111-1111-4111-8111-111111111111";
  const tree = createReplica("worktree", machine);
  onTestFinished(() => tree.close());
  const repo = createReplica("repo", machine);
  onTestFinished(() => repo.close());
  const { db } = tree;
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  const owner = { project: tree.storeKey, sessionId: "parent", home: "native" } as const;
  db.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES ('parent','needle session',1,?)").run(machine);
  db.exec("INSERT INTO sessions_fts(id,name,summary) VALUES ('parent','needle session','needle summary')");
  commitChange(db, owner, { op: "add", operationId: "add", goal: "needle work goal", doneWhen: "Verified", next: "Check",
    references: [{ kind: "check", label: "needle evidence", destination: "https://example.org/check" }] });
  for (const [version, text] of [[1, "needle earlier milestone"], [2, "needle later milestone"]] as const) {
    const id = `report-${version}`;
    db.transaction(() => {
      db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
        published_at,headline,unresolved,paused_count) VALUES (?,?,'parent',?,?,1,?,'',0,0)`)
        .run(id, owner.project, version, `group-${version}`, `2026-02-0${version}T10:11:12.000Z`);
      const insert = db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES (?,?,?,?)");
      insert.run(id, 0, "overview", JSON.stringify({ kind: "overview", text: "" }));
      insert.run(id, 1, "summary", JSON.stringify({ kind: "section", text, references: [] }));
      db.prepare("INSERT INTO ledger_notice_intents(publication_id) VALUES (?)").run(id);
    })();
  }
  const reader = { kind: "parent", owner, indexRevision: 1, incomplete: true } as const;
  const ledgerSearch: LedgerSearchPort = query => {
    const page = searchLedger(db, reader, query);
    return (budget, limit) => fitReply("error" in page ? page : { ...page, limit }, budget);
  };
  return { db, repoDb: repo.db, cwd: tree.root, ledgerSearch };
}

function card(result: unknown, expanded = false) {
  return renderSpiderResult(result, { expanded }, theme, { args: { action: "search", query: "needle" }, iconStyle: "text" });
}
function envelope(result: Awaited<ReturnType<typeof runSearch>>) {
  return toToolResult({ text: result.text, details: { rows: result.details, cursor: result.cursor, incomplete: result.incomplete }, isError: result.isError });
}
function call(args: Record<string, unknown>, width = 120) {
  return renderSpiderCall({ action: "ledger", ...args }, theme, { iconStyle: "text" }).render(width);
}

it("renders actual scoped work and historical status hits with their detail targets", async () => {
  const ctx = fixture();
  const result = await runSearch({ query: "needle", kinds: ["ledger", "status"], limit: 20 }, ctx);
  const work = result.details.find(hit => hit.kind === "ledger" && hit.info?.source === "work");
  const status = result.details.find(hit => hit.kind === "status" && hit.info?.reportId === "report-1");
  const reference = result.details.find(hit => hit.kind === "ledger" && hit.info?.source === "reference");
  expect(work?.snippet).toContain("needle work goal");
  expect(reference?.snippet).toContain("needle evidence");
  expect(status?.info).toMatchObject({ sectionId: "summary", version: 1, coveredRevision: 1, sessionId: "parent" });
  const body = card(envelope(result), true);
  const out = plain(body.render(160));
  expect(out).toContain("needle work goal");
  expect(out).toContain("needle earlier milestone");
  expect(out).toContain(String(work?.info?.workId));
  expect(out).toContain("report-1");
  expect(out).toContain("summary");
  expect(out).toMatch(/version\s*1/i);
  expect(out).toContain("Revision: 1");
  expect(out).toContain(String(reference?.id));
  expect(out).toMatch(/incomplete/i);
  expect("handleInput" in body).toBe(false);
});

it("renders each scoped continuation and incomplete coverage at narrow widths without the cursor", async () => {
  const ctx = fixture();
  const first = await runSearch({ query: "needle", kinds: ["status"], limit: 1 }, ctx);
  expect(first.cursor).toBeTruthy();
  const second = await runSearch({ query: "needle", kinds: ["status"], limit: 1, cursor: first.cursor }, ctx);
  expect(second.details).toHaveLength(1);
  expect(second.details[0].info?.reportId).not.toBe(first.details[0].info?.reportId);
  const mixed = await runSearch({ query: "needle", kinds: ["status", "session"], limit: 2 }, ctx);
  expect(mixed.details.map(hit => hit.kind)).toEqual(expect.arrayContaining(["status", "session"]));
  const mixedBody = plain(card(envelope(mixed), true).render(120));
  expect(mixedBody).toContain("needle session");
  expect(mixedBody).toContain(mixed.details.find(hit => hit.kind === "status")!.snippet);
  const mixedNext = await runSearch({ query: "needle", kinds: ["status", "session"], limit: 2, cursor: mixed.cursor }, ctx);
  expect(mixedNext.details.some(hit => hit.kind === "session")).toBe(false);
  for (const expanded of [false, true]) {
    for (const width of [1, 4, 8, 12, 20, 30, 80]) {
      expect(card(envelope(first), expanded).render(width).every(line => visibleWidth(line) <= width)).toBe(true);
    }
    const lines = card(envelope(first), expanded).render(20);
    expect(lines.every(line => visibleWidth(line) <= 20)).toBe(true);
    expect(compact(lines)).toMatch(/incomplete/i);
    expect(plain(lines)).toContain("▲");
    expect(compact(lines)).toMatch(/more available/i);
    expect(plain(lines)).not.toContain(first.cursor);
    const next = plain(card(envelope(second), expanded).render(120));
    expect(next).toContain(second.details[0].snippet);
    expect(next).not.toContain(first.details[0].snippet);
  }
});

it("distinguishes empty partial coverage from a complete empty search", () => {
  for (const expanded of [false, true]) {
    const partial = compact(card({ details: { rows: [], incomplete: true } }, expanded).render(20));
    expect(partial).toMatch(/incomplete/i);
    expect(partial).toMatch(/available coverage/i);
    expect(compact(card({ details: { rows: [] } }, expanded).render(80))).toMatch(/no results/i);
  }
});

it("keeps ordinary array hits and saved text-only search output", () => {
  const old = [{ kind: "content", id: "old", title: "Old guide", snippet: "needle old snippet", source: "docs/guide.md" }];
  const out = plain(card({ details: old }).render(100));
  expect(out).toContain("Old guide");
  expect(out).toContain("needle old snippet");
  expect(out).toContain("docs/guide.md");
  const saved = card({ content: [{ type: "text", text: "Saved historical search text" }] }, true);
  expect(plain(saved.render(80))).toContain("Saved historical search text");
  expect("handleInput" in saved).toBe(false);
});

it("shows a scoped error instead of reporting an empty result", () => {
  const result = { content: [{ type: "text", text: "Refresh the original search." }], details: { rows: [] }, isError: true };
  for (const expanded of [false, true]) {
    const body = renderSpiderResult(result, { expanded }, theme, { args: { action: "search" }, isError: true, iconStyle: "text" });
    const out = plain(body.render(80));
    expect(out).toContain("Refresh the original search.");
    expect(out).not.toMatch(/no results/i);
  }
});

it("labels Ledger calls with only recognized operations and public selectors", () => {
  const safe = plain(call({ op: "field", id: "L42", field: "next", cursor: "cursor-secret", goal: "payload-secret" }));
  expect(safe).toContain("field");
  expect(safe).toContain("L42");
  expect(safe).toContain("next");
  expect(safe).not.toMatch(/cursor-secret|payload-secret/);
  const id = "12345678-1234-4234-8234-123456789abc";
  expect(plain(call({ op: "view", id }))).toContain(id);
  const unsafe = plain(call({ op: "record", id: "/private/ledger.db", field: "../../secret", reason: "secret payload", cursor: "secret-cursor" }));
  expect(unsafe).toContain("record");
  expect(unsafe).not.toMatch(/private|secret|ledger\.db/);
  const unknown = plain(call({ op: "/private/path", id: "L42", sub: "secret-payload" }));
  expect(unknown).not.toMatch(/private|secret|L42/);
  const component = renderSpiderCall({ action: "ledger", op: "view", id: "L42" }, theme,
    { titleDetails: [{ text: "/private/secret", agent: false }] });
  expect(plain(component.render(120))).not.toContain("/private/secret");
  expect("handleInput" in component).toBe(false);
});

it("strips injected terminal controls from scoped search fields", () => {
  const result = { details: { rows: [{ kind: "status", id: "report", key: "status:report", title: "safe\u001b[31m title\u001b[0m", snippet: "needle \u001b]52;c;c2VjcmV0\u0007safe", info: { source: "status\n\u202eother", reportId: "report", sectionId: "summary", version: 1, coveredRevision: 1 } }] } };
  for (const expanded of [false, true]) {
    const lines = card(result, expanded).render(80);
    expect(lines.join("\n")).not.toMatch(/\u001b\[31m|\u001b\]|\u0007|\u202e/);
    expect(lines.every(line => !line.includes("\n"))).toBe(true);
    expect(plain(lines)).toContain("safe");
  }
});
