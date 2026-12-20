import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { fenceReplicaForMapping } from "@spider/db-core/roam/apply";
import { ensureStoreLinkSchema } from "@spider/db-core/roam/schema";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { collectOffline, inspectBundleFile } from "../ledger-upgrade-inventory";
import { openFreezeJournal } from "../journal";
import { recordLocation } from "@spider/db-core/roam/catalog";

const MACHINE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SESSION = "local-session";

function localParticipant(origin = MACHINE, standardPath = false) {
  const global = createReplica("global", MACHINE);
  const work = createReplica("worktree", MACHINE);
  const scratch = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "identity-scratch-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, "sessions"), dir = join(root, "project");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: SESSION, cwd: work.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  const originalWorkFile = work.db.raw.name;
  const workFile = standardPath ? join(work.root, ".spider", "project.db") : originalWorkFile;
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(work.root, work.root, workFile, 1, 1);
  work.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(SESSION, origin);
  work.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(SESSION);
  recordLocation(global.db, { sessionId: SESSION, file, cwd: work.root, home: null, stores: [work.storeKey] });
  global.db.close(); work.db.close();
  if (standardPath) { mkdirSync(join(work.root, ".spider")); renameSync(originalWorkFile, workFile); }
  renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const journal = join(global.root, "roam", "journal.db");
  openFreezeJournal(journal);
  const sources = { version: 1 as const, machine: MACHINE, globalRoot: global.root,
    projects: [{ path: workFile, project: work.root }], repos: [], transcriptRoots: [root], additional: [] };
  const collect = (format: 1 | 2 = 1) => collectOffline(sources, { cohort: "identity", scratchRoot: scratch + "-outside", format });
  // Transcript root and scratch must be disjoint for offline evidence.
  mkdirSync(scratch + "-outside");
  onTestFinished(() => rmSync(scratch + "-outside", { recursive: true, force: true }));
  return { global: join(global.root, "spider.db"), work: workFile, workRoot: work.root, file, journal, sources, collect };
}

it("does not hold a locally seeded participant just because it has no managed placement", () => {
  const f = localParticipant();
  expect(f.collect().errors).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "location-origin-unproved", detail: SESSION })]));
});

it("accepts a local participant when the journal has been swept", () => {
  const f = localParticipant();
  const db = openDb(f.journal, { fileMustExist: true });
  try { db.prepare("INSERT INTO roam_journal_sweep(id,completed_at,operation_id) VALUES (1,?,?)").run(Date.parse("2026-02-01T00:00:00Z"), "other"); }
  finally { db.close(); }
  expect(f.collect().errors).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "location-origin-unproved", detail: SESSION })]));
  expect(f.collect(2).errors).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "location-origin-unproved", detail: SESSION })]));
});

it.each(["home", "freeze", "foreign-origin", "intent"] as const)("keeps a swept session held when %s shows a move", kind => {
  const f = localParticipant(kind === "foreign-origin" ? OTHER : MACHINE);
  const journal = openDb(f.journal, { fileMustExist: true });
  try {
    journal.prepare("INSERT INTO roam_journal_sweep(id,completed_at,operation_id) VALUES (1,?,?)")
      .run(Date.parse("2026-02-01T00:00:00Z"), "other");
    if (kind === "freeze") journal.prepare("INSERT INTO freeze_journal(session_id,move_id,epoch,state) VALUES (?,?,1,'complete')").run(SESSION, "move");
  } finally { journal.close(); }
  if (kind === "home" || kind === "intent") {
    const db = openDb(f.global, { fileMustExist: true });
    try {
      if (kind === "home") db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES (?,?,2,1)").run(SESSION, OTHER);
      else writeLocal(db, "participant-intent", SESSION, { sessionId: SESSION, epoch: 2 });
    } finally { db.close(); }
  }
  expect(f.collect().errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "location-origin-unproved", detail: SESSION })]));
  expect(f.collect(2).errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "location-origin-unproved", detail: SESSION })]));
});

