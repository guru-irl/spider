import { expect, it, onTestFinished } from "vitest";
import {
  installLedgerSchema,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import {
  fitReply,
  previous,
  previousRow,
  readReport,
  publishReport,
  unresolved,
  requestReport,
  leaseSnapshot,
  submitDraft,
  searchLedger,
  type Reader,
  commitChange,
} from "@spider/ledger";
import { callerRunScope, runSearch, runSessionSearch } from "../actions/search";
import type { LedgerSearchPort } from "../search";
import { seedConversation } from "./helpers/conversations";

function setup() {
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
  const owner = { project: tree.storeKey, sessionId: "parent" } as const;
  for (const session of ["parent", "other"]) {
    db.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES (?, 'needle session', 1, ?)").run(session, machine);
    commitChange(db, { ...owner, sessionId: session }, { op: "add", operationId: "add", goal: `needle goal ${session}`,
      doneWhen: "Verified", next: "Check" });
  }
  db.exec("INSERT INTO sessions_fts(id,name,summary) VALUES ('parent','needle session','summary')");
  const versions = new Map<string, number>();
  // Imported publications retain their original immutable sections; the schema triggers index them.
  const publish = (id: string, text: string, session = "parent", time = "2026-01-01T00:00:00.000Z") => {
    const version = (versions.get(session) ?? 0) + 1;
    db.transaction(() => {
      db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
        published_at,headline,unresolved,paused_count,corrects) VALUES (?,?,?,?,?,1,?,'',0,0,NULL)`)
        .run(id, owner.project, session, version, `group:${id}`, time);
      const insert = db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES (?,?,?,?)");
      insert.run(id, 0, "overview", JSON.stringify({ kind: "overview", text: "", version, publishedAt: time,
        coveredRevision: 1, unresolvedReviewCount: 0, pausedCount: 0, corrects: null }));
      insert.run(id, 1, "summary", JSON.stringify({ kind: "section", id: "summary", sourceRevision: 1, text,
        goal: "Sample goal", state: "ongoing", nextAction: "Check", blocker: null, reason: null,
        waitingFor: null, resumeWhen: null, outcome: null, decisionIds: [],
        references: [{ id: `link:${id}`, eventId: `event:${id}`, revision: 1, kind: "check", role: "evidence",
          state: null, label: `Link ${id}`, destination: `https://example.org/${id}`,
          dependencyOwner: null, requiredOutcome: null }] }));
      db.prepare("INSERT INTO ledger_notice_intents(publication_id,acknowledged_at) VALUES (?,NULL)").run(id);
    })();
    versions.set(session, version);
  };
  publish("private", "needle secret", "other");
  const reader = { kind: "parent", owner, indexRevision: 1 } as const;
  function grant(scope: Reader): LedgerSearchPort {
    return query => {
      const page = searchLedger(db, scope, query);
      return (budget, limit) => fitReply("error" in page ? page : { ...page, limit }, budget);
    };
  }
  return { ctx: { db, repoDb: repo.db, cwd: tree.root, ledgerSearch: grant(reader) }, publish, grant, reader };
}

function check(result: Awaited<ReturnType<typeof runSearch>>) {
  const wire = { content: [{ type: "text", text: result.text }], details: { rows: result.details,
    cursor: result.cursor, incomplete: result.incomplete }, isError: result.isError ?? false };
  expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(8192);
  expect(JSON.stringify(result)).not.toMatch(/needle secret|goal other|private/);
  if (result.cursor) expect(result.text).toContain(result.cursor);
  return result;
}

it("searches status through the installed publication schema", () => {
  const { ctx, reader } = setup();
  const reply = fitReply(searchLedger(ctx.db, reader, { query: "absent", kind: "status" }));
  expect(reply.isError).toBeUndefined();
  expect(reply.details.rows).toEqual([]);
});

