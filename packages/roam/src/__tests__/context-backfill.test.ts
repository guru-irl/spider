import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { beginConversationFeed, conversationFeedHead, conversationFeedPosition } from "@spider/db-core/roam/conversation-feed";
import { GENERATED_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated";
import { withStoreLinkFence } from "@spider/db-core/roam/store-links";
import { conversationHits, readAround } from "../../../context/src/conversations/search";
import { legacyFeedCases, legacySession, preBackfillConversations, siblingSession } from "../../../db-core/src/__tests__/fixtures/pre-backfill-conversations";
import { applyBackfillContentBatch, applyBackfillConversationPage, applyContextBackfill, backfillLayoutInactive, backupBackfill,
  applyBackfillStatusBatch, inspectBackfill, planBackfillContent, planBackfillStatus, planContextBackfill,
  readBackfillContentSource, readBackfillStatusSource,
  readBackfillMembershipSource, planBackfillDecisions, planBackfillPullRequests, backupBackfillDecisionArchive,
  archiveBackfillDecisions, verifyBackfillDecisionArchives, applyBackfillDecisionBatch, applyBackfillPullRequestBatch,
  type BackfillApproval, type BackfillBackupArgs, type BackfillBasis, type BackfillContentAdmission, type BackfillContentBatch,
  type BackfillDeparture, type BackfillDigest, type BackfillInspection, type BackfillInspectionArgs,
  type BackfillInspectionResult, type BackfillPorts, type BackfillPin, type BackfillSessionScope,
  type BackfillStatusRow, type BackfillPrAbsence } from "../context-backfill";
import type { RelocateHome, RelocateId, SessionId } from "../relocate/types";
import { legacyLedgerFixture, legacyReport, messageFingerprint, reportFingerprints, sessionFingerprint } from "./fixtures/backfill-ledger";
import vectors from "./fixtures/context-backfill-v1.json";

// The frozen vectors contain synthetic route and evidence values. Except in the wire
// agreement test, the fixture reads real SQLite rows for both source and owner proofs.
const approvedInspect = vectors.inspectArgs as unknown as BackfillInspectionArgs;
const approvedReply = vectors.inspected as unknown as Extract<BackfillInspectionResult, { status: "observed" }>;
const fixedFeed = approvedReply.proof.feed!;
const { hubMachineId, manifestDigest, releaseId } = approvedInspect;
const { source: hubRepo } = approvedInspect.request.basis.sourceCut;
const boxRepo = approvedReply.target;
const { displaced, winner } = vectors.decisionD1;
const hubWorktree = vectors.decisionD1.hubStore as BackfillPin;
const boxWorktree = vectors.decisionD1.ownerStore as BackfillPin;
const primary = approvedInspect.request.basis.scope as BackfillSessionScope;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (value: unknown): BackfillDigest => createHash("sha256").update(JSON.stringify(value)).digest("hex") as BackfillDigest;
const selectStatus = `SELECT session_id,version,report_json,created_at FROM status_reports
  WHERE session_id=? ORDER BY version`;
const decisionColumns = `session_id,number,title,why,question,options_json,recommended_json,multi_select,waiting,state,
  revision,seen_revision,answer_json,note,withdraw_reason,created_at,updated_at,answer_seq,answered_at,delivered_at`;
const selectDecisions = `SELECT ${decisionColumns} FROM decisions WHERE session_id=? ORDER BY number`;
const prColumns = "session_id,key,url,generation";
const selectPrs = `SELECT ${prColumns} FROM status_pull_requests WHERE session_id=? ORDER BY key`;
const selectPrCaches = `SELECT ${prColumns},title,state,last_attempt,rate_limited FROM status_pull_requests WHERE session_id=? ORDER BY key`;
const decisions = (db: Db) => db.prepare(selectDecisions).all(primary.home.sessionId) as ReturnType<typeof decisionRow>[];
const prs = (db: Db) => db.prepare(selectPrs).all(primary.home.sessionId) as ReturnType<typeof prRow>[];

function decisionRow(number: number, choice: "A" | "B", seen_revision = 4, delivered_at: number | null = 9, answer_seq = number) {
  return { session_id: primary.home.sessionId, number, title: `Fixture decision ${number}`, why: "Choose how to proceed",
    question: "Which option should we use?", options_json: '[{"label":"A","effect":"Use the first option"},{"label":"B","effect":"Use the second option"}]',
    recommended_json: null, multi_select: 0 as const, waiting: 0 as const, state: "answered" as const,
    revision: 4, seen_revision, answer_json: choice === "A" ? displaced.answer_json : winner.answer_json, note: null,
    withdraw_reason: null, created_at: 1, updated_at: 3, answer_seq, answered_at: 3, delivered_at };
}
function putDecision(db: Db, row: ReturnType<typeof decisionRow>): void {
  db.prepare(`INSERT INTO decisions (${decisionColumns}) VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
}
function prRow(number: number, generation = `synthetic-generation-${number}`, session_id = primary.home.sessionId) {
  return { session_id, key: `github:example/widgets/${number}`, url: `https://github.com/example/widgets/pull/${number}`, generation };
}
function putPr(db: Db, row: ReturnType<typeof prRow>, title: string | null = null): void {
  db.prepare(`INSERT INTO status_pull_requests (${prColumns},title,state,last_attempt,rate_limited) VALUES (?,?,?,?,?,?,?,?)`)
    .run(row.session_id, row.key, row.url, row.generation, title, title === null ? null : "open", title === null ? null : 45, title === null ? 0 : 1);
}
function recordPrRemoval(db: Db, row: ReturnType<typeof prRow>): void {
  db.prepare(`INSERT INTO roam_versions (entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    VALUES ('status_pull_requests',?,'00000000000000000000000000000002',1,0,?,?,1)`)
    .run(`${row.session_id}/${row.key}`, boxWorktree.machineId, boxWorktree.streamId);
}
const legacyDecision = (row: ReturnType<typeof decisionRow>) => ["decisions", [row.session_id, row.number], digest(Object.values(row))];
const legacyPr = (row: ReturnType<typeof prRow>) => ["status_pull_requests", [row.session_id, row.key],
  digest([row.session_id, row.key, row.url, row.generation, null, null, null, 0])];

function seedContent(db: Db, { source, path = null, hash = null, heading = null, chunk, code = 0, created = 11 }: {
  source: string; path?: string | null; hash?: string | null; heading?: string | null; chunk: string; code?: 0 | 1; created?: number;
}) {
  const row = [source, path, hash, heading, chunk, code, created] as const;
  const id = Number(db.prepare("INSERT INTO content (source,path,hash,heading,chunk,is_code,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(...row).lastInsertRowid);
  db.prepare("INSERT INTO content_fts (rowid,source,heading,chunk) VALUES (?,?,?,?)").run(id, source, heading, chunk);
  // These literals are all ASCII. The exact array is the old writer's proof, including path.
  return { id, record: ["content", [id], digest(row)] as const };
}

function fixture(fixedVector = false) {
  const dbs = new Map<string, Db>();
  const pins = new Map<string, BackfillPin>();
  const store = (pin: BackfillPin) => `${pin.machineId}/${pin.storeKey}`;
  function addStore(pin: BackfillPin) {
    const isRepo = pin.storeKey.startsWith("repo:");
    const replica = createReplica(isRepo ? "repo" : "worktree", pin.machineId);
    onTestFinished(() => replica.close());
    const { db } = replica;
    dbs.set(store(pin), db);
    pins.set(store(pin), pin);
    // Read-only planning must leave the exact synthetic rollback-journal DB unchanged.
    db.pragma("journal_mode=DELETE");
    db.pragma("synchronous=OFF");
    db.raw.transaction(() => {
      db.prepare("UPDATE roam_meta SET store_key=?,stream_id=? WHERE id=1").run(pin.storeKey, pin.streamId);
      if (isRepo) {
        db.prepare(`INSERT INTO conversation_messages (session_id,seq,text,row_key,entry_at,entry_id,part,kind)
          VALUES (?,4,?,'synthetic-key','2000-01-01T00:00:00.000Z','synthetic-entry',0,'user')`)
          .run(primary.home.sessionId, "Synthetic source conversation");
      } else {
        putDecision(db, decisionRow(1, pin.machineId === hubMachineId ? "A" : "B"));
        if (pin.machineId === hubMachineId) seedContent(db, { source: "fixture-label", chunk: "Synthetic chunk" });
      }
    })();
    if (pin === boxRepo) {
      // Keep the E-1 wire vector exact. The E-2 cases exercise receiver-produced progress.
      beginConversationFeed(db, { scope: primary.home.sessionId, sourceStream: fixedFeed.sourceStream,
        targetStream: pin.streamId, generation: fixedFeed.generation, head: fixedFeed.head });
      db.prepare("UPDATE conversation_feed SET cursor=? WHERE scope=?").run(fixedFeed.cursor, primary.home.sessionId);
    }
  }
  [hubRepo, boxRepo, hubWorktree, boxWorktree].forEach(addStore);

  function withStore<T>(pin: BackfillPin, readOnly: boolean, fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(dbs.get(store(pin))!.raw.name, { readOnly });
    try { return fn(db); } finally { db.close(); }
  }
  function rows(db: DatabaseSync, family: BackfillInspectionArgs["request"]["page"]["family"], scope: BackfillBasis["scope"]) {
    if (scope.kind !== "session" || family === "content") throw new Error("Content uses the real SQL proof reader");
    if (family === "conversation") return db.prepare("SELECT seq AS ordinal, text FROM conversation_messages WHERE session_id=? ORDER BY seq").all(scope.home.sessionId);
    if (family === "decisions") return db.prepare("SELECT number AS ordinal, answer_json FROM decisions WHERE session_id=? ORDER BY number").all(scope.home.sessionId);
    return [];
  }
  function sourceProjection(db: DatabaseSync, scope: BackfillBasis["scope"], repo: boolean) {
    return scope.kind === "session" && !repo ? digest([scope, db.prepare(selectStatus).all(scope.home.sessionId),
      db.prepare(selectDecisions).all(scope.home.sessionId), db.prepare(selectPrs).all(scope.home.sessionId)])
      : digest([scope, rows(db, "conversation", scope)]);
  }
  const homes: RelocateHome[] = [];
  const departures = new Map<RelocateId, BackfillDeparture>();
  const argsSent: BackfillInspectionArgs[] = [];

  function addHome(scope: BackfillSessionScope, { separate = false, content = false } = {}) {
    let repo = { source: hubRepo, target: boxRepo }, worktree = { source: hubWorktree, target: boxWorktree };
    if (separate) {
      repo = { source: { ...hubRepo, storeKey: "repo:other", streamId: uuid(121), instanceDigest: digest("other source repo") },
        target: { ...boxRepo, storeKey: "repo:other", streamId: uuid(122), instanceDigest: digest("other target repo") } };
      worktree = { source: { ...hubWorktree, storeKey: "worktree:other:branch", streamId: uuid(111), instanceDigest: digest("other source worktree") },
        target: { ...boxWorktree, storeKey: "worktree:other:branch", streamId: uuid(112), instanceDigest: digest("other target worktree") } };
      [repo.source, repo.target, worktree.source, worktree.target].forEach(addStore);
    }
    homes.push({ sessionId: scope.home.sessionId, machineId: scope.home.machineId, epoch: scope.home.homeEpoch,
      moveId: scope.home.moveId, updatedAt: 1, state: "running", destination: null });
    const through = approvedInspect.request.basis.sourceCut.through;
    function pair(binding: typeof repo, isRepo: boolean): BackfillDeparture["repo"] {
      const projectionDigest = fixedVector && isRepo ? approvedInspect.request.basis.sourceCut.projectionDigest
        : withStore(binding.source, true, db => sourceProjection(db, scope, isRepo));
      return { target: binding.target, sourceCut: { source: binding.source, through, projectionDigest },
        undos: fixedVector && scope === primary ? [approvedInspect.request.undo!] : [] };
    }
    const observed = content ? sourceContent(worktree.source, through) : null;
    if (observed?.status === "held") throw new Error(`Synthetic content source held: ${observed.code}`);
    departures.set(scope.home.moveId!, { scope, repo: pair(repo, true), worktree: pair(worktree, false),
      content: observed ? { sourceCut: observed.cut, recipientsDigest: digest("approved recipient set") } : null });
  }
  function sourceContent(pin: BackfillPin, through: number, limit?: number) {
    const db = openDbReadOnly(dbs.get(store(pin))!.raw.name, { busyTimeoutMs: 0 })!;
    try { return readBackfillContentSource(db, pin, through, limit); }
    finally { db.close(); }
  }
  addHome(primary);
  const approval: BackfillApproval = { hubMachineId, manifestDigest, releaseId,
    undoEvidence: { manifestDigest, entries: fixedVector ? [manifestUndo] : [] } };
  const ports: BackfillPorts = {
    homes: { async list() { return [...homes]; } },
    async readDeparture(moveId) { return departures.get(moveId) ?? null; },
    async readSourceCut(basis) {
      const { source, through } = basis.sourceCut;
      if (basis.scope.kind === "repo-content") return sourceContent(source, through);
      return withStore(source, true, db => {
        if (!backfillLayoutInactive(db)) return { status: "held", code: "layout-drift" };
        const repo = source.storeKey.startsWith("repo:");
        const conversation = repo && basis.scope.kind === "session"
          ? { generation: fixedFeed.generation, head: basis.scope.home.sessionId === primary.home.sessionId ? fixedFeed.head : 0 }
          : null;
        const statusReports = !repo && basis.scope.kind === "session"
          ? db.prepare(selectStatus).all(basis.scope.home.sessionId) as unknown as readonly BackfillStatusRow[] : undefined;
        const membership = !repo && basis.scope.kind === "session" ? {
          decisions: db.prepare(selectDecisions).all(basis.scope.home.sessionId) as unknown as ReturnType<typeof decisionRow>[],
          pullRequests: db.prepare(selectPrs).all(basis.scope.home.sessionId) as unknown as ReturnType<typeof prRow>[],
        } : undefined;
        return { status: "observed", conversation, statusReports, membership, cut: { source, through,
          projectionDigest: fixedVector && basis.scope.kind === "session" && source.storeKey === hubRepo.storeKey
            ? approvedInspect.request.basis.sourceCut.projectionDigest : sourceProjection(db, basis.scope, repo) } };
      });
    },
    async inspect(args) {
      argsSent.push(args);
      if (fixedVector && args.request.page.family === "conversation")
        return { ...approvedReply, releaseId: args.releaseId, requestDigest: args.requestDigest };
      const requested = { ...args.target, instanceDigest: boxRepo.instanceDigest };
      const pin = pins.get(store(requested))!;
      return withStore(requested, true, db => {
        db.exec("BEGIN");
        try {
          // The frozen contract vector exercises envelope agreement, not legacy
          // parsing. Its digest sentinels do not name a real file.
          const scope = args.request.basis.scope;
          const contentApproval = scope.kind === "repo-content" ? contentAdmission(args) : undefined;
          const observed = inspectBackfill(fixedVector ? { ...args, request: { ...args.request, undo: null } } : args, { pin, db, contentApproval, readProof(request) {
            const { basis, page } = request;
            const items = rows(db, page.family, basis.scope).map(row => ({ keyDigest: digest(row.ordinal),
              ordinal: Number(row.ordinal), rowFingerprint: digest(row), state: "present" as const, evidence: "sql" as const }));
            return { departureProofDigest: basis.scope.kind === "session" ? departures.get(basis.scope.home.moveId!)!.scope.departureDigest : basis.scope.homesDigest,
              schemaDigest: digest("inactive fixture schema"), projectionDigest: digest(items), nextAfter: null, items };
          } });
          return fixedVector && observed.status === "observed" && args.request.undo
            ? { ...observed, proof: { ...observed.proof, undo: { ...args.request.undo, through: 1, tail: "complete" } } }
            : observed;
        } finally { db.exec("ROLLBACK"); }
      });
    },
  };
  function contentAdmission(args: BackfillInspectionArgs): BackfillContentAdmission {
    const { sourceCut } = args.request.basis;
    const found = [...departures.values()].filter(d => d.content?.sourceCut.source.storeKey === sourceCut.source.storeKey &&
      d.content.sourceCut.projectionDigest === sourceCut.projectionDigest && d.content.sourceCut.through === sourceCut.through &&
      d.worktree.target.machineId === args.target.machineId);
    return { homes: found.map(d => [d.scope.home, d.scope.departureDigest]), recipientsDigest: found[0]?.content?.recipientsDigest ?? digest("unapproved recipients") };
  }
  return { approval, ports, homes, departures, argsSent, pins, store, addHome, sourceContent, contentAdmission,
    db: (pin: BackfillPin) => dbs.get(store(pin))!,
    plan: (limit = 16) => planContextBackfill(approval, ports, limit),
    pinWorktreeCut() {
      const id = primary.home.moveId!, prior = departures.get(id)!;
      const projectionDigest = withStore(hubWorktree, true, db => sourceProjection(db, primary, false));
      departures.set(id, { ...prior, worktree: { ...prior.worktree, sourceCut: { ...prior.worktree.sourceCut, projectionDigest } } });
    },
    write(pin: BackfillPin, sql: string, value: string) { return withStore(pin, false, db => db.prepare(sql).run(value)); },
    exec(pin: BackfillPin, sql: string) { withStore(pin, false, db => db.exec(sql)); },
    count(pin: BackfillPin, table: "decisions" | "conversation_messages") {
      return withStore(pin, true, db => db.prepare(`SELECT count(*) AS count FROM ${table}`).get()!.count);
    },
    snapshot: () => [...dbs.values()].map(db => readFileSync(db.raw.name)),
  };
}

it("does a deterministic read-only dry run through the approved inspect shape", async () => {
  const f = fixture(true), before = f.snapshot();
  const first = await f.plan();
  expect(first).toMatchObject({ status: "planned", planDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(f.argsSent[0]).toEqual(approvedInspect);
  expect(await f.ports.inspect(approvedInspect)).toEqual(approvedReply);
  expect(new Set(f.argsSent.map(args => args.request.action))).toEqual(new Set(["inspect-backfill"]));
  expect(await f.plan()).toEqual(first);
  expect(await planContextBackfill({ ...f.approval, releaseId: uuid(404) }, f.ports, 16)).toEqual(first);
  expect(f.snapshot()).toEqual(before);
  expect(first).not.toHaveProperty("activationDigest");
  if (first.status !== "planned") throw new Error("Fixture dry run did not plan");
  expect(await applyContextBackfill(f.approval, f.ports, first.planDigest, 16)).toEqual({ status: "held", code: "not-prepared" });
  expect(f.snapshot()).toEqual(before);
});

it.each([
  ["store key", { storeKey: "repo:unrelated" }],
  ["stream", { streamId: uuid(199) }],
  ["instance", { instanceDigest: digest("replaced instance") }],
] as const)("holds a reply for the wrong %s without an effect", async (_field, change) => {
  const f = fixture(), before = f.snapshot();
  f.pins.set(f.store(boxRepo), { ...boxRepo, ...change });
  expect(await f.plan()).toEqual({ status: "held", code: "store-changed" });
  expect(f.snapshot()).toEqual(before);
});

it("holds a departure which cannot bind the current home epoch", async () => {
  const f = fixture(), id = primary.home.moveId!, before = f.snapshot();
  const departure = f.departures.get(id)!;
  f.departures.set(id, { ...departure, scope: { ...departure.scope, home: { ...primary.home, homeEpoch: 6 } } });
  expect(await f.plan()).toEqual({ status: "held", code: "home-changed" });
  expect(f.argsSent).toEqual([]);
  expect(f.snapshot()).toEqual(before);
});

it("holds a changed departure proof at the same home before any effect", async () => {
  const f = fixture(), planned = await f.plan(), before = f.snapshot();
  if (planned.status !== "planned") throw new Error("Fixture dry run did not plan");
  const inspect = f.ports.inspect;
  f.ports.inspect = async args => {
    const reply = await inspect(args);
    return reply.status !== "observed" ? reply : { ...reply, proof: { ...reply.proof,
      departureProofDigest: digest("different recorded departure") } };
  };
  expect(await applyContextBackfill(f.approval, f.ports, planned.planDigest, 16)).toEqual({ status: "held", code: "home-changed" });
  expect(f.snapshot()).toEqual(before);
});

it("will not use a path or derive an approved linked store from a name", async () => {
  const f = fixture(), id = primary.home.moveId!, before = f.snapshot();
  const departure = f.departures.get(id)!;
  f.departures.set(id, { ...departure, repo: { ...departure.repo, target: { ...boxRepo, storeKey: "repo:/fixture/guessed" } } });
  expect(await f.plan()).toEqual({ status: "held", code: "store-changed" });
  expect(f.argsSent).toEqual([]);
  expect(f.snapshot()).toEqual(before);
});

it("holds a source cut with the same keys and counts but changed payload", async () => {
  const f = fixture(), count = f.count(hubRepo, "conversation_messages");
  f.write(hubRepo, "UPDATE conversation_messages SET text=?", "Changed synthetic text");
  expect(f.count(hubRepo, "conversation_messages")).toBe(count);
  const before = f.snapshot();
  expect(await f.plan()).toEqual({ status: "held", code: "cut-changed" });
  expect(f.argsSent).toEqual([]);
  expect(f.snapshot()).toEqual(before);
});

it("holds when the live owner's D1 answer changes after planning without changing the count", async () => {
  const f = fixture(), planned = await f.plan(), count = f.count(boxWorktree, "decisions");
  if (planned.status !== "planned") throw new Error("Fixture dry run did not plan");
  f.write(boxWorktree, "UPDATE decisions SET answer_json=?", displaced.answer_json!);
  expect(f.count(boxWorktree, "decisions")).toBe(count);
  const before = f.snapshot();
  expect(await applyContextBackfill(f.approval, f.ports, planned.planDigest, 16)).toEqual({ status: "held", code: "cut-changed" });
  expect(f.snapshot()).toEqual(before);
});

it.each(["decisions", "status_reports", "status_pull_requests"])("holds an installed %s trigger even with a previously valid plan", async table => {
  const f = fixture(), planned = await f.plan();
  if (planned.status !== "planned") throw new Error("Fixture dry run did not plan");
  const trigger = GENERATED_SESSION_ROW_TRIGGERS.find(trigger => trigger.name === `roam_${table}_capture_ai`)!;
  f.exec(boxWorktree, trigger.sql);
  const before = f.snapshot();
  expect(await f.plan()).toEqual({ status: "held", code: "layout-drift" });
  expect(await applyContextBackfill(f.approval, f.ports, planned.planDigest, 16)).toEqual({ status: "held", code: "layout-drift" });
  expect(f.snapshot()).toEqual(before);
});

it("propagates a layout hold returned by the pinned hub source port", async () => {
  const f = fixture();
  f.exec(hubWorktree, "CREATE TRIGGER fixture_before_decision BEFORE INSERT ON decisions BEGIN SELECT 1; END");
  const before = f.snapshot();
  expect(await f.plan()).toEqual({ status: "held", code: "layout-drift" });
  expect(f.snapshot()).toEqual(before);
});

it("chains read-only inspection pages with the first proved store pin", async () => {
  const f = fixture(), inspect = f.ports.inspect;
  f.ports.inspect = async args => {
    const reply = await inspect(args);
    if (reply.status !== "observed" || args.request.page.family !== "conversation") return reply;
    const first = args.request.page.after === null;
    return { ...reply, proof: { ...reply.proof, items: first ? reply.proof.items : [], nextAfter: first ? 4 : null } };
  };
  const before = f.snapshot();
  expect(await f.plan()).toMatchObject({ status: "planned" });
  const pages = f.argsSent.filter(args => args.request.page.family === "conversation");
  expect(pages.map(({ target, request }) => [target.instanceDigest, request.page.after])).toEqual([[null, null], [boxRepo.instanceDigest, 4]]);
  expect(pages[0].request.basis).toEqual(pages[1].request.basis);
  expect(f.snapshot()).toEqual(before);
});

it("holds when an inspection continuation fails to advance", async () => {
  const f = fixture(), inspect = f.ports.inspect;
  f.ports.inspect = async args => {
    const reply = await inspect(args);
    return reply.status !== "observed" ? reply : { ...reply, proof: { ...reply.proof, nextAfter: 4 } };
  };
  expect(await f.plan()).toEqual({ status: "held", code: "coverage-unproved" });
  expect(f.argsSent).toHaveLength(2);
});

it("does not echo an unknown hold code from a peer", async () => {
  const f = fixture(), before = f.snapshot();
  f.ports.inspect = async args => ({ version: 1, action: args.request.action, releaseId: args.releaseId,
    target: args.target, requestDigest: args.requestDigest, status: "held", code: "fixture-private-value" as never,
    lastReceiptDigest: null, feed: null });
  expect(await f.plan()).toEqual({ status: "held", code: "coverage-unproved" });
  expect(f.snapshot()).toEqual(before);
});

it("reports only the recorded feed hold and makes no follow-up request", async () => {
  const f = fixture(true), before = f.snapshot();
  const inspect = f.ports.inspect;
  f.ports.inspect = async args => {
    await inspect(args);
    return vectors.feedHeld as unknown as BackfillInspectionResult;
  };
  expect(await f.plan()).toEqual({ status: "held", code: "feed-collision", feed: vectors.feedHeld.feed });
  expect(f.argsSent).toEqual([approvedInspect]);
  expect(f.snapshot()).toEqual(before);
});

function realFeedFixture(divergence: Parameters<typeof preBackfillConversations>[0]) {
  const history = preBackfillConversations(divergence), { hub, owner } = history;
  const f = fixture(), departure = f.departures.get(primary.home.moveId!)!;
  const conversationRows = (db: typeof hub) => db.prepare(`SELECT id,seq,row_key,session_id,text FROM conversation_messages
    WHERE session_id=? ORDER BY seq`).all(legacySession);
  const readSource = () => ({ conversation: conversationFeedHead(hub, legacySession), rows: conversationRows(hub) });
  departure.repo = { ...departure.repo, sourceCut: { ...departure.repo.sourceCut, projectionDigest: digest(readSource()) }, undos: [] };
  const inspect = f.ports.inspect, readSourceCut = f.ports.readSourceCut;
  f.ports.readSourceCut = async basis => {
    if (basis.sourceCut.source.storeKey !== hubRepo.storeKey) return readSourceCut(basis);
    const source = readSource();
    return { status: "observed", cut: { ...departure.repo.sourceCut, projectionDigest: digest(source) }, conversation: source.conversation };
  };
  f.ports.inspect = async args => {
    if (args.request.page.family !== "conversation") return inspect(args);
    f.argsSent.push(args);
    const db = openDbReadOnly(owner.raw.name, { busyTimeoutMs: 0 });
    if (!db) throw new Error("Fixture owner database is missing");
    try {
      return db.raw.transaction(() => inspectBackfill(args, { pin: boxRepo, db, readProof() {
        return { departureProofDigest: departure.scope.departureDigest, schemaDigest: digest("fixture repo schema"),
          projectionDigest: digest(conversationRows(db)), items: [], nextAfter: null };
      } })).deferred();
    } finally { db.close(); }
  };
  const snapshot = () => ({ rows: conversationRows(owner),
    fts: owner.prepare(`SELECT m.seq FROM conversation_fts JOIN conversation_messages m ON m.id=conversation_fts.rowid
      WHERE conversation_fts MATCH 'spruce OR cedar OR fern OR moss OR iris OR violet OR poppy' ORDER BY m.seq`).all(),
    feed: owner.prepare("SELECT * FROM conversation_feed ORDER BY scope").all() });
  return { ...f, ...history, snapshot, departure };
}

it.each(legacyFeedCases.filter(test => test.rejectedAt !== null))("keeps the saved collision without replay with $name", async ({ divergence }) => {
  const f = realFeedFixture(divergence);
  expect(f.receive(f.prefix)).toEqual({ cursor: 3, head: 3, collision: null });
  beginConversationFeed(f.owner, f.next);
  const plan = await f.plan();
  if (plan.status !== "planned") throw new Error(`Fixture did not plan before the collision: ${plan.code}`);
  expect(f.receive(f.next)).toEqual({ cursor: 3, head: 8, collision: { seq: 7, through: 8 } });
  const before = f.snapshot();

  const hold = { status: "held", code: "feed-collision", feed: { sessionId: legacySession, cursor: 3, collisionSeq: 7 } };
  expect(await f.plan()).toEqual(hold);
  expect(await applyContextBackfill(f.approval, f.ports, plan.planDigest, 16)).toEqual(hold);
  expect(f.snapshot()).toEqual(before);
  expect(conversationHits(f.owner, { sessionId: legacySession, query: "spruce", limit: 3 }).map(row => row.id))
    .toEqual([`conv:${legacySession}:1`]);
  expect(readAround(f.owner, `conv:${legacySession}:1`, 2).details.map(row => [row.id, row.snippet])).toEqual([
    [`conv:${legacySession}:1`, "spruce legacy"], [`conv:${legacySession}:3`, "cedar legacy"],
  ]);
  expect(conversationHits(f.owner, { sessionId: legacySession, query: "uncovered", limit: 3 })).toEqual([]);
  expect(f.owner.prepare("SELECT seq FROM conversation_messages WHERE session_id=?").pluck().all(siblingSession)).toEqual([4]);
});

it.each([
  { name: "source stream", change: { sourceStream: uuid(901) }, code: "cut-changed" },
  { name: "source generation", change: { generation: "b".repeat(32) }, code: "cut-changed" },
  { name: "target stream", change: { targetStream: uuid(902) }, code: "store-changed" },
  { name: "offered head", change: { head: 5 }, code: "cut-changed" },
  { name: "repository scope", change: { scope: null }, code: "coverage-unproved" },
])("holds saved feed evidence for a different $name", async ({ change, code }) => {
  const f = realFeedFixture(null);
  f.receive(f.prefix);
  beginConversationFeed(f.owner, { ...f.next, ...change });
  const before = f.snapshot();
  expect(await f.plan()).toEqual({ status: "held", code });
  expect(f.snapshot()).toEqual(before);
});

it("does not infer cursor zero from a missing receipt", async () => {
  const f = realFeedFixture(null);
  expect(conversationFeedPosition(f.owner, legacySession)).toBeUndefined();
  expect(await f.plan()).toEqual({ status: "held", code: "coverage-unproved" });
  expect(conversationFeedPosition(f.owner, legacySession)).toBeUndefined();
});

function conversationBatch(divergence: Parameters<typeof preBackfillConversations>[0] = null) {
  const f = realFeedFixture(divergence);
  f.receive(f.prefix);
  beginConversationFeed(f.owner, f.next);
  const catalog = createReplica("global", boxRepo.machineId);
  onTestFinished(() => catalog.close());
  catalog.db.pragma("busy_timeout = 0");
  const planDigest = digest("accepted fixture plan");
  const work = { releaseId, manifestDigest, planDigest, backupReceiptDigest: digest("no backup"), target: boxRepo, basis: { scope: primary, sourceCut: f.departure.repo.sourceCut },
    feed: { sourceStream: f.next.sourceStream, generation: f.next.generation, cursor: 3, head: 8, collision: null },
    frame: { family: "conversation" as const, generation: f.next.generation, page: f.page(f.next, 3) } };
  const writes: BackfillPin[] = [];
  let beforeWrite: (() => void) | undefined;
  const directory = realpathSync(mkdtempSync(join(catalog.root, "backups-")));
  let authority: "current" | "stale" = "current";
  let pin = boxRepo;
  const store = {
    catalog: catalog.db, backup: { directory, maxBytes: 4 * 1024 * 1024, minFreeBytes: 0 },
    checkCurrent: () => authority === "current" ? null : { status: "held" as const, code: "authority-stale" as const },
    openReadOnly: () => ({ pin, db: openDbReadOnly(f.owner.raw.name, { busyTimeoutMs: 0 })! }),
    withVerifiedWrite<T>(candidate: { target: BackfillPin }, run: (db: Db) => T): T {
      writes.push(candidate.target);
      beforeWrite?.();
      return run(f.owner);
    },
  };
  const request = { action: "backup-backfill" as const, basis: work.basis, planDigest,
    step: { workId: uuid(123), index: 0, previousReceiptDigest: null } };
  const base = { version: 1 as const, hubMachineId, manifestDigest, releaseId, target: boxRepo, request };
  const canonical = JSON.stringify(base, (_key, value) => value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const args: BackfillBackupArgs = { ...base, requestDigest: createHash("sha256")
    .update("spider/roam/release-p/v1/request\n").update(canonical).digest("hex") as BackfillDigest };
  const submit = (candidate = work) => applyBackfillConversationPage(candidate, store);
  const resume = (backupReceiptDigest: BackfillDigest, change: Partial<typeof work> = {}) => submit({ ...work, ...change, backupReceiptDigest });
  return { ...f, catalog, work, writes, store, submit, directory, args, prepare: () => backupBackfill(args, store), resume,
    beforeWrite(fn: () => void) { beforeWrite = fn; },
    revoke: () => { authority = "stale"; }, replace: () => { pin = { ...boxRepo, instanceDigest: digest("other fixture instance") }; } };
}

async function readyConversationBatch(divergence: Parameters<typeof preBackfillConversations>[0] = null) {
  const f = conversationBatch(divergence);
  f.work.backupReceiptDigest = (await madeBackup(f)).receiptDigest;
  return f;
}

it("sends only the uncovered session page through the ordinary receiver", async () => {
  const f = await readyConversationBatch(), prior = await f.plan();
  if (prior.status !== "planned") throw new Error(`Fixture did not plan before the next page: ${prior.code}`);
  expect(f.submit()).toEqual({ status: "received", position: { cursor: 8, head: 8, collision: null } });
  expect(f.writes).toEqual([boxRepo]);
  expect(conversationFeedPosition(f.owner, legacySession)).toEqual({ cursor: 8, head: 8, collision: null });
  expect(conversationHits(f.owner, { sessionId: legacySession, query: "fern", limit: 3 }).map(row => row.id))
    .toEqual([`conv:${legacySession}:5`]);
  expect(readAround(f.owner, `conv:${legacySession}:5`, 3).details.map(row => [row.id, row.snippet])).toEqual([
    [`conv:${legacySession}:3`, "cedar legacy"], [`conv:${legacySession}:5`, "fern uncovered"], [`conv:${legacySession}:6`, "moss uncovered"],
  ]);
  expect(f.owner.prepare("SELECT seq FROM conversation_messages WHERE session_id=?").pluck().all(siblingSession)).toEqual([4]);
  const before = f.snapshot();
  expect(f.submit()).toEqual({ status: "held", code: "cut-changed" });
  expect(await applyContextBackfill(f.approval, f.ports, prior.planDigest, 16)).toEqual({ status: "held", code: "cut-changed" });
  expect(f.snapshot()).toEqual(before);
});

it("observes an intervening ordinary commit instead of submitting that page again", async () => {
  const f = await readyConversationBatch();
  f.receive(f.next);
  const before = f.snapshot();
  expect(f.submit()).toEqual({ status: "held", code: "cut-changed" });
  expect(f.snapshot()).toEqual(before);
});

it.each(["ordinary feed", "backfill"])("keeps the same collision boundary when %s first sees an uncovered page", async first => {
  const f = await readyConversationBatch("row-key");
  const before = f.snapshot();
  if (first === "ordinary feed") f.receive(f.next);
  const hold = { status: "held", code: "feed-collision", feed: { sessionId: legacySession, cursor: 3, collisionSeq: 7 } };
  expect(f.submit()).toEqual(hold);
  expect(conversationFeedPosition(f.owner, legacySession)).toEqual({ cursor: 3, head: 8, collision: { seq: 7, through: 8 } });
  expect(f.snapshot().rows).toEqual(before.rows);
  expect(conversationHits(f.owner, { sessionId: legacySession, query: "uncovered", limit: 3 })).toEqual([]);
  const heldSnapshot = f.snapshot();
  expect(f.submit()).toEqual(hold);
  expect(f.snapshot()).toEqual(heldSnapshot);
});

it.each(["replay", "skip", "different generation", "sibling row", "over-cap row"])("refuses %s before opening for writes", kind => {
  const f = conversationBatch();
  const frame = { ...f.work.frame };
  switch (kind) {
    case "replay": frame.page = f.page(f.prefix, 0); break;
    case "skip": frame.page = f.page(f.next, 5); break;
    case "different generation": frame.generation = "b".repeat(32); break;
    case "sibling row": frame.page = f.page({ ...f.next, scope: null }, 3); break;
    case "over-cap row": {
      const row = frame.page.rows[0];
      if (row.type !== "message") throw new Error("Fixture first row is not a message");
      frame.page = { ...frame.page, rows: [{ ...row, text: "a".repeat(128 * 1024) }, ...frame.page.rows.slice(1)] };
      break;
    }
  }
  const code = kind === "sibling row" ? "nonportable-row" : kind === "over-cap row" ? "limit-exceeded" : "cut-changed";
  const before = f.snapshot();
  expect(f.submit({ ...f.work, frame })).toEqual({ status: "held", code });
  expect(f.writes).toEqual([]);
  expect(f.snapshot()).toEqual(before);
});

it.each([
  ["store-changed", "UPDATE roam_meta SET stream_id='00000000-0000-4000-8000-000000000099'"],
  ["layout-drift", "CREATE TRIGGER staged_conversation AFTER INSERT ON conversation_messages BEGIN SELECT 1; END"],
])("holds %s between the last read and the conversation write", async (code, change) => {
  const f = await readyConversationBatch(), before = f.snapshot();
  f.beforeWrite(() => f.owner.exec(change));
  expect(f.submit()).toEqual({ status: "held", code });
  expect(f.writes).toEqual([boxRepo]); // It got past the pre-open read proof.
  expect(f.snapshot()).toEqual(before);
});

it("uses the same writer fence as the normal conversation receiver", async () => {
  const f = await readyConversationBatch(), before = f.snapshot();
  const ordinaryCatalog = openDb(join(f.catalog.root, "store.db"), { fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: 0 });
  try {
    withStoreLinkFence(ordinaryCatalog, () => {
      expect(f.submit()).toEqual({ status: "held", code: "busy" });
      expect(f.writes).toEqual([]);
    });
  } finally { ordinaryCatalog.close(); }
  expect(f.snapshot()).toEqual(before);
  expect(f.submit()).toEqual({ status: "received", position: { cursor: 8, head: 8, collision: null } });
});

it("holds an away home with no recorded departure", async () => {
  const f = fixture(), before = f.snapshot();
  f.departures.delete(primary.home.moveId!);
  expect(await f.plan()).toEqual({ status: "held", code: "coverage-unproved" });
  expect(f.argsSent).toEqual([]);
  expect(f.snapshot()).toEqual(before);
});

it("reports a historical candidate absent from the runtime roster without using it to plan work", async () => {
  const f = fixture(), baseline = await f.plan(), before = f.snapshot();
  if (baseline.status !== "planned") throw new Error("Fixture dry run did not plan");
  const absent = "historical-only" as SessionId;
  const result = await planContextBackfill({ ...f.approval, historicalCandidates: [absent] }, f.ports, 16);
  expect(result).toEqual({ ...baseline, unprovedCandidates: [absent] });
  expect(f.argsSent.every(args => args.request.basis.scope.kind !== "session" || args.request.basis.scope.home.sessionId !== absent)).toBe(true);
  expect(f.snapshot()).toEqual(before);
});

it("reports invalid candidate positions without echoing an unsafe ID or selecting work", async () => {
  const f = fixture(), baseline = await f.plan(), calls = f.argsSent.length;
  expect(baseline.status).toBe("planned");
  const result = await planContextBackfill({ ...f.approval,
    historicalCandidates: ["/synthetic/private-name", "historical-only"] as SessionId[] }, f.ports, 16);
  expect(result).toEqual({ ...baseline, unprovedCandidates: ["historical-only"], invalidCandidatePositions: [0] });
  expect(f.argsSent).toHaveLength(2 * calls);
  expect(JSON.stringify(result)).not.toContain("private-name");
});

const manifestUndo = {
  ...approvedInspect.request.undo!, sessionId: primary.home.sessionId, previousEntryId: null,
  stores: {
    repo: { machineId: boxRepo.machineId, storeKey: boxRepo.storeKey, streamId: boxRepo.streamId },
    project: { machineId: boxWorktree.machineId, storeKey: boxWorktree.storeKey, streamId: boxWorktree.streamId },
  },
};

it.each(["omitted", "replaced hash", "wrong approved stream", "mismatched manifest", "unlinked attempt"])(
  "holds %s manifest evidence before sending an inspect", async kind => {
    const f = fixture(), id = primary.home.moveId!, departure = f.departures.get(id)!;
    let entry: Omit<typeof manifestUndo, "previousEntryId"> & { previousEntryId: string | null } = manifestUndo;
    let manifest = manifestDigest;
    const ref = approvedInspect.request.undo!;
    let undos = [ref];
    switch (kind) {
      case "omitted": undos = []; break;
      case "replaced hash": undos = [{ ...ref, sha256: digest("different approved ledger bytes") }]; break;
      case "wrong approved stream": entry = { ...manifestUndo, stores: { ...manifestUndo.stores,
        project: { ...manifestUndo.stores.project, streamId: uuid(210) } } }; break;
      case "mismatched manifest": manifest = digest("another release manifest"); break;
      case "unlinked attempt": entry = { ...manifestUndo, previousEntryId: uuid(211) }; break;
    }
    f.departures.set(id, { ...departure, repo: { ...departure.repo, undos }, worktree: { ...departure.worktree, undos } });
    const approval = { ...f.approval, undoEvidence: { manifestDigest: manifest, entries: [entry] } };
    const before = f.snapshot();
    const result = await planContextBackfill(approval, f.ports, 16);
    expect({ result, requests: f.argsSent.length }).toEqual({ result: { status: "held", code: "undo-unverified" }, requests: 0 });
    expect(f.snapshot()).toEqual(before);
  });

it("reports manifest sessions outside the away roster without inspecting them", async () => {
  const f = fixture(), sessionId = "synthetic-off-roster" as SessionId;
  const approval = { ...f.approval, undoEvidence: { manifestDigest, entries: [{ ...manifestUndo, sessionId }] } };
  const baseline = await f.plan(), attempts = f.argsSent.length;
  expect(baseline).toMatchObject({ status: "planned" });
  expect(await planContextBackfill(approval, f.ports, 16)).toEqual({ ...baseline, unprovedCandidates: [sessionId] });
  expect(f.argsSent).toHaveLength(2 * attempts);
  expect(f.argsSent.every(args => args.request.undo === null)).toBe(true);
});

it("groups repo content once per approved pair and cut, not conversations across sessions", async () => {
  const f = fixture();
  const prior = f.departures.get(primary.home.moveId!)!;
  const source = f.sourceContent(hubWorktree, prior.worktree.sourceCut.through);
  if (source.status !== "observed") throw new Error("Synthetic source did not read");
  f.departures.set(primary.home.moveId!, { ...prior, content: { sourceCut: source.cut, recipientsDigest: digest("approved recipient set") } });
  const another = (n: number): BackfillSessionScope => ({ ...primary,
    home: { ...primary.home, sessionId: `session-other-${n}` as SessionId, moveId: `v0-${uuid(n)}` as RelocateId },
    departureDigest: digest(`departure-${n}`) });
  f.addHome(another(101), { content: true });
  f.addHome(another(102), { content: true, separate: true });
  const result = await f.plan();
  if (result.status !== "planned") throw new Error(`Fixture group did not plan: ${result.code}`);
  const content = f.argsSent.filter(args => args.request.page.family === "content");
  const conversations = f.argsSent.filter(args => args.request.page.family === "conversation");
  expect(content.map(args => [args.request.basis.sourceCut.source.storeKey, args.target.storeKey])).toEqual([
    ["worktree:fixture:main", "worktree:fixture:main"], ["worktree:other:branch", "worktree:other:branch"],
  ]);
  expect(f.db(boxRepo).prepare("SELECT name FROM sqlite_schema WHERE name IN ('content','content_fts','status_reports')").all()).toEqual([]);
  expect(f.db(boxWorktree).prepare("SELECT name FROM sqlite_schema WHERE name='conversation_messages'").all()).toEqual([]);
  expect(content.every(args => args.request.basis.scope.kind === "repo-content")).toBe(true);
  expect(conversations.map(args => args.request.basis.scope)).toEqual([primary, another(101), another(102)]);
  expect(conversations.slice(1).every(args => args.request.undo === null)).toBe(true);
  f.homes.reverse();
  expect(await f.plan()).toEqual(result);
});

type SyntheticLedger = ReturnType<typeof legacyLedgerFixture>;
const ledgerStores = { project: boxWorktree, repo: boxRepo };
const undoHold = { status: "held", code: "undo-unverified", feed: null, lastReceiptDigest: null };

function inspectLedger(fixture: SyntheticLedger, artifact: ReturnType<SyntheticLedger["publish"]>, options: {
  family?: BackfillInspectionArgs["request"]["page"]["family"]; after?: number | string | null; limit?: number;
  prAbsence?: BackfillPrAbsence;
  args?: Partial<BackfillInspectionArgs>; ref?: BackfillInspectionArgs["request"]["undo"];
  entries?: readonly typeof artifact.entry[];
  contentApproval?: BackfillContentAdmission;
} = {}) {
  const family = options.family ?? "status_reports";
  const repo = family === "conversation";
  const pin = repo ? boxRepo : boxWorktree;
  const args: BackfillInspectionArgs = { ...approvedInspect, target: pin,
    request: { action: "inspect-backfill", basis: { scope: primary,
      sourceCut: { ...approvedInspect.request.basis.sourceCut, source: repo ? hubRepo : hubWorktree } },
    page: { family, after: options.after ?? null, limit: options.limit ?? 16 }, undo: options.ref === undefined ? artifact.undo : options.ref },
    ...options.args };
  const db = openDbReadOnly((repo ? fixture.repo : fixture.project).raw.name, { busyTimeoutMs: 0 })!;
  try {
    const store = { pin, db, contentApproval: options.contentApproval, prAbsence: options.prAbsence,
      undoEvidence: { manifestDigest, entries: options.entries ?? [artifact.entry] }, readProof() {
      return { departureProofDigest: primary.departureDigest, schemaDigest: digest("unproved synthetic schema"),
        projectionDigest: digest("synthetic read cut"), items: [], nextAfter: null };
    } };
    return db.raw.transaction(() => inspectBackfill(args, store)).deferred();
  } finally { db.close(); }
}

it.each([1, 2] as const)("proves format %i from a private ledger and actual scoped SQL rows", format => {
  const f = legacyLedgerFixture(format, ledgerStores);
  const artifact = f.publish([f.header, ...f.committed, { prepare: [f.laterReport] }, { commit: true },
    ...(format === 2 ? [{ done: true }] : [])]);
  const version = format === 1 ? 3 : 7;
  const first = inspectLedger(f, artifact, { limit: 1 });
  const second = inspectLedger(f, artifact, { limit: 1, after: version });
  expect(first).toMatchObject({ status: "observed", proof: { items: [{ ordinal: version,
    rowFingerprint: reportFingerprints[version], state: "present", evidence: `undo-${format}` }], nextAfter: version,
    undo: { ...artifact.undo, through: 4, tail: "complete" } } });
  expect(second).toMatchObject({ status: "observed", proof: { items: [{ ordinal: 9, rowFingerprint: reportFingerprints[9],
    evidence: `undo-${format}` }], nextAfter: null } });
  if (first.status !== "observed" || second.status !== "observed") throw new Error("Legacy proof held");
  expect(first.proof.schemaDigest).toEqual(second.proof.schemaDigest);
  expect(first.proof.schemaDigest).not.toBe(digest("unproved synthetic schema"));
  expect(JSON.stringify(first)).not.toMatch(/report_json|synthetic\/|heading|markup/);
});

it("reads both approved ledgers in continuation order and holds when one is unavailable", async () => {
  const history = legacyLedgerFixture(1, ledgerStores), f = fixture(), id = primary.home.moveId!;
  beginConversationFeed(history.repo, { scope: primary.home.sessionId, sourceStream: hubRepo.streamId,
    targetStream: boxRepo.streamId, generation: fixedFeed.generation, head: fixedFeed.head });
  const first = history.publish([history.header, ...history.committed], "", uuid(199));
  const second = history.publish([history.header, { prepare: [history.laterReport] }, { commit: true }, { done: true }], "", uuid(99));
  const entries = [first.entry, second.entry], previous = f.departures.get(id)!;
  f.approval.undoEvidence = { manifestDigest, entries: [
    { ...manifestUndo, ...second.undo, previousEntryId: first.undo.entryId },
    { ...manifestUndo, ...first.undo },
  ] };
  const undos = [second.undo, first.undo];
  f.departures.set(id, { ...previous, repo: { ...previous.repo, undos }, worktree: { ...previous.worktree, undos } });
  f.ports.inspect = async args => {
    f.argsSent.push(args);
    return inspectLedger(history, first, { args, entries, family: args.request.page.family });
  };
  const before = f.snapshot(), plan = await f.plan();
  expect(plan).toMatchObject({ status: "planned" });
  for (const family of ["conversation", "decisions", "status_reports", "status_pull_requests"]) {
    expect(f.argsSent.filter(args => args.request.page.family === family).map(args => args.request.undo)).toEqual([first.undo, second.undo]);
  }
  expect(f.argsSent.filter(args => args.request.page.family === "status_reports")
    .every(args => args.target.instanceDigest === boxWorktree.instanceDigest)).toBe(true);
  expect(f.snapshot()).toEqual(before);
  unlinkSync(second.file);
  expect(await f.plan()).toEqual({ status: "held", code: "undo-unverified" });
});

it("uses actual stable conversation keys and returns no sibling ledger proof", () => {
  const f = legacyLedgerFixture(1, ledgerStores), artifact = f.publish([f.header, ...f.committed]);
  const result = inspectLedger(f, artifact, { family: "conversation" });
  expect(result).toMatchObject({ status: "observed", proof: { items: [
    { ordinal: 2, rowFingerprint: sessionFingerprint, evidence: "undo-1" },
    { ordinal: 4, rowFingerprint: messageFingerprint, evidence: "undo-1" },
  ] } });
  expect(JSON.stringify(result)).not.toMatch(/sequoia|unrelated|other-key|session-sibling/);
  f.repo.exec("UPDATE conversation_messages SET row_key='different-key' WHERE id=71");
  expect(inspectLedger(f, artifact, { family: "conversation" })).toMatchObject(undoHold);
});

it.each(["wrong hash", "unknown entry", "omitted reference", "wrong manifest", "wrong instance", "unavailable file", "unsafe mode", "symlink"])(
  "holds %s without relying on the supplied ledger reference", kind => {
    const f = legacyLedgerFixture(2, ledgerStores), artifact = f.publish([f.header, ...f.committed, { done: true }]);
    const options: Parameters<typeof inspectLedger>[2] = {};
    switch (kind) {
      case "wrong hash":
        options.ref = { ...artifact.undo, sha256: digest("wrong raw hash") };
        options.entries = [{ ...artifact.entry, sha256: options.ref.sha256 }]; // Approved hash must still match actual bytes.
        break;
      case "unknown entry": options.entries = []; break;
      case "omitted reference": options.ref = null; break;
      case "wrong manifest": options.args = { manifestDigest: digest("unapproved evidence manifest") }; break;
      case "wrong instance": options.entries = [{ ...artifact.entry, stores: { ...ledgerStores,
        project: { ...boxWorktree, instanceDigest: digest("different store inode") } } }]; break;
      case "unavailable file": unlinkSync(artifact.file); break;
      case "unsafe mode": chmodSync(artifact.file, 0o644); break;
      case "symlink": symlinkSync(artifact.file, `${artifact.file}.link`);
        options.entries = [{ ...artifact.entry, file: `${artifact.file}.link` }]; break;
    }
    const before = f.project.prepare("SELECT version,report_json FROM status_reports ORDER BY version").all();
    expect(inspectLedger(f, artifact, options)).toMatchObject(undoHold);
    expect(f.project.prepare("SELECT version,report_json FROM status_reports ORDER BY version").all()).toEqual(before);
  });

it.each(["format-1 session key", "format-2 session field", "store stream", "equal counts and changed report", "unfinished prepare", "data after done", "oversized record"])(
  "refuses %s even with matching approved file bytes", kind => {
    const format = kind === "format-1 session key" ? 1 : 2;
    const f = legacyLedgerFixture(format, ledgerStores);
    let header: unknown = f.header, tail: readonly unknown[] = [{ done: true }], fragment = "";
    switch (kind) {
      case "format-1 session key": tail = [{ prepare: [["status_reports", ["other-session", 9], reportFingerprints[9]]] }, { commit: true }]; break;
      case "format-2 session field": header = { ...f.header, session: "other-session" }; break;
      case "store stream": header = { ...f.header, stores: { ...f.header.stores,
        project: ["/synthetic/project.db", [boxWorktree.machineId, uuid(33), boxWorktree.storeKey]] } }; break;
      case "equal counts and changed report": f.project.prepare("UPDATE status_reports SET report_json=? WHERE version=7").run('{"heading":"different"}'); break;
      case "unfinished prepare": tail = []; fragment = '{"prepare":[["status_reports",'; break;
      case "data after done": tail = [{ done: true }, { prepare: [f.laterReport] }]; break;
      case "oversized record": tail = [{ prepare: ["a".repeat(256 * 1024)] }]; break;
    }
    const artifact = f.publish([header, ...f.committed, ...tail], fragment);
    expect(inspectLedger(f, artifact)).toMatchObject(undoHold);
  });

it.each(["unacknowledged prepare", "torn commit", "torn end marker", "missing format 2 end marker"])(
  "requires exact SQL read-back for a %s", kind => {
    const f = legacyLedgerFixture(2, ledgerStores);
    const pending = { prepare: [f.laterReport] };
    const paired = kind === "torn end marker" || kind === "missing format 2 end marker";
    const fragment = kind === "torn commit" ? '{"comm' : kind === "torn end marker" ? '{"don' : "";
    const artifact = f.publish([f.header, ...f.committed, pending, ...(paired ? [{ commit: true }] : [])], fragment);
    expect(inspectLedger(f, artifact)).toMatchObject({ status: "observed", proof: { undo: { through: 4, tail: "sql-proved" },
      items: [{ ordinal: 7, evidence: "undo-2" }, { ordinal: 9, rowFingerprint: reportFingerprints[9], evidence: "undo-2" }] } });
    // An equal count, equal payload, and wrong SQL key cannot prove the tail.
    f.project.exec("UPDATE status_reports SET version=10 WHERE version=9");
    expect(inspectLedger(f, artifact)).toMatchObject(undoHold);
});

it("does not prove a partially matching unacknowledged status batch", () => {
  const f = legacyLedgerFixture(2, ledgerStores);
  // The destination has the shifted row but still has the old version too.
  f.project.prepare("INSERT INTO status_reports (session_id,version,report_json,created_at) VALUES (?,1,?,42)")
    .run(primary.home.sessionId, legacyReport);
  const artifact = f.publish([f.header, ...f.committed.slice(0, 4), { prepare: [f.report, f.laterReport] }]);
  expect(inspectLedger(f, artifact)).toMatchObject(undoHold);
});

it("holds ordinary schema drift without adding or inspecting generated keys as input", () => {
  const f = legacyLedgerFixture(2, ledgerStores), artifact = f.publish([f.header, ...f.committed, { done: true }]);
  expect(f.project.prepare("SELECT roam_key FROM status_reports WHERE version=7").pluck().get()).toBe("session-fixture/7");
  f.project.exec("ALTER TABLE status_reports RENAME COLUMN report_json TO payload");
  expect(inspectLedger(f, artifact)).toMatchObject({ status: "held", code: "layout-drift" });
});

async function madeBackup(f: ReturnType<typeof conversationBatch>) {
  const receipt = await f.prepare();
  expect(receipt.status, receipt.status === "held" ? `Fixture backup held: ${receipt.code}` : undefined).toBe("complete");
  expect(receipt).toMatchObject({ version: 1, action: "backup-backfill", status: "complete", target: boxRepo,
    releaseId, workId: f.args.request.step.workId, requestDigest: f.args.requestDigest, index: 0, previousReceiptDigest: null,
    receiptDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  if (!receipt || receipt.status !== "complete") throw new Error("Fixture backup did not commit");
  return receipt;
}

it("backs up committed WAL rows with SQLite and reuses a verified receipt after losing the reply", async () => {
  const f = conversationBatch(), before = f.snapshot();
  expect(lstatSync(f.owner.raw.name + "-wal").size).toBeGreaterThan(32);
  const receipt = await madeBackup(f);
  const [dir] = readdirSync(f.directory);
  const saved = join(f.directory, dir, "snapshot.db");
  const bytes = readFileSync(saved); // Completed private synthetic copy, not the source.
  expect(receipt.proof).toEqual({ backupId: expect.any(String), bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") });
  expect(lstatSync(join(f.directory, dir)).mode & 0o777).toBe(0o700);
  expect(lstatSync(saved).mode & 0o777).toBe(0o600);
  expect(lstatSync(join(f.directory, dir, "verified.json")).mode & 0o777).toBe(0o600);
  const copy = openDbReadOnly(saved, { busyTimeoutMs: 0 })!;
  try {
    expect(copy.prepare("SELECT id,seq,row_key,session_id,text FROM conversation_messages WHERE session_id=? ORDER BY seq").all(legacySession))
      .toEqual(before.rows);
    expect(copy.prepare("PRAGMA quick_check").pluck().all()).toEqual(["ok"]);
  } finally { copy.close(); }
  expect(await f.prepare()).toEqual(receipt);
  expect(readdirSync(f.directory)).toEqual([dir]);
  expect(readdirSync(join(f.directory, dir)).sort()).toEqual(["snapshot.db", "verified.json"]);
  expect(JSON.stringify(receipt)).not.toContain(f.directory);
  expect(f.writes).toEqual([]);
  expect(f.snapshot()).toEqual(before);
  expect(f.resume(receipt.receiptDigest)).toEqual({ status: "received", position: { cursor: 8, head: 8, collision: null } });
});

it("refuses a restore without a private backup before the writer opens", () => {
  const f = conversationBatch(), before = f.snapshot();
  expect(f.resume(digest("not a backup receipt"))).toEqual({ status: "held", code: "backup-unverified" });
  expect(f.writes).toEqual([]);
  expect(f.snapshot()).toEqual(before);
});

it.each(["missing receipt", "changed bytes", "wrong instance", "other plan", "other cut", "changed authority", "installed trigger"])(
  "rechecks %s on resume before the writer opens", async kind => {
    const f = conversationBatch(), saved = await madeBackup(f);
    const dir = join(f.directory, readdirSync(f.directory)[0]);
    let work: Partial<typeof f.work> = {};
    let code = "backup-unverified";
    switch (kind) {
      case "missing receipt": unlinkSync(join(dir, "verified.json")); break;
      case "changed bytes": writeFileSync(join(dir, "snapshot.db"), "not a backup of the admitted store"); break;
      case "wrong instance": f.replace(); code = "store-changed"; break;
      case "other plan": work = { planDigest: digest("other accepted plan") }; break;
      case "other cut": work = { basis: { ...f.work.basis, sourceCut: { ...f.work.basis.sourceCut,
        projectionDigest: digest("different cut") } } }; break;
      case "changed authority": f.revoke(); code = "authority-stale"; break;
      case "installed trigger": f.owner.exec("CREATE TRIGGER fixture_msg AFTER INSERT ON conversation_messages BEGIN SELECT 1; END");
        code = "layout-drift"; break;
    }
    const before = f.snapshot();
    expect(f.resume(saved.receiptDigest, work)).toEqual({ status: "held", code });
    if (kind === "missing receipt" || kind === "changed bytes") {
      expect(await f.prepare()).toMatchObject({ status: "held", code: "backup-unverified" });
      expect(readdirSync(f.directory)).toEqual([dir.split("/").at(-1)]);
    }
    expect(f.writes).toEqual([]);
    expect(f.snapshot()).toEqual(before);
  });

const contentRows = (db: Db) => db.prepare("SELECT id,source,path,hash,heading,chunk,is_code,created_at FROM content ORDER BY id").all();
const contentSearch = (db: Db) => db.prepare(`SELECT c.id,c.source,c.path,c.is_code FROM content_fts
  JOIN content c ON c.id=content_fts.rowid WHERE content_fts MATCH 'lichen' ORDER BY c.id`).all();

function historicalContent(format: 1 | 2, mutation?: "ambiguous" | "bad FTS" | "missing FTS" | "missing row" | "changed row", frameLimit = 2) {
  const f = fixture(), history = legacyLedgerFixture(format, ledgerStores), id = primary.home.moveId!;
  const hub = f.db(hubWorktree), owner = history.project;
  hub.exec("DELETE FROM content_fts; DELETE FROM content");
  const path = "/synthetic/private-notes/branch.md";
  const repeated = { source: path, path, hash: "old-source-hash", heading: "Fixture heading", chunk: "lichen repeated" };
  seedContent(hub, repeated);
  seedContent(hub, { ...repeated, code: 1 });
  seedContent(hub, repeated); // This identical occurrence lands in the next frame.
  const url = "https://fixture-user:fixture-pass@fixture.invalid/doc?private-query=1#private-fragment";
  seedContent(hub, { source: url, chunk: "lichen remote" });
  seedContent(hub, { source: url.replace("=1", "=2"), chunk: "lichen remote" });
  const legacy = seedContent(owner, { ...repeated, path: format === 2 ? null : path });
  const unrelated = seedContent(owner, { source: "unrelated fixture", chunk: "native evergreen" });
  switch (mutation) {
    case "ambiguous": seedContent(owner, repeated); break;
    case "bad FTS": owner.prepare("UPDATE content_fts SET heading='stale heading' WHERE rowid=?").run(legacy.id); break;
    case "missing FTS": owner.prepare("DELETE FROM content_fts WHERE rowid=?").run(legacy.id); break;
    case "missing row": owner.prepare("DELETE FROM content_fts WHERE rowid=?").run(legacy.id);
      owner.prepare("DELETE FROM content WHERE id=?").run(legacy.id); break;
    case "changed row": owner.prepare("UPDATE content SET path='/synthetic/other-path' WHERE id=?").run(legacy.id); break;
  }
  const artifact = history.publish([history.header, { prepare: [legacy.record] }, { commit: true },
    ...(format === 2 ? [{ done: true }] : [])]);
  const prior = f.departures.get(id)!;
  // Small frames make occurrence ordering across boundaries observable.
  const source = f.sourceContent(hubWorktree, prior.worktree.sourceCut.through, frameLimit);
  if (source.status !== "observed") throw new Error(`Fixture content source held: ${source.code}`);
  const recipientsDigest = digest("fixture content recipients"), content = { sourceCut: source.cut, recipientsDigest };
  f.approval.undoEvidence = { manifestDigest, entries: [{ ...manifestUndo, ...artifact.undo }] };
  f.departures.set(id, { ...prior, repo: { ...prior.repo, undos: [artifact.undo] },
    worktree: { ...prior.worktree, undos: [artifact.undo] }, content });
  const readSourceCut = f.ports.readSourceCut;
  f.ports.readSourceCut = async basis => basis.scope.kind === "repo-content"
    ? f.sourceContent(basis.sourceCut.source, basis.sourceCut.through, frameLimit) : readSourceCut(basis);
  beginConversationFeed(history.repo, { scope: primary.home.sessionId, sourceStream: hubRepo.streamId,
    targetStream: boxRepo.streamId, generation: fixedFeed.generation, head: fixedFeed.head });
  const observedContent: BackfillInspection[] = [];
  function inspectContent(args: BackfillInspectionArgs, contentApproval = f.contentAdmission(args)) {
    return inspectLedger(history, artifact, { family: "content", args, contentApproval });
  }
  f.ports.inspect = async args => {
    f.argsSent.push(args);
    const family = args.request.page.family;
    if (family !== "content") return inspectLedger(history, artifact, { args, family });
    const reply = inspectContent(args);
    if (reply.status === "observed") observedContent.push(reply.proof);
    return reply;
  };
  const catalog = createReplica("global", boxWorktree.machineId);
  onTestFinished(() => catalog.close());
  const opens: BackfillPin[] = [];
  const store = {
    catalog: catalog.db, backup: { directory: realpathSync(mkdtempSync(join(catalog.root, "backups-"))), maxBytes: 4 * 1024 * 1024, minFreeBytes: 0 },
    checkCurrent: () => null,
    openReadOnly: () => ({ pin: boxWorktree, db: openDbReadOnly(owner.raw.name, { busyTimeoutMs: 0 })! }),
    withVerifiedWrite<T>(work: { target: BackfillPin }, run: (db: Db) => T): T { opens.push(work.target); return run(owner); },
  };
  const args = () => f.argsSent.find(args => args.request.page.family === "content")!;
  return { ...f, owner, artifact, source, legacy, unrelated, path, url, store, opens, args, inspectContent, observedContent };
}

async function readyContentBatch(f: ReturnType<typeof historicalContent>) {
  const plan = await f.plan();
  expect(plan).toMatchObject({ status: "planned" });
  if (plan.status !== "planned") throw new Error(`Content planning held: ${plan.code}`);
  const basis = plan.scopes.find(scope => scope.basis.scope.kind === "repo-content")!.basis;
  if (basis.scope.kind !== "repo-content") throw new Error("No content scope");
  const base = { version: 1 as const, hubMachineId, manifestDigest, releaseId, target: boxWorktree,
    request: { action: "backup-backfill" as const, basis, planDigest: plan.planDigest,
      step: { workId: uuid(131), index: 0, previousReceiptDigest: null } } };
  const wire = JSON.stringify(base, (_key, value) => value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const saved = await backupBackfill({ ...base, requestDigest: createHash("sha256")
    .update("spider/roam/release-p/v1/request\n").update(wire).digest("hex") as BackfillDigest }, f.store);
  expect(saved).toMatchObject({ status: "complete", target: boxWorktree });
  if (saved.status !== "complete") throw new Error(`Content backup held: ${saved.code}`);
  const batches = planBackfillContent(f.source.content, f.observedContent.flatMap(proof => proof.items));
  if ("status" in batches) throw new Error(`Content batch projection held: ${batches.code}`);
  const binding = { releaseId, manifestDigest, planDigest: plan.planDigest, target: boxWorktree, basis: { ...basis, scope: basis.scope } };
  return { batches, apply: (batch: BackfillContentBatch, backupReceiptDigest = saved.receiptDigest) =>
    applyBackfillContentBatch({ ...binding, batch, backupReceiptDigest }, f.store) };
}

it.each([1, 2] as const)("adopts format %i content and writes distinct uncovered occurrences with safe labels", async format => {
  const f = historicalContent(format), before = contentRows(f.owner);
  const { batches, apply } = await readyContentBatch(f);
  expect(contentRows(f.owner)).toEqual(before);
  expect(f.observedContent[0]).toMatchObject({ items: [
    { ordinal: f.legacy.id, evidence: `undo-${format}`, rowFingerprint: f.legacy.record[2] },
    { ordinal: f.unrelated.id, evidence: "sql" },
  ], undo: { ...f.artifact.undo, through: 1, tail: "complete" } });
  expect(JSON.stringify(f.observedContent)).not.toMatch(/lichen|private-notes|fixture\.invalid/);
  const rows = batches.flatMap(batch => batch.frame.rows);
  expect(rows.map(row => row.occurrence)).toEqual([1, 1, 2, 1, 1]);
  expect(rows[0].sourceIdentityDigest).toEqual(rows[2].sourceIdentityDigest);
  expect(rows[3].sourceIdentityDigest).not.toEqual(rows[4].sourceIdentityDigest);
  expect(JSON.stringify(rows)).not.toMatch(/"path"|private-notes|fixture\.invalid|fixture-pass|private-query|private-fragment/);
  expect(rows.every(row => /^historical content [0-9a-f]{64}$/.test(row.source))).toBe(true);
  for (const batch of batches) expect(apply(batch)).toMatchObject({ status: "checked", ftsDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(f.opens).toEqual(batches.map(() => boxWorktree));
  expect(contentRows(f.owner)).toEqual([...before, ...rows.slice(1).map(({ source, hash, heading, chunk, is_code, created_at }, i) =>
    ({ id: i + 3, source, path: null, hash, heading, chunk, is_code, created_at }))]);
  expect(contentSearch(f.owner)).toEqual([
    { id: 1, source: f.path, path: format === 2 ? null : f.path, is_code: 0 },
    ...rows.slice(1).map((row, i) => ({ id: i + 3, source: row.source, path: null, is_code: row.is_code })),
  ]);
});

it.each([
  ["ambiguous", "coverage-unproved"], ["bad FTS", "coverage-unproved"], ["missing FTS", "coverage-unproved"],
  ["missing row", "undo-unverified"], ["changed row", "undo-unverified"],
] as const)("holds %s historical content without changing rows or issuing a backup", async (mutation, code) => {
  const f = historicalContent(2, mutation), before = [contentRows(f.owner), contentSearch(f.owner)];
  expect(await f.plan()).toEqual({ status: "held", code });
  expect(f.argsSent.some(args => args.request.page.family === "content")).toBe(true);
  expect([contentRows(f.owner), contentSearch(f.owner)]).toEqual(before);
  expect(readdirSync(f.store.backup.directory)).toEqual([]);
  expect(f.opens).toEqual([]);
});

it("holds a content inspection without the recorded recipients or roster's ledger proof", async () => {
  const f = historicalContent(2);
  expect(await f.plan()).toMatchObject({ status: "planned" });
  const args = f.args(), admitted = f.contentAdmission(args);
  expect(f.inspectContent(args, { ...admitted, recipientsDigest: digest("other recipients") })).toMatchObject({ status: "held", code: "coverage-unproved" });
  const claimed = { ...args, request: { ...args.request, undo: null } };
  expect(f.inspectContent(claimed)).toMatchObject(undoHold);
  expect(f.inspectContent({ ...args, request: { ...args.request, undo: { ...f.artifact.undo, entryId: uuid(156) } } })).toMatchObject(undoHold);
});

it("requires a verified content backup and refuses an unsanitized frame before the writer opens", async () => {
  const f = historicalContent(2), { batches, apply } = await readyContentBatch(f), before = contentRows(f.owner);
  const batch = batches[0];
  expect(apply(batch, digest("absent backup"))).toEqual({ status: "held", code: "backup-unverified" });
  expect(apply({ ...batch, frame: { ...batch.frame, rows: [{ ...batch.frame.rows[0], source: f.url }] } }))
    .toEqual({ status: "held", code: "nonportable-row" });
  expect(contentRows(f.owner)).toEqual(before);
  expect(f.opens).toEqual([]);
});

it("rolls back an entire content batch if a later destination FTS ID is occupied", async () => {
  const f = historicalContent(2, undefined, 5), { batches, apply } = await readyContentBatch(f);
  f.owner.exec("INSERT INTO content_fts (rowid,source,chunk) VALUES (4,'unrelated','orphan')");
  const before = contentRows(f.owner), fts = f.owner.prepare("SELECT rowid,source,heading,chunk FROM content_fts ORDER BY rowid").all();
  // The first insert takes ID 3. The second would collide with FTS ID 4.
  expect(apply(batches[0])).toEqual({ status: "held", code: "coverage-unproved" });
  expect(f.opens).toEqual([boxWorktree]);
  expect(contentRows(f.owner)).toEqual(before);
  expect(f.owner.prepare("SELECT rowid,source,heading,chunk FROM content_fts ORDER BY rowid").all()).toEqual(fts);
});

function makeStatus(version: number, headline: string, created_at: number, session_id = primary.home.sessionId): BackfillStatusRow {
  return { session_id, version, report_json: JSON.stringify({ headline, done: [], now: [], next: [] }), created_at };
}
function putStatus(db: Db, row: BackfillStatusRow): void {
  db.prepare("INSERT INTO status_reports (session_id,version,report_json,created_at) VALUES (?,?,?,?)")
    .run(row.session_id, row.version, row.report_json, row.created_at);
}
function statusRows(db: Db, sessionId = primary.home.sessionId): BackfillStatusRow[] {
  return db.prepare(selectStatus).all(sessionId) as BackfillStatusRow[];
}
function statusLedgerRow({ session_id, version, report_json, created_at }: BackfillStatusRow, from?: number) {
  // These synthetic reports are ASCII. The legacy fingerprint covers all four SQL fields.
  return ["status_reports", [session_id, version], digest([session_id, version, report_json, created_at]),
    ...(from === undefined ? [] : [from])];
}

function statusFixture(hub: readonly BackfillStatusRow[], local: readonly BackfillStatusRow[], legacy?: {
  format: 1 | 2; copied: readonly BackfillStatusRow[]; shift?: { row: BackfillStatusRow; from: number };
}) {
  const f = fixture(), history = legacy && legacyLedgerFixture(legacy.format, ledgerStores);
  const owner = history?.project ?? f.db(boxWorktree);
  owner.prepare("DELETE FROM status_reports WHERE session_id=?").run(primary.home.sessionId);
  for (const row of hub) putStatus(f.db(hubWorktree), row);
  for (const row of local) putStatus(owner, row);
  f.pinWorktreeCut();

  const ordinaryInspect = f.ports.inspect;
  const pages = new Map<number | string | null, BackfillInspection["items"]>();
  let baseInspect = ordinaryInspect;
  if (legacy && history) {
    const records = legacy.copied.map(row => statusLedgerRow(row));
    if (legacy.shift) records.unshift(statusLedgerRow(legacy.shift.row, legacy.shift.from));
    const artifact = history.publish([history.header, { prepare: records }, { commit: true },
      ...(legacy.format === 2 ? [{ done: true }] : [])]);
    const id = primary.home.moveId!, prior = f.departures.get(id)!, undos = [artifact.undo];
    f.approval.undoEvidence = { manifestDigest, entries: [{ ...manifestUndo, ...artifact.undo }] };
    f.departures.set(id, { ...prior, repo: { ...prior.repo, undos }, worktree: { ...prior.worktree, undos } });
    beginConversationFeed(history.repo, { scope: primary.home.sessionId, sourceStream: hubRepo.streamId,
      targetStream: boxRepo.streamId, generation: fixedFeed.generation, head: fixedFeed.head });
    baseInspect = async args => {
      f.argsSent.push(args);
      return inspectLedger(history, artifact, { args, family: args.request.page.family });
    };
  }
  f.ports.inspect = async args => {
    const reply = await baseInspect(args);
    if (args.request.page.family === "status_reports" && reply.status === "observed") {
      if (args.request.page.after === null) pages.clear();
      pages.set(args.request.page.after, reply.proof.items);
    }
    return reply;
  };
  return { ...f, owner, hub, items: () => [...pages.values()].flat() };
}

async function statusPlan(f: ReturnType<typeof statusFixture>, limit = 16) {
  const plan = await f.plan(limit);
  expect(plan).toMatchObject({ status: "planned" });
  if (plan.status !== "planned") throw new Error(`Status planning held: ${plan.code}`);
  const batch = planBackfillStatus(primary.home.sessionId, f.hub, f.items());
  if ("status" in batch) throw new Error(`Status batch held: ${batch.code}`);
  return { plan, batch };
}

const versionedStatus = (first: number, last: number, label = "Hub") => Array.from({ length: last - first + 1 },
  (_, i) => makeStatus(first + i, `${label} ${first + i}`, 9000 - i));

it("keeps exact status versions 7–11 and the owner's version 12 despite clock skew", async () => {
  const hub = versionedStatus(7, 11), expected = [...hub, makeStatus(12, "Owner latest", 1)];
  const f = statusFixture(hub, expected, { format: 1, copied: hub });
  const { plan, batch } = await statusPlan(f, 2);
  expect(batch.frame.rows).toEqual([]);
  expect(batch.pruned).toEqual([]);
  expect(f.items().map(item => [item.ordinal, item.state, item.evidence])).toEqual([
    [7, "present", "undo-1"], [8, "present", "undo-1"], [9, "present", "undo-1"], [10, "present", "undo-1"],
    [11, "present", "undo-1"], [12, "present", "sql"],
  ]);
  expect(JSON.stringify(plan)).not.toMatch(/Owner latest|Hub 7|report_json/);
  expect(statusRows(f.owner)).toEqual(expected);
  expect(await f.plan(2)).toEqual(plan);
});

it("adopts the ledger's exact owner status shift from version 1 to 7 without repeating it", async () => {
  const hub = versionedStatus(2, 6), shifted = makeStatus(7, "Previously shifted owner", 1), expected = [...hub, shifted];
  const f = statusFixture(hub, expected, { format: 2, copied: hub, shift: { row: shifted, from: 1 } });
  const { plan, batch } = await statusPlan(f);
  expect(batch.frame.rows).toEqual([]);
  expect(f.items().at(-1)).toMatchObject({ ordinal: 7, rowFingerprint: statusLedgerRow(shifted)[2], evidence: "undo-2" });
  expect(await f.plan()).toEqual(plan);
  expect(statusRows(f.owner)).toEqual(expected);
});

it.each([9, 15])("proves retention without recreating status versions below the owner at version %i", async newest => {
  const hub = versionedStatus(2, 6), shifted = makeStatus(7, "Previously shifted owner", 1);
  const expected = [...hub, shifted, ...versionedStatus(8, newest, "Owner")].filter(row => row.version > newest - 5);
  const f = statusFixture(hub, expected, { format: 2, copied: hub, shift: { row: shifted, from: 1 } });
  const { batch } = await statusPlan(f, 2);
  const pruned = newest === 9 ? [2, 3, 4] : [2, 3, 4, 5, 6];
  expect(batch.pruned).toEqual(pruned);
  expect(batch.frame.rows).toEqual([]);
  expect(f.items().filter(item => item.state === "deleted").map(item => item.ordinal)).toEqual(newest === 9 ? pruned : [...pruned, 7]);
  expect(statusRows(f.owner)).toEqual(expected);
});

it("proves an unacknowledged shift only when the former ordinal is empty or the batch proves its replacement", () => {
  const f = legacyLedgerFixture(2, ledgerStores);
  const copied = versionedStatus(1, 6), shifted = makeStatus(7, "Shifted live owner", 1), expected = [...copied, shifted];
  f.project.prepare("DELETE FROM status_reports WHERE session_id=?").run(primary.home.sessionId);
  for (const row of expected) putStatus(f.project, row);
  const artifact = f.publish([f.header, { prepare: [statusLedgerRow(shifted, 1), ...copied.map(row => statusLedgerRow(row))] }]);
  const proof = inspectLedger(f, artifact);
  expect(proof).toMatchObject({ status: "observed", proof: { undo: { through: 1, tail: "sql-proved" } } });
  if (proof.status !== "observed") throw new Error("Exact status tail held");
  expect(proof.proof.items.map(item => [item.ordinal, item.rowFingerprint])).toEqual(expected.map(row => [row.version, statusLedgerRow(row)[2]]));
  f.project.prepare("UPDATE status_reports SET report_json=? WHERE session_id=? AND version=1")
    .run(makeStatus(1, "Unproved replacement", 2).report_json, primary.home.sessionId);
  expect(inspectLedger(f, artifact)).toMatchObject(undoHold);
});

it("holds rather than shifting an already proved owner status a second time", async () => {
  const copied = versionedStatus(2, 6), shifted = makeStatus(7, "Previously shifted owner", 1), expected = [...copied, shifted];
  const f = statusFixture([...copied, makeStatus(7, "Different hub report", 90)], expected,
    { format: 2, copied, shift: { row: shifted, from: 1 } });
  expect(await f.plan()).toEqual({ status: "held", code: "coverage-unproved" });
  expect(statusRows(f.owner)).toEqual(expected);
});

it("holds a missing acknowledged status row that the retention rule cannot explain", async () => {
  const hub = versionedStatus(2, 6), owner = makeStatus(7, "Owner", 1), expected = [...hub.filter(row => row.version !== 5), owner];
  const f = statusFixture(hub, expected, { format: 2, copied: hub, shift: { row: owner, from: 1 } });
  expect(await f.plan()).toEqual({ status: "held", code: "undo-unverified" });
  expect(statusRows(f.owner)).toEqual(expected);
});

it("does not guess status retention from an unrelated higher owner ordinal", async () => {
  const expected = versionedStatus(8, 12, "Independent owner");
  const f = statusFixture([makeStatus(2, "Unknown lineage", 100)], expected);
  expect(await f.plan()).toEqual({ status: "held", code: "coverage-unproved" });
  expect(statusRows(f.owner)).toEqual(expected);
});

it("keeps the pruned status prefix absent when an exact shared suffix proves the lineage", async () => {
  const hub = versionedStatus(7, 11), expected = [...hub.slice(2), ...versionedStatus(12, 13, "Owner")];
  const f = statusFixture(hub, expected);
  const { batch } = await statusPlan(f);
  expect(batch.pruned).toEqual([7, 8]);
  expect(batch.frame.rows).toEqual([]);
  expect(statusRows(f.owner)).toEqual(expected);
});

function deleteProof(db: Db, version: number): void {
  db.prepare(`INSERT INTO roam_versions (entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    VALUES ('status_reports',?,'00000000000000000000000000000001',1,0,?,?,1)`)
    .run(`${primary.home.sessionId}/${version}`, boxWorktree.machineId, boxWorktree.streamId);
}

it("does not recreate a status version with a recorded delete", async () => {
  const f = statusFixture([makeStatus(2, "Deleted report", 9)], [makeStatus(3, "Owner latest", 1)]);
  deleteProof(f.owner, 2);
  const { batch } = await statusPlan(f);
  expect(batch.pruned).toEqual([2]);
  expect(batch.frame.rows).toEqual([]);
  expect(f.items()).toMatchObject([{ ordinal: 2, state: "deleted" }, { ordinal: 3, state: "present" }]);
  expect(statusRows(f.owner)).toEqual([makeStatus(3, "Owner latest", 1)]);
});

it("holds if the full status projection changes during a paged read", async () => {
  const f = statusFixture([], versionedStatus(1, 3, "Owner")), inspect = f.ports.inspect;
  f.ports.inspect = async args => {
    if (args.request.page.family === "status_reports" && args.request.page.after === 1)
      f.owner.prepare("UPDATE status_reports SET report_json=? WHERE session_id=? AND version=3")
        .run(makeStatus(3, "Owner changed", 10).report_json, primary.home.sessionId);
    return inspect(args);
  };
  expect(await f.plan(1)).toEqual({ status: "held", code: "cut-changed" });
});

async function statusBatch(f: ReturnType<typeof statusFixture>) {
  const { plan, batch } = await statusPlan(f);
  const planned = plan.scopes.find(scope => scope.target.storeKey === boxWorktree.storeKey)!;
  if (planned.basis.scope.kind !== "session") throw new Error("No session status scope");
  const basis = { ...planned.basis, scope: planned.basis.scope };
  const catalog = createReplica("global", boxWorktree.machineId);
  onTestFinished(() => catalog.close());
  const store = {
    catalog: catalog.db,
    backup: { directory: realpathSync(mkdtempSync(join(catalog.root, "backups-"))), maxBytes: 4 * 1024 * 1024, minFreeBytes: 0 },
    checkCurrent: () => null,
    openReadOnly: () => ({ pin: boxWorktree, db: openDbReadOnly(f.owner.raw.name, { busyTimeoutMs: 0 })! }),
    withVerifiedWrite<T>(_work: unknown, run: (db: Db) => T): T { return run(f.owner); },
  };
  const binding = { releaseId, manifestDigest, planDigest: plan.planDigest, target: boxWorktree, basis };
  const args = { version: 1 as const, hubMachineId, manifestDigest, releaseId, target: boxWorktree,
    request: { action: "backup-backfill" as const, basis, planDigest: plan.planDigest, step: { workId: uuid(171), index: 0, previousReceiptDigest: null } } };
  const wire = JSON.stringify(args, (_key, value) => value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const saved = await backupBackfill({ ...args, requestDigest: createHash("sha256")
    .update("spider/roam/release-p/v1/request\n").update(wire).digest("hex") as BackfillDigest }, store);
  expect(saved).toMatchObject({ status: "complete", target: boxWorktree });
  if (saved.status !== "complete") throw new Error(`Status backup held: ${saved.code}`);
  return { batch, apply: () => applyBackfillStatusBatch({ ...binding, batch, backupReceiptDigest: saved.receiptDigest }, store) };
}

it("shifts divergent status rows in owner order and saves each mapping once with the exact SQL result", async () => {
  const hub = versionedStatus(4, 6), local = [makeStatus(1, "Owner first", 90), makeStatus(4, "Owner second", 20), makeStatus(8, "Owner latest", 2)];
  const f = statusFixture(hub, local), sibling = makeStatus(4, "Other session", 1, siblingSession as SessionId);
  putStatus(f.owner, sibling);
  const source = openDbReadOnly(f.db(hubWorktree).raw.name, { busyTimeoutMs: 0 })!;
  try { expect(readBackfillStatusSource(source, hubWorktree, primary.home.sessionId)).toEqual(hub); }
  finally { source.close(); }
  const { batch, apply } = await statusBatch(f);
  expect(statusRows(f.owner)).toEqual(local);
  expect(batch.frame.rows.filter(row => row.kind === "shift-owner")).toEqual([
    { kind: "shift-owner", fromVersion: 1, toVersion: 9, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
    { kind: "shift-owner", fromVersion: 4, toVersion: 10, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
    { kind: "shift-owner", fromVersion: 8, toVersion: 11, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);
  const journal = f.owner.prepare("SELECT entity,row_key,op FROM roam_changes ORDER BY seq");
  const before = journal.all();
  const expected = [...hub, ...local.map((row, i) => ({ ...row, version: i + 9 }))];
  expect(apply()).toMatchObject({ status: "checked", statusOrderDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(statusRows(f.owner)).toEqual(expected);
  expect(statusRows(f.owner, sibling.session_id)).toEqual([sibling]);
  expect(journal.all()).toEqual(before);
  const readMapping = () => f.owner.prepare(`SELECT from_version,to_version,row_fingerprint
    FROM roam_history_status_shifts_v1 ORDER BY from_version`).all();
  expect(readMapping()).toEqual(expected.slice(hub.length).map((row, i) => ({
    from_version: local[i].version, to_version: row.version, row_fingerprint: statusLedgerRow(row)[2],
  })));
  const mapped = readMapping();
  expect(apply()).toEqual({ status: "held", code: "cut-changed" });
  expect((await statusPlan(f)).batch.frame.rows).toEqual([]);
  expect(readMapping()).toEqual(mapped);
  expect(statusRows(f.owner)).toEqual(expected);
});

it("does not shift or fill status after a same-count owner edit changes the admitted rows", async () => {
  const local = makeStatus(2, "Original owner", 3), f = statusFixture(versionedStatus(2, 3), [local]);
  const { apply } = await statusBatch(f);
  const changed = { ...local, report_json: makeStatus(2, "Changed owner", 3).report_json };
  f.owner.prepare("UPDATE status_reports SET report_json=? WHERE session_id=? AND version=?")
    .run(changed.report_json, changed.session_id, changed.version);
  expect(apply()).toEqual({ status: "held", code: "cut-changed" });
  expect(statusRows(f.owner)).toEqual([changed]);
  expect(f.owner.prepare("SELECT 1 FROM sqlite_schema WHERE name='roam_history_status_shifts_v1'").get()).toBeUndefined();
});

it("does not fill a status ordinal deleted after the dry run", async () => {
  const local = makeStatus(3, "Original owner", 3), f = statusFixture([makeStatus(2, "Missing report", 9)], [local]);
  const { apply } = await statusBatch(f);
  deleteProof(f.owner, 2);
  expect(apply()).toEqual({ status: "held", code: "cut-changed" });
  expect(statusRows(f.owner)).toEqual([local]);
});

function membershipFixture({ local = [decisionRow(1, "B", 7)], extra = [], hubPrs = [], ownerPrs = [], ledger = [],
  absent = [], removed = [], deliveries = [] }: {
  local?: ReturnType<typeof decisionRow>[]; extra?: ReturnType<typeof decisionRow>[];
  hubPrs?: ReturnType<typeof prRow>[]; ownerPrs?: ReturnType<typeof prRow>[]; ledger?: readonly unknown[];
  absent?: ReturnType<typeof prRow>[]; removed?: ReturnType<typeof prRow>[];
  deliveries?: ReturnType<typeof decisionRow>[];
} = {}) {
  const f = fixture(), history = legacyLedgerFixture(2, ledgerStores), id = primary.home.moveId!;
  const hub = f.db(hubWorktree), owner = history.project;
  for (const row of extra) putDecision(hub, row);
  for (const row of local) putDecision(owner, row);
  for (const row of hubPrs) putPr(hub, row, "Private hub cache");
  for (const row of ownerPrs) putPr(owner, row, "Owner cache");
  for (const row of removed) recordPrRemoval(owner, row);
  // These cases reopen the durable archive and conflict rows after commit.
  hub.pragma("synchronous=FULL");
  owner.pragma("synchronous=FULL");
  f.pinWorktreeCut();
  const artifact = history.publish([history.header, ...ledger.map(record => [{ prepare: [record] }, { commit: true }]).flat(), { done: true }]);
  const prior = f.departures.get(id)!, undos = [artifact.undo];
  f.departures.set(id, { ...prior, worktree: { ...prior.worktree, undos }, repo: { ...prior.repo, undos } });
  f.approval.undoEvidence = { manifestDigest, entries: [{ ...manifestUndo, ...artifact.undo }] };
  beginConversationFeed(history.repo, { scope: primary.home.sessionId, sourceStream: hubRepo.streamId,
    targetStream: boxRepo.streamId, generation: fixedFeed.generation, head: fixedFeed.head });
  const basis = { scope: primary, sourceCut: prior.worktree.sourceCut };
  const prAbsence = absent.length ? { basis, target: boxWorktree, rows: absent,
    coverageDigest: digest("fixture complete history before any copy or removal") } : undefined;
  const readSourceCut = f.ports.readSourceCut;
  const deliveryProof = deliveries.map(row => ({ number: row.number, rowFingerprint: legacyDecision(row)[2] as BackfillDigest,
    transcriptProofDigest: digest(["fixture exact transcript receipt", row.number, row.answer_json]) }));
  f.ports.readSourceCut = async candidate => {
    const read = await readSourceCut(candidate);
    return read.status === "observed" && candidate.sourceCut.source.storeKey === hubWorktree.storeKey
      ? { ...read, decisionDeliveries: deliveryProof } : read;
  };
  function inspect(family: BackfillInspectionArgs["request"]["page"]["family"], args?: BackfillInspectionArgs, proof = prAbsence) {
    return inspectLedger(history, artifact, { family, prAbsence: proof, args: args ?? {
      ...approvedInspect, target: boxWorktree, request: { action: "inspect-backfill", basis,
        page: { family, after: null, limit: 16 }, undo: artifact.undo },
    } });
  }
  f.ports.inspect = async args => {
    f.argsSent.push(args);
    return inspect(args.request.page.family, args);
  };
  function items(family: "decisions" | "status_pull_requests") {
    const reply = inspect(family);
    if (reply.status !== "observed") throw new Error(`Fixture inspection held: ${reply.code}`);
    return reply.proof.items;
  }
  return { ...f, hub, owner, basis, items, inspect, prAbsence, deliveryProof };
}

function membershipStore(db: Db, pin: BackfillPin) {
  const catalog = createReplica("global", pin.machineId);
  onTestFinished(() => catalog.close());
  return { catalog: catalog.db,
    backup: { directory: realpathSync(mkdtempSync(join(catalog.root, "backups-"))), maxBytes: 4 * 1024 * 1024, minFreeBytes: 0 },
    checkCurrent: () => null,
    openReadOnly: () => ({ pin, db: openDbReadOnly(db.raw.name, { busyTimeoutMs: 0 })! }),
    withVerifiedWrite<T>(_work: unknown, run: (handle: Db) => T): T { return run(db); },
  };
}

async function membershipBinding(f: ReturnType<typeof membershipFixture>, onHub = false) {
  const plan = await f.plan();
  if (plan.status !== "planned") throw new Error(`Fixture membership plan held: ${plan.code}`);
  const target = onHub ? hubWorktree : boxWorktree, { basis } = f;
  const store = membershipStore(onHub ? f.hub : f.owner, target);
  const binding = { target, basis, manifestDigest, releaseId, planDigest: plan.planDigest };
  const body = { version: 1 as const, hubMachineId, manifestDigest, releaseId, target,
    request: { action: "backup-backfill" as const, basis, planDigest: plan.planDigest,
      step: { workId: uuid(onHub ? 184 : 185), index: 0, previousReceiptDigest: null } } };
  const encoded = JSON.stringify(body, (_key, value) => value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const args = { ...body, requestDigest: createHash("sha256").update("spider/roam/release-p/v1/request\n").update(encoded).digest("hex") as BackfillDigest };
  if (onHub) expect(await backupBackfill(args, store)).toMatchObject({ status: "held", code: "store-changed" });
  const saved = await (onHub ? backupBackfillDecisionArchive(args, store) : backupBackfill(args, store));
  if (saved.status !== "complete") throw new Error(`Fixture membership backup held: ${saved.code}`);
  return { binding: { ...binding, backupReceiptDigest: saved.receiptDigest }, plan, store };
}

function decisionBatches(f: ReturnType<typeof membershipFixture>) {
  const before = f.items("decisions"), batch = planBackfillDecisions(primary.home.sessionId, decisions(f.hub), before, f.deliveryProof);
  if ("status" in batch) throw new Error(`Fixture decisions held: ${batch.code}`);
  return { before, batch };
}

it("adopts the ledger's delivered decision and archives the full displaced D1 before the owner can seed", async () => {
  const delivered = decisionRow(2, "A", 2, 21), live = decisionRow(1, "B", 7);
  const f = membershipFixture({ local: [live, delivered], extra: [delivered], ledger: [legacyDecision(delivered)] });
  const { before, batch } = decisionBatches(f);
  expect(before).toMatchObject([{ ordinal: 1, evidence: "sql" }, { ordinal: 2, evidence: "undo-2" }]);
  const hub = await membershipBinding(f, true), box = await membershipBinding(f);
  const work = { ...hub.binding, owner: boxWorktree, batch };
  expect(batch.frame.rows).toEqual([]);
  expect(await f.plan()).toEqual(hub.plan);
  expect(JSON.stringify(hub.plan)).not.toMatch(/answer_json|Fixture decision|seen_revision/);
  const source = hub.store.openReadOnly().db;
  try { expect(readBackfillMembershipSource(source, hubWorktree, primary.home.sessionId)).toEqual({ decisions: [decisionRow(1, "A"), delivered], pullRequests: [] }); }
  finally { source.close(); }
  const journal = f.owner.prepare("SELECT entity,row_key,op FROM roam_changes ORDER BY seq").all();
  expect(applyBackfillDecisionBatch({ ...box.binding, batch }, box.store)).toMatchObject({ status: "checked" });
  expect(verifyBackfillDecisionArchives(work, hub.store, f.items("decisions"))).toEqual({ status: "held", code: "archive-mismatch" });
  expect(archiveBackfillDecisions({ ...work, backupReceiptDigest: digest("unverified hub backup") }, hub.store, before))
    .toEqual({ status: "held", code: "backup-unverified" });
  const saved = archiveBackfillDecisions(work, hub.store, before);
  expect(saved).toEqual({ status: "checked", archiveReceiptDigests: [expect.stringMatching(/^[0-9a-f]{64}$/)] });
  expect(archiveBackfillDecisions({ ...work, releaseId }, hub.store, before)).toEqual(saved);
  expect(verifyBackfillDecisionArchives(work, hub.store, f.items("decisions"))).toEqual(saved);
  const read = hub.store.openReadOnly().db;
  try {
    const rows = read.prepare("SELECT archive_key,row_json,delivery_json,receipt_digest FROM roam_history_decision_archive_v1").all() as
      { archive_key: string; row_json: string; delivery_json: string; receipt_digest: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].row_json)).toEqual({ ...decisionRow(1, "A"), roam_key: `${primary.home.sessionId}/1` });
    expect(JSON.parse(rows[0].delivery_json)).toEqual({ id: "D1", answerSeq: 1, deliveredAt: 9 });
    expect(saved).toMatchObject({ archiveReceiptDigests: [rows[0].receipt_digest] });
    expect(f.owner.prepare("SELECT archive_key,receipt_digest FROM roam_history_decision_conflicts_v1").all()).toEqual([
      { archive_key: rows[0].archive_key, receipt_digest: rows[0].receipt_digest },
    ]);
  } finally { read.close(); }
  expect(decisions(f.hub)).toEqual([decisionRow(1, "A"), delivered]);
  // Model the later seed's result without running activation in this test.
  f.hub.prepare("UPDATE decisions SET answer_json=? WHERE session_id=? AND number=1").run(live.answer_json, live.session_id);
  expect(verifyBackfillDecisionArchives(work, hub.store, f.items("decisions"))).toEqual(saved);
  expect(decisions(f.owner)).toEqual([live, delivered]);
  expect(f.owner.prepare("SELECT entity,row_key,op FROM roam_changes ORDER BY seq").all()).toEqual(journal);
});

it.each(["changed hub value", "changed winner", "changed archive body", "wrong epoch"])(
  "cannot prove the original decision archive with a %s", async mutation => {
    const f = membershipFixture(), { before, batch } = decisionBatches(f), hub = await membershipBinding(f, true);
    const work = { ...hub.binding, owner: boxWorktree, batch };
    if (mutation === "changed hub value") {
      f.hub.prepare("UPDATE decisions SET note='New source note' WHERE number=1").run();
      expect(archiveBackfillDecisions(work, hub.store, before)).toEqual({ status: "held", code: "cut-changed" });
      expect(f.hub.prepare("SELECT 1 FROM sqlite_schema WHERE name='roam_history_decision_archive_v1'").get()).toBeUndefined();
      f.hub.prepare("UPDATE decisions SET note=NULL WHERE number=1").run();
      expect(archiveBackfillDecisions(work, hub.store, before)).toMatchObject({ status: "checked" });
      f.hub.prepare("UPDATE decisions SET note='New source note' WHERE number=1").run();
      expect(verifyBackfillDecisionArchives(work, hub.store, f.items("decisions"))).toEqual({ status: "held", code: "cut-changed" });
      return;
    }
    expect(archiveBackfillDecisions(work, hub.store, before)).toMatchObject({ status: "checked" });
    if (mutation === "changed winner") f.owner.prepare("UPDATE decisions SET note='New owner note' WHERE number=1").run();
    if (mutation === "changed archive body") f.hub.prepare(`UPDATE roam_history_decision_archive_v1
      SET row_json=json_set(row_json,'$.answer_json',?)`).run(winner.answer_json);
    const basis = mutation === "wrong epoch" ? { ...work.basis, scope: { ...primary, home: { ...primary.home, homeEpoch: primary.home.homeEpoch + 1 } } } : work.basis;
    expect(verifyBackfillDecisionArchives({ ...work, basis }, hub.store, f.items("decisions"))).toEqual({ status: "held",
      code: mutation === "changed winner" ? "cut-changed" : "archive-mismatch" });
  });

it("binds the full decision projection across inspection pages rather than adopting a changed owner row", async () => {
  const f = membershipFixture({ local: [decisionRow(1, "B"), decisionRow(2, "B")] }), read = f.ports.inspect;
  f.ports.inspect = async args => {
    if (args.request.page.family === "decisions" && args.request.page.after === 1)
      f.owner.prepare("UPDATE decisions SET note='A different fact' WHERE number=2").run();
    return read(args);
  };
  expect(await f.plan(1)).toEqual({ status: "held", code: "cut-changed" });
});

it("does not copy an unproved historical answer or a reused delivery slot, but keeps the conflicts privately", async () => {
  const collision = decisionRow(3, "A", 1, 8, 2), pending = decisionRow(4, "A", 1, null),
    unproved = decisionRow(5, "A", 1, 9), local = [decisionRow(1, "B"), decisionRow(2, "B")];
  const f = membershipFixture({ local, extra: [collision, pending, unproved], deliveries: [collision] });
  const { before, batch } = decisionBatches(f), hub = await membershipBinding(f, true), box = await membershipBinding(f);
  const work = { ...hub.binding, owner: boxWorktree, batch };
  expect(batch.frame.rows).toEqual([]);
  expect(hub.plan).toMatchObject({ unresolvedDecisions: 2 });
  expect(await applyContextBackfill(f.approval, f.ports, hub.plan.planDigest, 16)).toEqual({ status: "held", code: "coverage-unproved" });
  expect(archiveBackfillDecisions(work, hub.store, before)).toMatchObject({ status: "checked" });
  expect(applyBackfillDecisionBatch({ ...box.binding, batch }, box.store)).toMatchObject({ status: "checked" });
  expect(decisions(f.owner)).toEqual(local);
  expect(f.hub.prepare(`SELECT json_extract(row_json,'$.number') AS number FROM roam_history_decision_archive_v1 ORDER BY number`).pluck().all())
    .toEqual([1, 3, 4, 5]);
  expect(verifyBackfillDecisionArchives(work, hub.store, f.items("decisions"))).toEqual({ status: "held", code: "coverage-unproved" });
});

it("fills only an exactly proved delivered decision without copying seen_revision or queuing delivery", async () => {
  const historical = decisionRow(2, "A", 3, 23), local = decisionRow(1, "B", 7);
  const f = membershipFixture({ local: [local], extra: [historical], deliveries: [historical] });
  const { batch } = decisionBatches(f), box = await membershipBinding(f);
  expect(batch.frame.rows).toHaveLength(1);
  expect(batch.frame.rows[0]).not.toHaveProperty("seen_revision");
  expect(applyBackfillDecisionBatch({ ...box.binding, batch }, box.store)).toMatchObject({ status: "checked" });
  expect(decisions(f.owner)).toEqual([local, { ...historical, seen_revision: 0 }]);
  expect(f.owner.prepare("SELECT number FROM decisions WHERE state='answered' AND delivered_at IS NULL").all()).toEqual([]);
});

it("fills only the proved untouched PR and keeps both kinds of removal and the owner's re-add", async () => {
  const historical = [11, 12, 13, 14].map(n => prRow(n)), [old, copied, fresh, removed] = historical;
  const readded = { ...old, generation: "owner-readded-generation" };
  const f = membershipFixture({ hubPrs: historical, ownerPrs: [readded], ledger: [legacyPr(copied)], absent: [copied, fresh, removed], removed: [removed] });
  const sibling = prRow(12, "unrelated-generation", siblingSession as SessionId);
  putPr(f.owner, sibling, "Unrelated cache");
  const inventory = f.items("status_pull_requests");
  expect(inventory.map(item => [item.state, item.evidence])).toEqual([
    ["present", "sql"], ["deleted", "undo-2"], ["absent", "sql"], ["deleted", "sql"],
  ]);
  const batch = planBackfillPullRequests(primary.home.sessionId, prs(f.hub), inventory);
  if ("status" in batch) throw new Error(`Fixture PRs held: ${batch.code}`);
  expect(batch.frame.rows).toEqual([fresh]);
  const box = await membershipBinding(f), work = { ...box.binding, batch };
  expect(await f.plan(1)).toMatchObject({ status: "planned" });
  const journal = f.owner.prepare("SELECT entity,row_key,op FROM roam_changes ORDER BY seq").all();
  expect(applyBackfillPullRequestBatch(work, box.store)).toMatchObject({ status: "checked" });
  expect(f.owner.prepare(selectPrCaches).all(primary.home.sessionId)).toEqual([
    { ...readded, title: "Owner cache", state: "open", last_attempt: 45, rate_limited: 1 },
    { ...fresh, title: null, state: null, last_attempt: null, rate_limited: 0 },
  ]);
  expect(f.owner.prepare(selectPrs).all(sibling.session_id)).toEqual([sibling]);
  expect(f.owner.prepare("SELECT entity,row_key,op FROM roam_changes ORDER BY seq").all()).toEqual(journal);
  expect(applyBackfillPullRequestBatch(work, box.store)).toEqual({ status: "held", code: "cut-changed" });
  expect(await f.plan()).toMatchObject({ status: "planned" });
});

it.each(["no proof", "wrong generation", "wrong cut", "tracked before"])("holds historic PR absence with %s", async mutation => {
  const pr = prRow(15), f = membershipFixture({ hubPrs: [pr], absent: mutation === "no proof" ? [] :
    [mutation === "wrong generation" ? { ...pr, generation: "old-generation" } : pr] });
  if (mutation === "wrong cut") {
    const proof = f.prAbsence!;
    f.ports.inspect = async args => f.inspect(args.request.page.family, args, { ...proof, basis: { ...proof.basis,
      sourceCut: { ...proof.basis.sourceCut, through: proof.basis.sourceCut.through + 1 } } });
  }
  if (mutation === "tracked before") {
    f.owner.prepare(`INSERT INTO roam_changes (change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,writer_session,
      writer_epoch,schema_version,body_json) VALUES ('fixture-copy','status_pull_requests',?,'put',1,0,?,?,?,?,14,?)`)
      .run(`${pr.session_id}/${pr.key}`, boxWorktree.machineId, boxWorktree.streamId, pr.session_id, primary.home.homeEpoch, JSON.stringify(pr));
  }
  expect(await f.plan()).toEqual({ status: "held", code: "coverage-unproved" });
  expect(prs(f.owner)).toEqual([]);
});

it("does not recreate a PR that was removed after the approved plan", async () => {
  const pr = prRow(17), f = membershipFixture({ hubPrs: [pr], absent: [pr] });
  const batch = planBackfillPullRequests(primary.home.sessionId, prs(f.hub), f.items("status_pull_requests"));
  if ("status" in batch) throw new Error(`Fixture PRs held: ${batch.code}`);
  const box = await membershipBinding(f);
  recordPrRemoval(f.owner, pr);
  expect(applyBackfillPullRequestBatch({ ...box.binding, batch }, box.store)).toEqual({ status: "held", code: "cut-changed" });
  expect(prs(f.owner)).toEqual([]);
});

it("does not publish a backup if the approved size limit cannot fit the SQLite snapshot", async () => {
  const f = conversationBatch();
  f.store.backup.maxBytes = 1;
  expect(await f.prepare()).toMatchObject({ status: "held", code: "limit-exceeded" });
  expect(readdirSync(f.directory)).toEqual([]);
  expect(f.writes).toEqual([]);
});