it.each([
  ["empty", /empty transcript/i],
  ["non-session header", /invalid transcript header/i],
  ["duplicate header fields", /duplicate transcript header field/i],
  ["truncated final line", /malformed transcript entry/i],
  ["malformed middle line", /malformed transcript entry/i],
  ["invalid UTF-8", /invalid transcript utf-8/i],
  ["missing history", /invalid transcript ancestry/i],
  ["duplicate identity fields", /duplicate.*(?:field|key)/i],
] as const)("isolates a %s defect needed by one session", (kind, reason) => {
  const f = localParticipant(MACHINE, true), time = "2026-01-01T00:00:00.000Z";
  const header = JSON.stringify({ type: "session", version: 3, id: SESSION, cwd: f.workRoot, timestamp: time });
  const entry = JSON.stringify({ type: "message", id: "turn", parentId: null, timestamp: time, message: {} });
  const defective = kind === "empty" ? Buffer.alloc(0) : kind === "non-session header" ? Buffer.from('{"type":"message"}\n') :
    kind === "duplicate header fields" ? Buffer.from(`{"type":"session","version":3,"id":"one","id":"two","cwd":${JSON.stringify(f.workRoot)},"timestamp":"${time}"}\n`) :
    kind === "truncated final line" ? Buffer.from(`${header}\n${entry}\n{"type":"mess`) :
    kind === "malformed middle line" ? Buffer.from(`${header}\nnot json\n${entry}\n`) :
    kind === "invalid UTF-8" ? Buffer.concat([Buffer.from(`${header}\n{"text":"`), Buffer.from([0xc3, 0x28]), Buffer.from('"}\n')]) :
    kind === "missing history" ? Buffer.from(`${header}\n${JSON.stringify({ type: "message", id: "turn", parentId: "missing", timestamp: time })}\n`) :
    Buffer.from(`${header}\n{"type":"message","id":"one","id":"two","parentId":null,"timestamp":"${time}"}\n`);
  writeFileSync(f.file, defective);
  const healthy = "healthy", other = f.file.replace(`_${SESSION}.jsonl`, `_${healthy}.jsonl`);
  writeFileSync(other, `${JSON.stringify({ type: "session", version: 3, id: healthy, cwd: f.workRoot, timestamp: time })}\n`);
  const db = openDb(f.work, { fileMustExist: true });
  try {
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(healthy, MACHINE);
    db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(healthy);
  } finally { db.close(); }
  const part = f.collect();
  expect(part.errors).toEqual([]);
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(file => ({ part: sha256, file: file.path }));
  const manifest = `${f.file}.bundle.json`;
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "identity", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  const impact = inspectBundleFile(manifest).impacts.find(item => item.file === f.work)!;
  expect(impact.status).toBe("hold");
  expect(impact.unresolvedSessions).toContain(SESSION);
  expect(impact.unresolvedSessions).not.toContain(healthy);
  expect(impact.delayedRoots).toContain(healthy);
  expect(impact.reasons.join(" ")).toMatch(reason);
});

it("retains defective native evidence when a nested root was listed first", () => {
  const f = localParticipant();
  f.sources.transcriptRoots.unshift(join(f.sources.transcriptRoots[0], "project"));
  writeFileSync(f.file, "");
  const part = f.collect();
  expect(part.errors).toEqual([]);
  expect(part.transcriptDefects).toEqual([expect.objectContaining({ path: f.file, detail: "Empty transcript" })]);
});

it("ignores a defective scratch copy of a real local session", () => {
  const f = localParticipant(), scratch = join(f.workRoot, ".spider", "scratch");
  mkdirSync(scratch, { recursive: true }); f.sources.transcriptRoots.push(scratch);
  writeFileSync(join(scratch, "export.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: SESSION,
    cwd: f.workRoot, timestamp: "2026-01-01T00:00:00.000Z" })}\n{"type":"mess`);
  const part = f.collect();
  expect(part.errors).toEqual([]);
});

it("reports a defective child transcript only for the bound child", () => {
  const f = localParticipant(MACHINE, true), run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", child = "child-session";
  const root = f.sources.transcriptRoots[0], directory = join(root, "subagent-sessions", run);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${run}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: child,
    cwd: f.workRoot, timestamp: "2026-01-01T00:00:00.000Z" })}\n{"type":"mess`);
  const db = openDb(f.work, { fileMustExist: true });
  try {
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(child, MACHINE);
    db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,?, 'worker','done',?)").run(run, SESSION, MACHINE);
    db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,?,1,'child_transcript',?)")
      .run("a".repeat(32), run, SESSION, JSON.stringify({ version: 1, directory }));
  } finally { db.close(); }
  const part = f.collect();
  expect(part.errors).toEqual([]);
  expect(part.childBindings).toEqual([expect.objectContaining({ child, parent: SESSION, run })]);
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(file => ({ part: sha256, file: file.path }));
  const manifest = `${f.file}.bundle.json`;
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "identity", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  const impact = inspectBundleFile(manifest).impacts.find(item => item.file === f.work)!;
  expect(impact.status).toBe("hold");
  expect(impact.unresolvedSessions).toContain(child);
  expect(impact.unresolvedSessions).not.toContain(SESSION);
  expect(impact.reasons.join(" ")).toMatch(/malformed transcript entry.*child-session/i);
});