it("keeps the historical report and section in both search routes, without opening a catalog store", async () => {
  const { ctx, publish } = setup();
  publish("v1", "needle milestone");
  publish("v2", "latest update");
  const args = { query: "needle", kinds: ["status"] };
  const repo = check(await runSearch(args, ctx));
  expect(repo.details).toMatchObject([{ kind: "status", snippet: expect.stringContaining("needle milestone"),
    info: { sessionId: "parent", reportId: "v1", sectionId: "summary" } }]);
  const session = check(runSessionSearch({ ...args, session: "parent" }, undefined,
    () => { throw new Error("unexpected worktree lookup"); }, undefined, ctx.ledgerSearch));
  expect(session.details).toEqual(repo.details);
  for (const selector of [{}, { session: "parent" }]) {
    const work = check(await runSearch({ ...selector, query: "needle", kinds: ["ledger"] }, ctx));
    expect(work.details).toContainEqual(expect.objectContaining({ kind: "ledger", snippet: "needle goal parent" }));
    expect(work.text).not.toContain("milestone");
    expect(work.text).toContain("parent");
    expect(work.text).toContain(work.details.find(hit => hit.info?.source === "work")!.info!.time);
    const defaults = check(await runSearch({ ...selector, query: "needle" }, ctx));
    expect(defaults.details.map(hit => hit.kind)).toEqual(expect.arrayContaining(["ledger", "status", "session"]));
  }
});

it("filters imported historical reports by their original UTC dates in both routes", async () => {
  const { ctx, publish, reader, grant } = setup();
  publish("v1", "needle milestone", "parent", "2026-02-01T10:11:12.123Z");
  publish("v2", "needle milestone", "parent", "2026-02-02T10:11:12.345Z");
  publish("v3", "needle milestone", "parent", "2026-02-03T00:00:00.000Z");
  const args = { query: "needle", kinds: ["status"], since: "2026-02-02", until: "2026-02-03" };
  const repo = check(await runSearch(args, ctx));
  const session = check(runSessionSearch({ ...args, session: "parent" }, undefined, undefined, undefined, ctx.ledgerSearch));
  expect(session.details).toEqual(repo.details);
  expect(repo.details).toMatchObject([{ kind: "status", info: { reportId: "v2", sectionId: "summary",
    version: 2, coveredRevision: 1, time: "2026-02-02T10:11:12.345Z" } }]);
  expect(repo.text).toContain("2026-02-02T10:11:12.345Z");
  const detail = fitReply(readReport(ctx.db, reader, { reportId: "v2", sectionId: "summary" }));
  expect(detail.isError).toBeUndefined();
  expect(detail.details.rows).toHaveLength(1);
  expect(detail.details.rows[0].info).toMatchObject({ version: 2, publishedAt: "2026-02-02T10:11:12.345Z" });
  expect(JSON.parse(detail.details.rows[0].text).references[0].destination).toBe("https://example.org/v2");
  expect(fitReply(readReport(ctx.db, reader, { reportId: "private", sectionId: "summary" })).details.rows).toEqual([]);
  expect(fitReply(readReport(ctx.db, { kind: "worker" }, { reportId: "v2", sectionId: "summary" })).isError).toBe(true);
  expect(check(await runSearch({ ...args, session: "other" }, ctx)).details).toEqual([]);
  expect(check(await runSearch(args, { ...ctx, ledgerSearch: grant({ kind: "worker" }) })).isError).toBe(true);
});

it("returns the original timestamp and detail for an actually published report", async () => {
  const { ctx, reader } = setup();
  const work = ctx.db.prepare("SELECT id,revision FROM ledger_work WHERE project=? AND session_id=?")
    .get(reader.owner.project, reader.owner.sessionId) as { id: string; revision: number };
  const ports = { previous, previousRow, unresolved, isCurrentRun: () => true };
  const request = requestReport(ctx.db, reader.owner, { eventId: "milestone", ready: true });
  const snapshot = leaseSnapshot(ctx.db, reader.owner, request, "reporter", ports);
  submitDraft(snapshot, { kind: "overview", text: "Progress", unresolvedReviewCount: 0 });
  submitDraft(snapshot, { kind: "section", id: work.id, sourceRevision: work.revision,
    text: "Publication marker", referenceIds: [] });
  const published = publishReport(ctx.db, reader.owner, { snapshot });
  const args = { query: "marker", kinds: ["status"], since: published.publishedAt,
    until: new Date(Date.parse(published.publishedAt) + 1).toISOString() };
  for (const selector of [{}, { session: "parent" }]) {
    const result = check(await runSearch({ ...args, ...selector }, ctx));
    expect(result.details).toMatchObject([{ info: { reportId: published.publicationId, sectionId: work.id,
      time: published.publishedAt, version: published.version, coveredRevision: published.coveredRevision } }]);
    const detail = fitReply(readReport(ctx.db, reader, { reportId: published.publicationId, sectionId: work.id }));
    expect(detail.details.rows[0].info?.publishedAt).toBe(published.publishedAt);
    expect(JSON.parse(detail.details.rows[0].text).text).toBe("Publication marker");
  }
});

