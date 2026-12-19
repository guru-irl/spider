import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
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
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { fitReply, type Page } from "../pages";
import { readPage, searchLedger, type Reader, type ReadRequest } from "../query";
import { rebuildLedgerIndex } from "../search";
import { previous, previousRow, readReport } from "../reports/history";
import { publishReport, unresolved } from "../reports/publish";
import { requestReport } from "../reports/requests";
import { leaseSnapshot, submitDraft } from "../reports/snapshot";
import { commitChange } from "../store";
import type { Add, Owner } from "../types";

const owner: Owner = { project: "example", sessionId: "parent", home: "native" };
const other = { ...owner, sessionId: "other" };
const parent = { kind: "parent", owner, indexRevision: 1 } as const;
const add: Add = { op: "add", operationId: "create", goal: "Ship widgets", doneWhen: "Verified", next: "Inspect release" };
const link = { kind: "check", label: "Canary", destination: "https://example.org/unindexed" };

function fixture(): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "read-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES
    ('parent',NULL,1,'local'), ('other',NULL,1,'local'), ('worker','parent',1,'local')`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  return db;
}

// Insert canonical imported publication rows. Their real triggers build the status index.
function publication(db: Db, options: { id: string; version: number; time?: string; project?: string;
  session?: string; headline?: string; text?: string; label?: string; destination?: string; section?: string }) {
  const { id, version, time = "2026-01-01T00:00:00.000Z", project = owner.project, session = owner.sessionId,
    headline = "", text = "", label = "", destination = "", section = "summary" } = options;
  db.prepare("INSERT OR IGNORE INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,?,1,1)").run(project, session);
  db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
    published_at,headline,unresolved,paused_count,corrects) VALUES (?,?,?,?,?,1,?,?,0,0,NULL)`)
    .run(id, project, session, version, `group:${id}`, time, headline);
  const insert = db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES (?,?,?,?)");
  insert.run(id, 0, "overview", JSON.stringify({ kind: "overview", text: headline }));
  insert.run(id, 1, section, JSON.stringify({ kind: "section", text, references: [{ label, destination }] }));
}

function bounded(page: Page) {
  const reply = fitReply(page);
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
  return reply;
}

function read(db: Db, request: ReadRequest, reader: Reader = parent) {
  const reply = bounded(readPage(db, reader, request));
  expect(reply.isError, reply.content[0].text).toBeUndefined();
  return reply.details;
}