it.each(["home", "foreign-origin", "foreign-global", "advanced-epoch", "missing-header", "journal-history", "swept-journal", "missing-journal", "intent", "invalid-roster"] as const)(
  "keeps the origin hold when %s makes a local participant ambiguous", kind => {
    const f = localParticipant(kind === "foreign-origin" ? OTHER : MACHINE);
    if (kind === "missing-header") rmSync(f.file);
    if (kind === "missing-journal") rmSync(f.journal);
    if (kind === "home" || kind === "intent" || kind === "invalid-roster" || kind === "foreign-global") {
      const db = openDb(f.global, { fileMustExist: true });
      try {
        if (kind === "home") db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES (?,?,2,1)").run(SESSION, OTHER);
        else if (kind === "intent") writeLocal(db, "participant-intent", SESSION, { sessionId: SESSION, epoch: 2 });
        else if (kind === "foreign-global") db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(OTHER);
        else db.prepare("UPDATE roam_locations SET stores_json=? WHERE session_id=?")
          .run(JSON.stringify(["worktree:fixture-repo:fixture-workspace", "not-a-store"]), SESSION);
      } finally { db.close(); }
    }
    if (kind === "advanced-epoch" || kind === "swept-journal") {
      const db = openDb(f.work, { fileMustExist: true });
      try { db.prepare("UPDATE roam_sessions SET epoch=2 WHERE session_id=?").run(SESSION); }
      finally { db.close(); }
    }
    if (kind === "journal-history" || kind === "swept-journal") {
      const db = openDb(f.journal, { fileMustExist: true });
      try {
        if (kind === "journal-history") db.prepare("INSERT INTO freeze_journal(session_id,move_id,epoch,state) VALUES (?,?,1,'complete')").run(SESSION, "move");
        else db.prepare("INSERT INTO roam_journal_sweep(id,completed_at,operation_id) VALUES (1,1,'other')").run();
      } finally { db.close(); }
    }
    expect(f.collect().errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "location-origin-unproved", detail: SESSION })]));
  },
);

function cutoverPair(withChild = false) {
  const global = createReplica("global", MACHINE), source = createReplica("worktree", MACHINE);
  const scratch = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "cutover-evidence-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const original = source.db.raw.name, sourceFile = join(source.root, ".spider", "project.db"), key = source.storeKey;
  const stream = source.db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('before-cutover',1,?)").run(MACHINE);
  source.db.exec("CREATE TABLE custom_history (value TEXT NOT NULL); INSERT INTO custom_history VALUES ('first'),('second'); " +
    "CREATE TABLE custom_keys (id TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID; INSERT INTO custom_keys VALUES ('key','value'); " +
    "CREATE TABLE generated_history (value TEXT, _rowid_ TEXT GENERATED ALWAYS AS (value) VIRTUAL); " +
    "INSERT INTO generated_history(value) VALUES ('first'),('second')");
  const transcripts = join(source.root, "transcripts"), run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  if (withChild) {
    const directory = join(transcripts, "subagent-sessions", run); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${run}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: "child",
      cwd: source.root, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
    source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('child',1,?)").run(MACHINE);
    source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'before-cutover','worker','done',?)").run(run, MACHINE);
    source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'before-cutover',1,'child_transcript',?)")
      .run("a".repeat(32), run, JSON.stringify({ version: 1, directory }));
  }
  source.db.close();
  mkdirSync(join(source.root, ".spider")); renameSync(original, sourceFile);
  const directory = join(global.root, "roam", "stores"); mkdirSync(directory, { recursive: true });
  const target = join(directory, `${createHash("sha256").update(key).digest("hex")}.db`);
  copyFileSync(sourceFile, target);
  const oldIdentity = lstatSync(sourceFile, { bigint: true }), copyIdentity = lstatSync(target, { bigint: true });
  const src = { key, file: sourceFile, machineId: MACHINE, streamId: stream, storage: "native",
    dev: String(oldIdentity.dev), ino: String(oldIdentity.ino) };
  const privateDb = openDb(target, { fileMustExist: true });
  writeLocal(privateDb, "context-cutover-source", key, { source: src, sha256: "a".repeat(64) });
  privateDb.close();
  const old = openDb(sourceFile, { fileMustExist: true });
  fenceReplicaForMapping(old, key, { file: target, device: String(copyIdentity.dev), inode: String(copyIdentity.ino), clearOnCancel: false });
  old.close();
  ensureStoreLinkSchema(global.db);
  global.db.prepare("INSERT INTO roam_store_links VALUES (?,?,'private',?,?,?,?)")
    .run(key, target, MACHINE, stream, String(copyIdentity.dev), String(copyIdentity.ino));
  writeLocal(global.db, "mapping-redirect", key, target);
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(source.root, source.root, sourceFile, 1, 1);
  global.db.close(); renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const sources = { version: 1 as const, machine: MACHINE, globalRoot: global.root,
    projects: [{ path: sourceFile, project: source.root }], repos: [], transcriptRoots: withChild ? [transcripts] : [],
    additional: [{ path: target, scope: "worktree" as const }] };
  const collect = () => collectOffline(sources, { cohort: "cutover", scratchRoot: scratch });
  return { sourceFile, target, key, sources, scratch, collect };
}