it("binds both original date selectors to each scoped continuation", async () => {
  const { ctx, publish } = setup();
  for (let i = 1; i <= 3; i++) publish(`v${i}`, "needle", "parent", `2026-02-0${i}T00:00:00.000Z`);
  for (const session of [undefined, "parent"]) {
    const args = { query: "needle", kinds: ["status"], session, since: "2026-02-01", until: "2026-02-04", limit: 1 };
    const first = check(await runSearch(args, ctx));
    expect(first.details).toMatchObject([{ info: { reportId: "v1" } }]);
    expect(first.cursor).toBeTruthy();
    const next = { ...args, cursor: first.cursor };
    expect(check(await runSearch(next, ctx)).details).toMatchObject([{ info: { reportId: "v2" } }]);
    for (const changed of [{ since: "2026-02-02" }, { until: "2026-02-03" },
      { since: "2026-02-01T00:00:00Z" }, { until: undefined }]) {
      const invalid = check(await runSearch({ ...next, ...changed }, ctx));
      expect(invalid.isError).toBe(true);
      expect(invalid.details).toEqual([]);
    }
  }
});

it("reauthorizes dated continuations and historical detail when the reader is no longer a parent", async () => {
  for (const session of [undefined, "parent"]) {
    const { ctx, publish, reader } = setup();
    publish("v1", "needle", "parent", "2026-02-01T00:00:00.000Z");
    publish("v2", "needle", "parent", "2026-02-02T00:00:00.000Z");
    const args = { query: "needle", kinds: ["status"], session, since: "2026-02-01", limit: 1 };
    const first = check(await runSearch(args, ctx));
    expect(first.details).toMatchObject([{ info: { reportId: "v1", sectionId: "summary" } }]);
    expect(first.cursor).toBeTruthy();
    const target = { reportId: "v1", sectionId: "summary" };
    expect(fitReply(readReport(ctx.db, reader, target)).details.rows).toHaveLength(1);
    ctx.db.prepare("UPDATE sessions SET parent_session_id='other' WHERE id='parent'").run();
    const denied = check(await runSearch({ ...args, cursor: first.cursor }, ctx));
    expect(denied.isError).toBe(true);
    expect(denied.details).toEqual([]);
    const detail = fitReply(readReport(ctx.db, reader, target));
    expect(detail.isError).toBe(true);
    expect(detail.details.rows).toEqual([]);
  }
});

it("applies date windows to ledger and status together and rejects invalid selectors", async () => {
  const { ctx, publish, reader } = setup();
  publish("v1", "nextmarker report", "parent", "2026-02-02T12:00:00.000Z");
  ctx.db.prepare("UPDATE ledger_work SET next='nextmarker', updated_at=? WHERE project=? AND session_id=?")
    .run("2026-02-02T00:00:00.000Z", reader.owner.project, reader.owner.sessionId);
  for (const session of [undefined, "parent"]) {
    const args = { query: "nextmarker", session, since: "2026-02-02", until: "2026-02-03" };
    const work = check(await runSearch({ ...args, kinds: ["ledger"] }, ctx));
    expect(work.details).toMatchObject([{ kind: "ledger", info: { source: "work", time: "2026-02-02T00:00:00.000Z" } }]);
    const mixed = check(await runSearch({ ...args, kinds: ["ledger", "status"] }, ctx));
    expect(mixed.details.map(hit => hit.kind).sort()).toEqual(["ledger", "status"]);
    for (const bad of [{ since: "2026-02-30" }, { until: "2026-02-03T00:00:00+01:00" }, { since: 42 }]) {
      const invalid = check(await runSearch({ ...args, kinds: ["status"], ...bad }, ctx));
      expect(invalid.isError).toBe(true);
      expect(invalid.details).toEqual([]);
    }
  }
});