function collect(db: Db, request: ReadRequest) {
  const rows = [];
  let cursor: string | undefined;
  do {
    const page = read(db, { ...request, cursor });
    rows.push(...page.rows);
    cursor = page.cursor;
    if (cursor) expect(page.rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
  } while (cursor);
  return rows;
}

it("defaults to five active summaries, caps at twenty and breaks timestamp ties by ID", () => {
  const db = fixture();
  const ids = Array.from({ length: 21 }, (_, i) => commitChange(db, owner, {
    ...add, operationId: String(i), goal: `Goal ${i}`,
  }).id).sort();
  const paused = commitChange(db, owner, add);
  commitChange(db, owner, { op: "pause", id: paused.id, operationId: "pause", expectedRevision: 1,
    reason: "No capacity", resumeWhen: "Space available" });
  db.prepare("UPDATE ledger_work SET updated_at=?").run("2026-01-01T00:00:00.000Z");
  expect(read(db, { op: "list" }).rows.map(row => row.id)).toEqual(ids.slice(0, 5));
  expect(read(db, { op: "list", limit: 100000 }).rows).toHaveLength(20);
  expect(collect(db, { op: "list" }).map(row => row.id)).toEqual(ids);
  expect(read(db, { op: "list", state: "paused" }).rows).toMatchObject([{ id: paused.id, info: { state: "paused" } }]);
  expect(read(db, { op: "list", since: "2026-02-01T00:00:00.000Z" }).rows).toEqual([]);
  expect(read(db, { op: "view", id: "L22" }).rows).toMatchObject([{ id: paused.id, info: { doneWhen: add.doneWhen } }]);
});

it("resumes a long first field at scalar boundaries, then advances to the next row", () => {
  const db = fixture();
  const text = '🌙\n"\\\t'.repeat(1700);
  const { id } = commitChange(db, owner, { ...add, doneWhen: text, steps: [text, "Last"],
    references: [{ ...link, destination: text }] });
  const request = { op: "field", id, field: "doneWhen" } as const;
  const first = readPage(db, parent, request);
  if ("error" in first) throw new Error(first.error);
  expect(first.rows[0].text.length).toBeLessThan(text.length);
  const chunks = collect(db, request).map(row => row.text);
  expect(chunks.join("")).toBe(text);
  for (const chunk of chunks) expect(chunk).not.toMatch(/[\ud800-\udfff]/u);
  const steps = collect(db, { op: "steps", id });
  expect(steps.map(row => row.text).join("")).toBe(`${text}Last`);
  expect(steps.at(-1)?.info?.disposition).toBe("pending");
  const [ref] = read(db, { op: "evidence", id }).rows;
  expect(ref.text).toBe(link.label);
  expect(ref.info?.destination).toBeNull();
  expect(collect(db, { op: "field", id, referenceId: ref.id, field: "destination" }).map(row => row.text).join("")).toBe(text);
});

it("pages the event trail, references and step results for just one workstream", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, steps: ["Validate"] });
  const stepId = read(db, { op: "steps", id }).rows[0].id;
  commitChange(db, owner, { op: "record", id, expectedRevision: 1, operationId: "check", checkpoint: "Checked",
    references: [link, { ...link, label: "Second" }], dispositions: [{ stepId, disposition: "completed", result: "Passed" }] });
  const events = collect(db, { op: "history", id, limit: 1 });
  expect(events.map(row => row.text)).toEqual(["Checked", add.goal]);
  expect(events[0].info).toMatchObject({ phase: "record", late: 0, result: "ongoing" });
  const eventId = events[0].id;
  const refs = collect(db, { op: "evidence", id, eventId, limit: 1 });
  expect(refs.map(row => row.text).sort()).toEqual(["Canary", "Second"]);
  expect(refs[0].info?.destination).toBe(link.destination);
  expect(read(db, { op: "evidence", id, eventId: events[1].id }).rows).toEqual([]);
  expect(read(db, { op: "field", id, eventId, field: "stepFacts" }).rows[0].text).toBe("Passed");
  expect(read(db, { op: "field", id, stepId, field: "result" }).rows[0].text).toBe("Passed");
});

it("rejects missing selectors and never expands a host grant with an owner or item filter", () => {
  const db = fixture();
  commitChange(db, owner, add);
  const { id } = commitChange(db, other, { ...add, goal: "Confidential", references: [link], steps: ["Private"] });
  expect(bounded(readPage(db, parent, { op: "view" } as ReadRequest)).isError).toBe(true);
  expect(bounded(readPage(db, parent, { op: "field", id, field: "change_json" } as unknown as ReadRequest)).isError).toBe(true);
  const requests: ReadRequest[] = [{ op: "list", sessionId: "other" }, { op: "view", id }, { op: "history", id },
    { op: "steps", id }, { op: "evidence", id }, { op: "field", id, field: "goal" },
    { op: "search", query: "Confidential" }, { op: "search", sessionId: "other", query: "widgets" }];
  for (const request of requests) expect(bounded(readPage(db, parent, request)).details.rows).toEqual([]);
  for (const kind of ["worker", "reporter"] as const) {
    const restricted = { ...parent, kind };
    expect(bounded(readPage(db, restricted, { op: "list" })).isError).toBe(true);
    expect(bounded(searchLedger(db, restricted, { query: "widgets" })).isError).toBe(true);
  }
  const human = { kind: "human", readerId: "selected", project: owner.project, sessionId: "other", indexRevision: 1 } as const;
  expect(read(db, { op: "view", id: "L1" }, human).rows[0].id).toBe(id);
  expect(read(db, { op: "list" }, { ...human, project: "elsewhere" }).rows).toEqual([]);
  expect(bounded(readPage(db, { ...parent, owner: { ...owner, sessionId: "worker" } }, { op: "list" })).isError).toBe(true);
});

it("requires refresh after a changed selector, reader, index generation or owner revision", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  const request = { op: "search", query: "widgets", limit: 1 } as const;
  const { cursor } = read(db, request);
  expect(cursor).toBeTruthy();
  const resume = { ...request, cursor };
  const refresh = (reader: Reader, query: ReadRequest) => {
    const reply = bounded(readPage(db, reader, query));
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/refresh/i);
  };
  refresh(parent, { ...resume, query: "release" });
  refresh({ ...parent, indexRevision: 2 }, resume);
  refresh({ kind: "human", readerId: "selected", project: owner.project, sessionId: owner.sessionId, indexRevision: 1 }, resume);
  commitChange(db, owner, { op: "record", id, operationId: "changed", expectedRevision: 1, checkpoint: "Changed" });
  refresh(parent, resume);
  expect(read(db, { op: "search", query: "absent" }, { ...parent, incomplete: true })).toEqual({ rows: [], incomplete: true });
});