it("recognizes a fenced native file and its published private cutover copy", () => {
  const f = cutoverPair(), part = f.collect();
  for (const path of [f.sourceFile, f.target]) {
    const file = part.files.find(item => item.path === path)!;
    expect(file.kind).toBe("present");
    expect(file.errors).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "alias-different-identity" })]));
  }
});

it.each(["missing-fence", "changed-source", "unprojected-history", "rowid-rewrite", "hidden-rowid-rewrite", "source-cursor", "source-clock", "different-stream", "wrong-link"] as const)(
  "keeps both alias holds when the cutover proof has %s", kind => {
    const f = cutoverPair();
    if (kind === "wrong-link") {
      const db = openDb(join(f.sources.globalRoot, "spider.db"), { fileMustExist: true });
      try { db.prepare("UPDATE roam_store_links SET ino='1' WHERE store_key=?").run(f.key); } finally { db.close(); }
    } else {
      const path = kind === "different-stream" ? f.target : f.sourceFile;
      const db = openDb(path, { fileMustExist: true });
      try {
        if (kind === "missing-fence") db.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").run();
        if (kind === "different-stream") db.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run(OTHER);
        if (kind === "changed-source") db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new-unlogged',2,?)").run(MACHINE);
        if (kind === "source-cursor") db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,7)").run(OTHER, "remote-stream");
        if (kind === "source-clock") db.prepare("UPDATE roam_meta SET hlc_ms=500 WHERE id=1").run();
        if (kind === "unprojected-history") db.prepare("INSERT INTO events(session_id,ts,phase,tool) VALUES ('before-cutover',2,'worker','read')").run();
        if (kind === "rowid-rewrite") db.exec("DELETE FROM custom_history WHERE value='first'; INSERT INTO custom_history VALUES ('first')");
        if (kind === "hidden-rowid-rewrite") db.exec("DELETE FROM generated_history WHERE value='first'; INSERT INTO generated_history(value) VALUES ('first')");
      } finally { db.close(); }
    }
    const part = f.collect();
    for (const path of [f.sourceFile, f.target]) expect(part.files.find(item => item.path === path)!.errors)
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: "alias-different-identity" })]));
  },
);

it("keeps an independent staging stream and its active peer held", () => {
  const f = cutoverPair(), staged = join(f.sources.globalRoot, "roam", "stores", ".cutover-staged-unknown.db");
  copyFileSync(f.sourceFile, staged);
  const db = openDb(staged, { fileMustExist: true });
  try { db.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run(OTHER); }
  finally { db.close(); }
  const part = f.collect();
  expect(part.files.find(item => item.path === f.sourceFile)!.errors)
    .not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "alias-different-identity" })]));
  expect(part.files.find(item => item.path === f.target)!.errors)
    .toEqual(expect.arrayContaining([expect.objectContaining({ code: "alias-different-identity" })]));
  expect(part.files.find(item => item.path === staged)!.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "alias-different-identity" }), expect.objectContaining({ code: "private-name-mismatch" }),
  ]));
});