it("fits and continues large dated ledger and status results in both scopes", async () => {
  const { ctx, publish } = setup();
  const ids = Array.from({ length: 12 }, (_, i) => `report-${String(i).padStart(2, "0")}`);
  for (const id of ids) publish(id, `bigmarker ${'🌙\n"\\\t'.repeat(48)}`, "parent", "2026-02-02T00:00:00.000Z");
  publish("excluded", "bigmarker", "parent", "2026-01-01T00:00:00.000Z");
  for (const session of [undefined, "parent"]) {
    const args = { query: "bigmarker", kinds: ["ledger", "status"], session,
      since: "2026-02-02", until: "2026-02-03", limit: 20 };
    const seen: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = check(await runSearch({ ...args, cursor }, ctx));
      expect(page.isError).toBeUndefined();
      expect(page.details.length).toBeGreaterThan(0);
      seen.push(...page.details.map(hit => hit.info?.reportId));
      expect(seen.length).toBeLessThanOrEqual(ids.length);
      cursor = page.cursor;
      if (seen.length < ids.length) expect(cursor).toBeTruthy();
    } while (cursor);
    expect(seen).toEqual(ids);
  }
});

it("refuses dated ranked previews rather than presenting unfiltered results", async () => {
  const { ctx, publish } = setup();
  publish("v1", "needle", "parent", "2026-02-01T00:00:00.000Z");
  publish("v2", "needle", "parent", "2026-02-02T00:00:00.000Z");
  const mixed = { query: "needle", kinds: ["session", "status"], limit: 2 };
  for (const session of [undefined, "parent"]) {
    const first = check(await runSearch({ ...mixed, session }, ctx));
    expect(first.cursor).toBeTruthy();
    for (const args of [{ ...mixed, session, since: "2026-02-01" },
      { ...mixed, session, until: "2026-02-03", cursor: first.cursor },
      { query: "needle", session, since: "2026-02-01" },
      { query: "needle", session, kinds: ["session"], since: "2026-02-01" }]) {
      const result = check(await runSearch(args, ctx));
      expect(result.isError).toBe(true);
      expect(result.details).toEqual([]);
      expect(result.text).toMatch(/ledger|status/i);
    }
  }
  expect(callerRunScope({ query: "needle", kinds: ["run", "status"], since: "2026-02-01" })).toBeUndefined();
});

it("rejects adjacent reads and never takes a reader or owner from search arguments", async () => {
  const { ctx, grant, reader } = setup();
  const date = "2026-12-01T00:00:00.000Z";
  seedConversation(ctx.repoDb, { sessionId: "other", startedAt: date, messages: [
    { entryId: "a", entryAt: date, part: 0, kind: "user", text: "needle secret" },
  ] });
  const args = { query: "needle", kinds: ["ledger", "status"], reader, session: "other" };
  expect(check(await runSearch(args, ctx)).details).toEqual([]);
  expect(check(await runSearch({ ...args, around: "conv:other:2" }, ctx)).isError).toBe(true);
  const denied = check(await runSearch({ ...args, session: "parent" }, { ...ctx, ledgerSearch: grant({ kind: "worker" }) }));
  expect(denied.isError).toBe(true);
  expect(denied.details).toEqual([]);
  const empty = check(await runSearch({ query: "absent", kinds: ["status"] },
    { ...ctx, ledgerSearch: grant({ ...reader, incomplete: true }) }));
  expect(empty.incomplete).toBe(true);
  expect(empty.text).toMatch(/incomplete/i);
});