it("reads the selected human scope from a read-only replica and labels partial coverage", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  commitChange(db, other, add);
  const replica = openDbReadOnly(db.raw.name);
  if (!replica) throw new Error("Missing fixture replica");
  try {
    const human = { kind: "human", readerId: "viewer", project: owner.project, sessionId: owner.sessionId,
      indexRevision: 1, incomplete: true } as const;
    expect(read(replica, { op: "list" }, human)).toMatchObject({ incomplete: true, rows: [{ id }] });
    const reply = bounded(searchLedger(replica, human, { query: "absent" }));
    expect(reply.content[0].text).toMatch(/incomplete/i);
    expect(reply.details).toEqual({ rows: [], incomplete: true });
  } finally { replica.close(); }
});

it("keeps equivalent selectors valid across serialization and resumes a clipped search snippet", () => {
  const db = fixture();
  const text = `widgets ${"🌙".repeat(200)} end`;
  publication(db, { id: "v1", version: 1, section: "intro", text });
  const request = { op: "search", query: "widgets", sessionId: undefined } as const;
  const first = fitReply(readPage(db, parent, request), 1024);
  expect(first.details.cursor).toBeTruthy();
  const next = read(db, { op: "search", query: "widgets", cursor: first.details.cursor });
  expect(first.details.rows[0].text + next.rows[0].text).toBe(text);
  expect(next.cursor).toBeUndefined();
});

it("searches only indexed facts and rebuilds all projections", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, references: [link], doneWhen: "Unindexed" });
  commitChange(db, owner, { op: "record", id, operationId: "begin", expectedRevision: 1, checkpoint: "Started" });
  commitChange(db, owner, { op: "block", id, operationId: "block", expectedRevision: 2, reason: "Broken", waitingFor: "Vendor", next: "Retry" });
  const find = (query: string) => collect(db, { op: "search", kind: "ledger", query, limit: 1 });
  expect(find("unindexed")).toEqual([]);
  expect(find("Canary")).toMatchObject([{ text: "Canary", info: { source: "reference", workId: id, sessionId: owner.sessionId } }]);
  expect(find("Vendor")).toMatchObject([{ info: { source: "work", workId: id } }]);
  const hits = find("widgets");
  expect(hits).toHaveLength(3);
  expect(hits.filter(hit => hit.info?.source === "event")).toHaveLength(2);
  publication(db, { id: "v1", version: 1, headline: "Published" });
  db.exec(`DELETE FROM ledger_work_fts; DELETE FROM ledger_event_fts; DELETE FROM ledger_reference_fts;
    DELETE FROM ledger_status_fts;`);
  expect(find("widgets")).toEqual([]);
  rebuildLedgerIndex(db);
  rebuildLedgerIndex(db);
  expect(find("widgets")).toEqual(hits);
  expect(find("Canary")).toHaveLength(1);
  expect(read(db, { op: "search", kind: "status", query: "Published" }).rows).toHaveLength(1);
});

it("keeps exact historical section links across mixed search and filters both identifiers", () => {
  const db = fixture();
  commitChange(db, owner, add);
  publication(db, { id: "v1", version: 1, headline: "Widgets", text: "First", label: "Canary", destination: "https://example.org/historical" });
  publication(db, { id: "v2", version: 2, headline: "Widgets", text: "Latest", label: "Stable", destination: "https://example.org/current" });
  publication(db, { id: "v3", version: 1, session: "other", text: "Hidden", label: "Canary", destination: "historical" });
  publication(db, { id: "v4", version: 1, project: "another", session: "outside", text: "Hidden", label: "Canary", destination: "historical" });
  const details = bounded(searchLedger(db, parent, { query: "historical", kind: "status" })).details;
  expect(details.rows).toMatchObject([{ text: "https://example.org/historical", info: { reportId: "v1", sectionId: "summary" } }]);
  const hits = collect(db, { op: "search", query: "widgets", limit: 1 });
  expect(hits.map(row => row.info?.source).sort()).toEqual(["event", "status", "status", "work"]);
  expect(hits.filter(row => row.info?.source === "status").map(row => row.info?.reportId)).toEqual(["v1", "v2"]);
});