it("keeps a proved retired copy as intact context in offline inspection", () => {
  const f = cutoverPair(), part = f.collect();
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(file => ({ part: sha256, file: file.path }));
  const bundle = { version: 1, cohort: "cutover", parts: [{ sha256, content: part }], writers: refs, stores: refs,
    holders: [], resolutions: [] };
  const file = join(f.scratch, "bundle.json");
  writeFileSync(file, JSON.stringify(bundle), { mode: 0o600 });
  const result = inspectBundleFile(file);
  expect(result.impacts.find(impact => impact.file === f.sourceFile)).toMatchObject({ status: "context", mustStayIntact: true });
  expect(result.verdicts.find(verdict => verdict.file === f.sourceFile)).toMatchObject({ candidate: false, root: null });
});

it("collects child ownership from the published cutover copy and its verified original project", () => {
  const f = cutoverPair(true), part = f.collect();
  expect(part.childBindings).toEqual([expect.objectContaining({ child: "child", parent: "before-cutover",
    childStore: f.key, dispatchStore: f.key, origin: MACHINE })]);
  const target = part.files.find(file => file.path === f.target)!;
  expect(target.project).toBe(f.sources.projects[0].project);
  expect(target.errors).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "child-evidence" })]));
  expect(part.files).toEqual(expect.arrayContaining([expect.objectContaining({ scope: "repo", kind: "missing" })]));
});

it("replays a child's project through the original cutover registration", () => {
  const f = cutoverPair(true), part = f.collect();
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(file => ({ part: sha256, file: file.path }));
  const file = join(f.scratch, "bundle-child.json");
  writeFileSync(file, JSON.stringify({ version: 1, cohort: "cutover", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  const verdict = inspectBundleFile(file).verdicts.find(item => item.file === f.target)!;
  expect(verdict.unresolved.join("; ")).not.toMatch(/unproved child store/i);
  expect(verdict.unresolved.join("; ")).toMatch(/missing or ambiguous original root file/i);
});

it("accepts a local participant in the private copy using its proved original project", () => {
  const f = cutoverPair(), root = join(f.scratch, "sessions"), dir = join(root, "project");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "2026-01-01T00-00-00-000Z_before-cutover.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "before-cutover",
    cwd: f.sources.projects[0].project, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  f.sources.transcriptRoots.push(root);
  for (const path of [f.sourceFile, f.target]) {
    const db = openDb(path, { fileMustExist: true });
    try { db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('before-cutover',1,'active')").run(); }
    finally { db.close(); }
  }
  const global = openDb(join(f.sources.globalRoot, "spider.db"), { fileMustExist: true });
  try { recordLocation(global, { sessionId: "before-cutover", stores: [f.key], home: null, file, cwd: f.sources.projects[0].project }); }
  finally { global.close(); }
  openFreezeJournal(join(f.sources.globalRoot, "roam", "journal.db"));
  expect(f.collect().errors).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "location-origin-unproved", detail: "before-cutover" })]));
});

it("does not bind child ownership to an unproved private copy", () => {
  const f = cutoverPair(true), db = openDb(f.sourceFile, { fileMustExist: true });
  try { db.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").run(); }
  finally { db.close(); }
  const part = f.collect(), target = part.files.find(file => file.path === f.target)!;
  expect(part.childBindings).toEqual([]);
  expect(target.project).toBeNull();
  expect(target.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "child-evidence" })]));
});

