import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
import { applyBackfillConversationPage, applyContextBackfill, backfillLayoutInactive, backupBackfill, inspectBackfill, planContextBackfill,
  type BackfillApproval, type BackfillBackupArgs, type BackfillBasis,
  type BackfillDeparture, type BackfillDigest, type BackfillInspection, type BackfillInspectionArgs,
  type BackfillInspectionResult, type BackfillPorts, type BackfillPin, type BackfillSessionScope } from "../context-backfill";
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

function fixture(fixedVector = false) {
  const dir = mkdtempSync(join(tmpdir(), "context-backfill-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const files = new Map<string, string>();
  const pins = new Map<string, BackfillPin>();
  const store = (pin: BackfillPin) => `${pin.machineId}/${pin.storeKey}`;
  function addStore(pin: BackfillPin) {
    const file = join(dir, `store-${files.size}.db`);
    files.set(store(pin), file);
    pins.set(store(pin), pin);
    const db = new DatabaseSync(file);
    try {
      // These private fixtures test read-only planning, not power-loss durability.
      db.exec("PRAGMA synchronous=OFF; BEGIN; CREATE TABLE conversation_messages (session_id TEXT, seq INTEGER, text TEXT); " +
        "CREATE TABLE decisions (session_id TEXT, number INTEGER, answer_json TEXT); " +
        "CREATE TABLE status_reports (session_id TEXT, version INTEGER); " +
        "CREATE TABLE status_pull_requests (session_id TEXT, key TEXT); " +
        "CREATE TABLE content (id INTEGER, chunk TEXT)");
      if (pin.storeKey.startsWith("repo:")) {
        db.prepare("INSERT INTO conversation_messages VALUES (?, 4, ?)").run(primary.home.sessionId, "Synthetic source conversation");
        db.prepare("INSERT INTO content VALUES (1, ?)").run("Synthetic chunk");
        // Keep the E-1 wire vector exact. The E-2 cases get receipts from the real receiver.
        if (pin === boxRepo) {
          db.exec(`CREATE TABLE conversation_feed(scope TEXT PRIMARY KEY, source_stream TEXT, target_stream TEXT,
            generation TEXT, cursor INTEGER, head INTEGER, collision INTEGER, blocked_through INTEGER, active INTEGER)`);
          db.prepare("INSERT INTO conversation_feed VALUES (?,?,?,?,?,?,NULL,NULL,1)")
            .run(primary.home.sessionId, fixedFeed.sourceStream, pin.streamId, fixedFeed.generation, fixedFeed.cursor, fixedFeed.head);
        }
      } else {
        db.prepare("INSERT INTO decisions VALUES (?, ?, ?)").run(winner.session_id, winner.number,
          pin.machineId === hubMachineId ? displaced.answer_json : winner.answer_json);
      }
      db.exec("COMMIT");
    } finally { db.close(); }
  }
  [hubRepo, boxRepo, hubWorktree, boxWorktree].forEach(addStore);

  function withStore<T>(pin: BackfillPin, readOnly: boolean, fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(files.get(store(pin))!, { readOnly });
    try { return fn(db); } finally { db.close(); }
  }
  function rows(db: DatabaseSync, family: BackfillInspectionArgs["request"]["page"]["family"], scope: BackfillBasis["scope"]) {
    if (family === "content") return db.prepare("SELECT id AS ordinal, chunk FROM content ORDER BY id").all();
    if (scope.kind !== "session") throw new Error("Fixture expects a session scope");
    if (family === "conversation") return db.prepare("SELECT seq AS ordinal, text FROM conversation_messages WHERE session_id=? ORDER BY seq").all(scope.home.sessionId);
    if (family === "decisions") return db.prepare("SELECT number AS ordinal, answer_json FROM decisions WHERE session_id=? ORDER BY number").all(scope.home.sessionId);
    return [];
  }
  function sourceProjection(db: DatabaseSync, scope: BackfillBasis["scope"], repo: boolean) {
    if (scope.kind === "repo-content") return digest(rows(db, "content", scope));
    return digest([scope, rows(db, repo ? "conversation" : "decisions", scope)]);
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
    const contentCut = { source: repo.source, through, projectionDigest: withStore(repo.source, true, db => digest(db.prepare("SELECT id AS ordinal, chunk FROM content ORDER BY id").all())) };
    departures.set(scope.home.moveId!, { scope, repo: pair(repo, true), worktree: pair(worktree, false),
      content: content ? { sourceCut: contentCut, recipientsDigest: digest("approved recipient set") } : null });
  }
  addHome(primary);
  const approval: BackfillApproval = { hubMachineId, manifestDigest, releaseId,
    undoEvidence: { manifestDigest, entries: fixedVector ? [manifestUndo] : [] } };
  const ports: BackfillPorts = {
    homes: { async list() { return [...homes]; } },
    async readDeparture(moveId) { return departures.get(moveId) ?? null; },
    async readSourceCut(basis) {
      const { source, through } = basis.sourceCut;
      return withStore(source, true, db => {
        if (!backfillLayoutInactive(db)) return { status: "held", code: "layout-drift" };
        const repo = source.storeKey.startsWith("repo:");
        const conversation = repo && basis.scope.kind === "session"
          ? { generation: fixedFeed.generation, head: basis.scope.home.sessionId === primary.home.sessionId ? fixedFeed.head : 0 }
          : null;
        return { status: "observed", conversation, cut: { source, through,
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
          const observed = inspectBackfill(fixedVector ? { ...args, request: { ...args.request, undo: null } } : args, { pin, db, readProof(request) {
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
  return { approval, ports, homes, departures, argsSent, pins, store, addHome,
    plan: () => planContextBackfill(approval, ports, 16),
    write(pin: BackfillPin, sql: string, value: string) { return withStore(pin, false, db => db.prepare(sql).run(value)); },
    exec(pin: BackfillPin, sql: string) { withStore(pin, false, db => db.exec(sql)); },
    count(pin: BackfillPin, table: "decisions" | "conversation_messages") {
      return withStore(pin, true, db => db.prepare(`SELECT count(*) AS count FROM ${table}`).get()!.count);
    },
    snapshot: () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]),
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

it("holds an installed hub trigger even when the destination is inactive", async () => {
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
    writes: owner.prepare("SELECT total_changes()").pluck().get(),
    feed: owner.prepare("SELECT * FROM conversation_feed ORDER BY scope").all(), content: history.contentHits() });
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
  const directory = realpathSync(mkdtempSync(join(catalog.root, "backups-")));
  let authority: "current" | "stale" = "current";
  let pin = boxRepo;
  const store = {
    catalog: catalog.db, backup: { directory, maxBytes: 4 * 1024 * 1024, minFreeBytes: 0 },
    checkCurrent: () => authority === "current" ? null : { status: "held" as const, code: "authority-stale" as const },
    openReadOnly: () => ({ pin, db: openDbReadOnly(f.owner.raw.name, { busyTimeoutMs: 0 })! }),
    withVerifiedWrite<T>(candidate: { target: BackfillPin }, run: (db: Db) => T): T {
      writes.push(candidate.target);
      expect(candidate.target).toEqual(boxRepo);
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
  f.departures.set(primary.home.moveId!, { ...prior, content: { sourceCut: { ...prior.repo.sourceCut,
    projectionDigest: digest([{ ordinal: 1, chunk: "Synthetic chunk" }]) }, recipientsDigest: digest("approved recipient set") } });
  const another = (n: number): BackfillSessionScope => ({ ...primary,
    home: { ...primary.home, sessionId: `session-other-${n}` as SessionId, moveId: `v0-${uuid(n)}` as RelocateId },
    departureDigest: digest(`departure-${n}`) });
  f.addHome(another(101), { content: true });
  f.addHome(another(102), { content: true, separate: true });
  const result = await f.plan();
  if (result.status !== "planned") throw new Error(`Fixture group did not plan: ${result.code}`);
  const content = f.argsSent.filter(args => args.request.page.family === "content");
  const conversations = f.argsSent.filter(args => args.request.page.family === "conversation");
  expect(content.map(args => args.target.storeKey).sort()).toEqual(["repo:fixture", "repo:other"]);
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
  family?: BackfillInspectionArgs["request"]["page"]["family"]; after?: number | null; limit?: number;
  args?: Partial<BackfillInspectionArgs>; ref?: BackfillInspectionArgs["request"]["undo"];
  entries?: readonly typeof artifact.entry[];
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
    const store = { pin, db, undoEvidence: { manifestDigest, entries: options.entries ?? [artifact.entry] }, readProof() {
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

it("does not publish a backup if the approved size limit cannot fit the SQLite snapshot", async () => {
  const f = conversationBatch();
  f.store.backup.maxBytes = 1;
  expect(await f.prepare()).toMatchObject({ status: "held", code: "limit-exceeded" });
  expect(readdirSync(f.directory)).toEqual([]);
  expect(f.writes).toEqual([]);
});