it("filters every historical status by publication time and opens its exact version", () => {
  const db = fixture();
  const dates = ["2026-02-01T00:00:00.000Z", "2026-02-02T00:00:00.000Z",
    "2026-02-03T00:00:00.000Z", "2026-02-04T00:00:00.000Z"];
  for (const [i, time] of dates.entries()) publication(db, { id: `report-${i}`, version: i + 1, time,
    text: "same blocker", label: `Choice ${i}`, destination: `https://example.org/version-${i}` });
  publication(db, { id: "hidden", version: 1, session: "other", time: dates[1], text: "same blocker" });
  publication(db, { id: "foreign", version: 1, project: "another", session: "outside", time: dates[1], text: "same blocker" });

  const query = { op: "search", query: "blocker", kind: "status", since: dates[1], until: dates[3], limit: 1 } as const;
  const hits = collect(db, query);
  expect(hits.map(hit => [hit.info?.reportId, hit.info?.sectionId, hit.info?.time, hit.info?.version])).toEqual([
    ["report-1", "summary", dates[1], 2], ["report-2", "summary", dates[2], 3],
  ]);
  for (const [i, hit] of hits.entries()) {
    const reply = bounded(readReport(db, parent, { reportId: String(hit.info?.reportId), sectionId: String(hit.info?.sectionId) }));
    expect(reply.details.rows).toHaveLength(1);
    expect(reply.details.rows[0].info).toMatchObject({ version: i + 2, publishedAt: dates[i + 1] });
    expect(JSON.parse(reply.details.rows[0].text).references[0].destination).toBe(`https://example.org/version-${i + 1}`);
  }
  const first = read(db, query);
  expect(first.cursor).toBeTruthy();
  expect(bounded(readPage(db, parent, { ...query, since: dates[0], cursor: first.cursor })).isError).toBe(true);
  expect(read(db, { ...query, sessionId: "other" }).rows).toEqual([]);
});

it("applies inclusive since and exclusive until to ledger and mixed search", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, goal: "Needle work", references: [{ ...link, label: "Needle reference" }] });
  const eventTime = (db.prepare("SELECT time FROM ledger_events WHERE work_id=?").get(id) as { time: string }).time;
  const old = new Date(Date.parse(eventTime) - 2 * 86400_000).toISOString();
  const publicationTime = new Date(Date.parse(eventTime) - 86400_000).toISOString();
  db.prepare("UPDATE ledger_work SET updated_at=? WHERE id=?").run(old, id);
  publication(db, { id: "dated", version: 1, time: publicationTime, text: "Needle published" });
  const all = collect(db, { op: "search", query: "Needle", limit: 1 });
  expect(all.map(hit => hit.info?.source).sort()).toEqual(["event", "reference", "status", "work"]);
  expect(collect(db, { op: "search", query: "Needle", kind: "ledger", since: old, until: old })).toEqual([]);
  expect(collect(db, { op: "search", query: "Needle", kind: "ledger", since: old, until: eventTime })
    .map(hit => hit.info?.source)).toEqual(["work"]);
  expect(collect(db, { op: "search", query: "Needle", since: publicationTime, until: eventTime })
    .map(hit => hit.info?.source)).toEqual(["status"]);
  expect(collect(db, { op: "search", query: "Needle", since: eventTime })
    .map(hit => hit.info?.source)).toEqual(["event", "reference"]);
});

it("rebuilds every search projection from original publications, including repeated historical text", () => {
  const db = fixture();
  commitChange(db, owner, { ...add, goal: "Restore marker" });
  for (let i = 0; i < 3; i++) publication(db, { id: `restore-${i}`, version: i + 1,
    time: `2026-03-0${i + 1}T00:00:00.000Z`, text: "Restore marker",
    label: `Historical ${i}`, destination: `https://example.org/old${i}` });
  const query = { op: "search", query: "Restore", limit: 1 } as const;
  const before = collect(db, query);
  expect(before.filter(hit => hit.info?.source === "status")).toHaveLength(3);
  db.exec(`DELETE FROM ledger_work_fts; DELETE FROM ledger_event_fts; DELETE FROM ledger_reference_fts;
    DELETE FROM ledger_status_fts;`);
  expect(collect(db, query)).toEqual([]);
  rebuildLedgerIndex(db);
  expect(collect(db, query)).toEqual(before);
  expect(collect(db, { op: "search", kind: "status", query: "old0" })
    .map(hit => hit.info?.reportId)).toEqual(["restore-0"]);
  const restored = bounded(readReport(db, parent, { reportId: "restore-0", sectionId: "summary" }));
  expect(JSON.parse(restored.details.rows[0].text).references[0].destination).toBe("https://example.org/old0");
  rebuildLedgerIndex(db);
  expect(collect(db, query)).toEqual(before);
});