it("does not treat a copy as retired when its comparison digest disagrees on replay", () => {
  const f = cutoverPair(), part = f.collect();
  part.files.find(item => item.path === f.target)!.cutoverDigest = "f".repeat(64);
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(file => ({ part: sha256, file: file.path }));
  const file = join(f.scratch, "bundle-changed-digest.json");
  writeFileSync(file, JSON.stringify({ version: 1, cohort: "cutover", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  expect(inspectBundleFile(file).impacts.find(impact => impact.file === f.sourceFile))
    .toMatchObject({ status: "hold", mustStayIntact: true });
});

it("holds child ownership when a registered worktree database is missing", () => {
  const f = cutoverPair(true), missingProject = join(f.scratch, "removed-worktree");
  const missingFile = join(missingProject, ".spider", "project.db");
  const db = openDb(join(f.sources.globalRoot, "spider.db"), { fileMustExist: true });
  try { db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(missingProject, missingProject, missingFile, 1, 1); }
  finally { db.close(); }
  const part = f.collect();
  expect(part.files.find(file => file.path === missingFile)).toMatchObject({ kind: "missing",
    errors: expect.arrayContaining([expect.objectContaining({ code: "missing" })]) });
  expect(part.childBindings).toEqual([]);
  expect(part.files.find(file => file.path === f.target)!.errors)
    .toEqual(expect.arrayContaining([expect.objectContaining({ code: "child-evidence" })]));
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(item => ({ part: sha256, file: item.path })), manifest = join(f.scratch, "bundle-missing.json");
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "cutover", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  expect(inspectBundleFile(manifest).impacts.find(item => item.file === f.sourceFile))
    .toMatchObject({ status: "context", mustStayIntact: true });
});

it("recognizes the native Git-common repo and its unchanged linked private copy", () => {
  const global = createReplica("global", MACHINE), repo = createReplica("repo", MACHINE);
  const scratch = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "repo-cutover-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const common = join(repo.root, ".git"), file = join(common, "spider", "repo.db"), key = repo.storeKey;
  const stream = repo.db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const original = repo.db.raw.name; repo.db.close(); mkdirSync(join(common, "spider"), { recursive: true }); renameSync(original, file);
  const directory = join(global.root, "roam", "stores"); mkdirSync(directory, { recursive: true });
  const target = join(directory, `${createHash("sha256").update(key).digest("hex")}.db`); copyFileSync(file, target);
  const a = lstatSync(file, { bigint: true }), b = lstatSync(target, { bigint: true });
  const copy = openDb(target, { fileMustExist: true });
  try { writeLocal(copy, "context-cutover-source", key, { source: { key, file, machineId: MACHINE, streamId: stream,
    storage: "native", dev: String(a.dev), ino: String(a.ino) }, sha256: "a".repeat(64) }); } finally { copy.close(); }
  const old = openDb(file, { fileMustExist: true });
  try { fenceReplicaForMapping(old, key, { file: target, device: String(b.dev), inode: String(b.ino), clearOnCancel: false }); }
  finally { old.close(); }
  ensureStoreLinkSchema(global.db);
  global.db.prepare("INSERT INTO roam_store_links VALUES (?,?,'private',?,?,?,?)").run(key, target, MACHINE, stream, String(b.dev), String(b.ino));
  global.db.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?,1,1)")
    .run(repo.root, repo.root, common, common, join(repo.root, ".spider", "project.db"));
  global.db.close(); renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const part = collectOffline({ version: 1, machine: MACHINE, globalRoot: global.root, projects: [], repos: [{ path: file, project: repo.root }],
    transcriptRoots: [], additional: [{ path: target, scope: "repo" }] }, { cohort: "repo-cutover", scratchRoot: scratch });
  for (const path of [file, target]) expect(part.files.find(item => item.path === path)!.errors)
    .not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "alias-different-identity" })]));
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(item => ({ part: sha256, file: item.path })), manifest = join(scratch, "bundle.json");
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "repo-cutover", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  expect(inspectBundleFile(manifest).impacts.find(item => item.file === file)).toMatchObject({ status: "context", mustStayIntact: true });
});

it("does not retire two copies whose claimed history heads disagree with their rows", () => {
  const f = cutoverPair(), part = f.collect();
  for (const path of [f.sourceFile, f.target]) {
    const inventory = part.files.find(item => item.path === path)!.inventory!;
    inventory.head = 99;
    const { digest: _digest, ...body } = inventory;
    inventory.digest = createHash("sha256").update(canonicalScopedJson(body)).digest("hex");
  }
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(item => ({ part: sha256, file: item.path })), manifest = join(f.scratch, "bundle-head.json");
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "cutover", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  expect(inspectBundleFile(manifest).impacts.find(item => item.file === f.sourceFile))
    .toMatchObject({ status: "hold", mustStayIntact: true });
});

it("does not retire a copy when the linked target has an unknown collector error", () => {
  const f = cutoverPair(), part = f.collect();
  part.files.find(item => item.path === f.target)!.errors.push({ code: "unrecognized-evidence-error" });
  const sha256 = createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex");
  const refs = part.files.map(item => ({ part: sha256, file: item.path })), manifest = join(f.scratch, "bundle-error.json");
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "cutover", parts: [{ sha256, content: part }],
    writers: refs, stores: refs, holders: [], resolutions: [] }), { mode: 0o600 });
  expect(inspectBundleFile(manifest).impacts.find(item => item.file === f.sourceFile))
    .toMatchObject({ status: "hold", mustStayIntact: true });
});