it("pages mixed results once per request without repeating ordinary hits or changing scope", async () => {
  const { ctx, publish, grant, reader } = setup();
  const ids = Array.from({ length: 9 }, (_, i) => `v${i}`);
  for (const id of ids) publish(id, `needle ${'🌙\n"\\\t'.repeat(48)}`);
  for (const session of [undefined, "parent"]) {
    const args = { query: "needle", kinds: ["session", "status"], session };
    const first = check(await runSearch(args, ctx));
    expect(first.details.length).toBeLessThanOrEqual(5);
    expect(first.details.some(hit => hit.kind === "session")).toBe(true);
    expect(first.cursor).toBeTruthy();
    const next = { ...args, cursor: first.cursor };
    for (const changed of [{ kinds: ["status"] }, { query: "other" }, { limit: 20 }, { session: "other" }]) {
      const invalid = check(await runSearch({ ...next, ...changed }, ctx));
      expect(invalid.isError).toBe(true);
      expect(invalid.details).toEqual([]);
    }
    const stale = check(await runSearch(next, { ...ctx, ledgerSearch: grant({ ...reader, indexRevision: 2 }) }));
    expect(stale.text).toMatch(/refresh/i);
    const hits = [...first.details];
    let cursor = first.cursor;
    while (cursor) {
      const result = check(await runSearch({ ...args, cursor }, ctx));
      expect(result.details.length).toBeGreaterThan(0);
      hits.push(...result.details);
      expect(hits.length).toBeLessThanOrEqual(ids.length + 1);
      cursor = result.cursor;
    }
    expect(hits.filter(hit => hit.kind === "status").map(hit => hit.info?.reportId)).toEqual(ids);
  }
});

it("bounds summaries, ordinary titles and failures, even for oversized limits", async () => {
  const { ctx, publish } = setup();
  for (let i = 0; i < 21; i++) publish(`v${i}`, "needle");
  const args = { query: "needle", kinds: ["status"] };
  expect(check(await runSearch(args, ctx)).details).toHaveLength(5);
  const capped = check(await runSearch({ ...args, limit: 10000 }, ctx));
  expect(capped.details.length).toBeLessThanOrEqual(20);
  expect(capped.cursor).toBeTruthy();
  const huge = '🌙\n"\\'.repeat(3000);
  ctx.db.prepare("UPDATE sessions SET name=? WHERE id='parent'").run(`needle ${huge}`);
  const mixed = check(await runSearch({ ...args, kinds: ["status", "session"], session: "parent", limit: -1 }, ctx));
  expect(mixed.cursor).toBeTruthy();
  expect(mixed.details.length).toBeLessThanOrEqual(5);
  const failed = check(await runSearch(args, { ...ctx, ledgerSearch: () => { throw new Error(huge); } }));
  expect(failed.isError).toBe(true);
  expect(failed.details).toEqual([]);
  expect(check(await runSearch(args, { ...ctx, ledgerSearch: undefined })).isError).toBe(true);
  const oversizedError: LedgerSearchPort = () => () => ({ content: [{ type: "text", text: huge }],
    details: { rows: [] }, isError: true });
  expect(check(await runSearch(args, { ...ctx, ledgerSearch: oversizedError })).isError).toBe(true);
});

it("keeps run previews and missing coverage on page one without asking the host for more runs", async () => {
  const { ctx, publish } = setup();
  publish("v1", "needle");
  publish("v2", "needle");
  const args = { query: "needle", kinds: ["run", "status"], limit: 2 };
  expect(callerRunScope(args)).toBe("mixed");
  const run = { kind: "run" as const, key: "run:a", id: "a", title: "task", snippet: "needle" };
  const first = check(await runSearch(args, { ...ctx, callerRuns: { text: "needle", details: [run] } }));
  expect(first.details.map(row => row.kind).sort()).toEqual(["run", "status"]);
  expect(first.cursor).toBeTruthy();
  const next = { ...args, cursor: first.cursor };
  expect(callerRunScope(next)).toBeUndefined();
  expect(check(await runSearch(next, ctx)).details).toMatchObject([{ info: { reportId: "v2" } }]);
  const unavailable = check(await runSearch({ ...args, kinds: [...args.kinds, "session"] },
    { ...ctx, callerRuns: { text: "run history unavailable", details: [], unavailable: true } }));
  expect(unavailable.text).toMatch(/incomplete|unavailable/i);
});