it("normalizes UTC date boundaries and rejects malformed search windows", () => {
  const db = fixture();
  publication(db, { id: "date", version: 1, time: "2026-02-02T00:00:00.000Z", text: "Calendar" });
  const base = { op: "search", query: "Calendar", kind: "status" } as const;
  expect(read(db, { ...base, since: "2026-02-02T00:00:00Z" }).rows).toHaveLength(1);
  expect(read(db, { ...base, since: "2026-02-02" }).rows).toHaveLength(1);
  expect(read(db, { ...base, until: "2026-02-02T00:00:00Z" }).rows).toEqual([]);
  expect(read(db, { ...base, until: "2026-02-03" }).rows).toHaveLength(1);
  for (const since of ["nonsense", "2026-02-30T00:00:00Z", "2026-02-02T00:00:00", 12]) {
    expect(bounded(readPage(db, parent, { ...base, since } as ReadRequest)).isError).toBe(true);
  }
});

it("does not trust stale status index owner keys or orphan report IDs", () => {
  const db = fixture();
  commitChange(db, owner, add);
  publication(db, { id: "secret", version: 1, session: "other", text: "PrivateBeacon" });
  db.exec(`UPDATE ledger_status_fts SET project='example', session_id='parent' WHERE report_id='secret';
    INSERT INTO ledger_status_fts VALUES ('example','parent','missing','summary','','PhantomBeacon','','');`);
  const search = (query: string) => read(db, { op: "search", kind: "status", query }).rows;
  expect(search("PrivateBeacon")).toEqual([]);
  expect(search("PhantomBeacon")).toEqual([]);
  rebuildLedgerIndex(db);
  expect(search("PrivateBeacon")).toEqual([]);
  expect(search("PhantomBeacon")).toEqual([]);
  const otherReader = { kind: "human", readerId: "viewer", project: owner.project, sessionId: "other", indexRevision: 2 } as const;
  expect(read(db, { op: "search", kind: "status", query: "PrivateBeacon" }, otherReader).rows)
    .toMatchObject([{ info: { reportId: "secret", sectionId: "summary" } }]);
});


it("searches and rebuilds actual published versions with their original links and dates", () => {
  const db = fixture();
  const work = commitChange(db, owner, { ...add, references: [link] });
  const referenceId = (db.prepare("SELECT id FROM ledger_references WHERE work_id=?").get(work.id) as { id: string }).id;
  const ports = { previous, previousRow, unresolved, isCurrentRun: () => true };
  const reports = [];
  for (let i = 0; i < 3; i++) {
    db.prepare("UPDATE ledger_references SET destination=? WHERE id=?").run(`https://example.org/revision${i}`, referenceId);
    const request = requestReport(db, owner, { eventId: `milestone:${i}`, ready: true });
    const snapshot = leaseSnapshot(db, owner, request, "reporter", ports);
    submitDraft(snapshot, { kind: "overview", text: `Milestone ${i}`, unresolvedReviewCount: 0 });
    submitDraft(snapshot, { kind: "section", id: work.id, sourceRevision: work.revision,
      text: "Recurring issue", referenceIds: [referenceId] });
    reports.push(publishReport(db, owner, { snapshot }));
  }
  const query = { op: "search", query: "Recurring", kind: "status", limit: 1 } as const;
  const hits = collect(db, query);
  expect(hits).toHaveLength(3);
  for (const [i, report] of reports.entries()) {
    const hit = hits.find(row => row.info?.reportId === report.publicationId);
    expect(hit?.info).toMatchObject({ sectionId: work.id, time: report.publishedAt,
      version: report.version, coveredRevision: report.coveredRevision });
    const target = { reportId: report.publicationId, sectionId: work.id };
    const detail = bounded(readReport(db, parent, target));
    expect(JSON.parse(detail.details.rows[0].text).references[0].destination).toBe(`https://example.org/revision${i}`);
  }
  db.exec("DELETE FROM ledger_status_fts");
  rebuildLedgerIndex(db);
  expect(collect(db, query)).toEqual(hits);
});
