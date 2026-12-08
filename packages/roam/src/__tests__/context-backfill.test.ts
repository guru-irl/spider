import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { GENERATED_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated";
import { applyContextBackfill, backfillLayoutInactive, inspectBackfill, planContextBackfill, type BackfillApproval, type BackfillBasis,
  type BackfillDeparture, type BackfillDigest, type BackfillInspection, type BackfillInspectionArgs,
  type BackfillInspectionResult, type BackfillPorts, type BackfillPin, type BackfillSessionScope } from "../context-backfill";
import type { RelocateHome, RelocateId, SessionId } from "../relocate/types";
import vectors from "./fixtures/context-backfill-v1.json";

// The frozen vectors contain synthetic route and evidence values. Except in the wire
// agreement test, the fixture reads real SQLite rows for both source and owner proofs.
const approvedInspect = vectors.inspectArgs as unknown as BackfillInspectionArgs;
const approvedReply = vectors.inspected as unknown as Extract<BackfillInspectionResult, { status: "observed" }>;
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
  const undo1 = new Map<string, { header: { format: 1 }; record: { session_id: string; number: number; answer_json: string } }>();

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
        undo: isRepo && scope === primary ? approvedInspect.request.undo : null };
    }
    const contentCut = { source: repo.source, through, projectionDigest: withStore(repo.source, true, db => digest(db.prepare("SELECT id AS ordinal, chunk FROM content ORDER BY id").all())) };
    departures.set(scope.home.moveId!, { scope, repo: pair(repo, true), worktree: pair(worktree, false),
      content: content ? { sourceCut: contentCut, recipientsDigest: digest("approved recipient set") } : null });
  }
  addHome(primary);
  const approval: BackfillApproval = { hubMachineId, manifestDigest, releaseId };
  const ports: BackfillPorts = {
    homes: { async list() { return [...homes]; } },
    async readDeparture(moveId) { return departures.get(moveId) ?? null; },
    async readSourceCut(basis) {
      const { source, through } = basis.sourceCut;
      return withStore(source, true, db => {
        if (!backfillLayoutInactive(db)) return { status: "held", code: "layout-drift" };
        return { status: "observed", cut: { source, through,
          projectionDigest: fixedVector && basis.scope.kind === "session" && source.storeKey === hubRepo.storeKey
            ? approvedInspect.request.basis.sourceCut.projectionDigest
            : sourceProjection(db, basis.scope, source.storeKey.startsWith("repo:")) } };
      });
    },
    async inspect(args) {
      argsSent.push(args);
      const requested = { ...args.target, instanceDigest: boxRepo.instanceDigest };
      const pin = pins.get(store(requested))!;
      return withStore(requested, true, db => {
        db.exec("BEGIN");
        try {
          return inspectBackfill(args, { pin, db, readProof(request): BackfillInspection {
            const { basis, page, undo } = request;
            if (fixedVector && page.family === "conversation") return approvedReply.proof;
            const items = rows(db, page.family, basis.scope).map(row => ({ keyDigest: digest(row.ordinal),
              ordinal: Number(row.ordinal), rowFingerprint: digest(row), state: "present" as const, evidence: "sql" as const }));
            // This is an injected legacy proof, not the ledger parser. Format 1's
            // header cannot vouch for a session; require the scoped record and SQL row.
            const ledger = undo?.format === 1 ? undo1.get(undo.entryId) : undefined;
            const record = ledger?.record;
            const proved = undo?.format === 2 || (ledger?.header.format === 1 && basis.scope.kind === "session" &&
              record?.session_id === basis.scope.home.sessionId && undo?.sha256 === digest(ledger) &&
              db.prepare("SELECT answer_json FROM decisions WHERE session_id=? AND number=?").get(record.session_id, record.number)?.answer_json === record.answer_json);
            return { departureProofDigest: basis.scope.kind === "session" ? departures.get(basis.scope.home.moveId!)!.scope.departureDigest : basis.scope.homesDigest,
              schemaDigest: digest("inactive fixture schema"), projectionDigest: digest(items),
              nextAfter: null, feed: page.family === "conversation" && basis.scope.kind === "session" && basis.scope.home.sessionId === primary.home.sessionId
                ? approvedReply.proof.feed : null,
              items, undo: undo !== null && proved ? { ...undo, through: 1, tail: "sql-proved" } : null };
          } });
        } finally { db.exec("ROLLBACK"); }
      });
    },
  };
  return { approval, ports, homes, departures, argsSent, pins, store, addHome, undo1,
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

it("accepts format 1 fixture evidence only when its record proves the session and real SQL row", async () => {
  const f = fixture(), id = primary.home.moveId!, before = f.snapshot();
  const entryId = uuid(99);
  const ledger = { header: { format: 1 as const }, record: { session_id: winner.session_id,
    number: winner.number, answer_json: winner.answer_json! } };
  const undo = { entryId, format: 1 as const, sha256: digest(ledger) };
  f.undo1.set(entryId, ledger);
  const departure = f.departures.get(id)!;
  f.departures.set(id, { ...departure, repo: { ...departure.repo, undo: null }, worktree: { ...departure.worktree, undo } });
  expect(await f.plan()).toMatchObject({ status: "planned" });
  expect(f.argsSent.find(args => args.request.page.family === "decisions")?.request.undo).toEqual(undo);
  const misbound = { ...ledger, record: { ...ledger.record, session_id: "other-history" } };
  f.undo1.set(entryId, misbound);
  f.departures.set(id, { ...departure, repo: { ...departure.repo, undo: null }, worktree: { ...departure.worktree, undo: { ...undo, sha256: digest(misbound) } } });
  expect(await f.plan()).toEqual({ status: "held", code: "undo-unverified" });
  expect(f.snapshot()).toEqual(before);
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
