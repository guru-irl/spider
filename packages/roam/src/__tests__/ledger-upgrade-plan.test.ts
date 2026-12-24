import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, truncateSync, writeFileSync } from "node:fs";
import nodeFs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import nodeUrl from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { CONVERSATIONS_SCHEMA } from "../../../db-core/src/schema";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import { verifyRepoDisposition } from "../../../db-core/src/ledger-v15-upgrade";
import { checkHomeChain } from "@spider/db-core/roam/upgrade-history";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import { checkedCut, evidenceDigest, originalChanges, proveMovedHistory, type ReplayedCut } from "@spider/db-core/roam/upgrade-evidence";
import { openDb, openDbReadOnly, openSqliteRaw, writeRoamMachineRole } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { StoreKey } from "@spider/db-core/roam/types";
import { readAck, readBinding, readPlan, readRoot, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { BOX, HUB, roamingInput, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { assertPreservedCutover, collectOffline, inspectBundleFile } from "../ledger-upgrade-inventory";
import { pendingMoveHolds, readDepartures } from "../ledger-upgrade-moves";
import { confirmedFiles } from "../ledger-upgrade-check";
import { confirmedManifest, prepareConfirmedBackups, releaseDigest, runLedgerUpgradeCli, upgradeLocal, verifyLocalUpgrade } from "../ledger-upgrade";
import { checkedPlan } from "../ledger-upgrade-replay";
import { checkDelivery as checkSyncDelivery, sealedThrough } from "../ledger-upgrade-sync";
import type { InventoryBundle } from "../ledger-upgrade-contracts";
import { openJournal } from "../journal";
import { stageArtifact } from "../artifacts";
import { DEFAULT_LIMITS } from "../contracts";
import { arrivalNoteBytes, inspectSession } from "../session-file";
import { associateFolder, linkVerifiedStore, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { wireContextPlan } from "../relocate/context-placement";
import { createRelocateJournal, incomingMoveAction, json, parseCheckpoint, parseContextCapture, parseContextInstall, parseContextPlan, parsePlacementV1,
  recordFinalizedArrival, recordInstalledSession, recordStartupSpawn, sessionArtifactForMove, startupCaptureDigest, steps, transcriptReadyAction } from "../relocate/journal";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { fenceReplicaForMapping } from "@spider/db-core/roam/apply";
import { ensureStoreLinkSchema } from "@spider/db-core/roam/schema";
import { GENERATED_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated";

function temporaryRelease(control: string) {
  const pkg = join(control, "package"), entries = join(pkg, "dist", "roam");
  mkdirSync(entries, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry"); writeFileSync(join(entries, "cli-main.mjs"), "main");
  writeFileSync(join(entries, "agent-main.mjs"), "agent");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });
  return pkg;
}

function fixture(mode: "first" | "memory" | "compact" = "first", f = roamingInput(mode === "compact" ? "first" : mode), hold?: string, candidates = 2,
  alter?: (box: ReturnType<typeof collectOffline>, hub: ReturnType<typeof collectOffline>, third: ReturnType<typeof collectOffline>) => void, bypassJournalJsonErrors = false,
  privateRegistration = false, skipVerdictAssertions = false, allowHolds = false) {
  const format = mode === "compact" ? 2 : 1;
  const pkg = temporaryRelease(f.control);
  const cohort = "joined";
  const contents = f.sources.map(source => {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    if (source.repos.length) {
      const repo = openDb(source.repos[0].path, { fileMustExist: true });
      try {
        if (mode === "memory") repo.prepare("INSERT INTO memory(uuid,category,content,created_at,machine_id) VALUES (?,'insight','Local note',2,?)")
          .run((source.machine === HUB ? "d" : "e").repeat(32), source.machine);
        repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1");
      } finally { repo.close(); }
    }
    // A private repo is declared without a project. Only the folder and links pair it to the worktree.
    const listed = f.departures?.some(through => through !== undefined) && source.machine !== HUB ? { ...source, repos: [],
      additional: [...source.additional, ...source.repos.map(repo => ({ scope: "repo" as const, path: repo.path }))] } : source;
    const content = collectOffline(listed, { cohort, scratchRoot: f.control, format });
    // Isolate the later replay path from the collector's own JSON check.
    if (bypassJournalJsonErrors) content.errors = content.errors.filter(error => error.code !== "journal-invalid-json");
    if (!allowHolds) {
      expect(content.errors).toEqual([]);
      expect(content.files.flatMap(file => file.errors)).toEqual([]);
    }
    if (listed !== source) {
      expect(content.files.find(file => file.scope === "repo")?.project).toBeNull();
      expect(content.catalog!.tables.projects!.rows).toHaveLength(privateRegistration ? 1 : 0);
    }
    return content;
  });
  alter?.(contents[1], contents[0], contents[2]);
  const parts = contents.map(content => ({ content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") }));
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = [WORK_KEY, "global", "repo:fixture-repo"].map(key => ({ key,
    parts: parts.filter(p => p.content.files.some(file => file.inventory?.storeKey === key)).map(p => p.sha256) }));
  const bundle = { version: 1, cohort, parts, writers: refs, stores: refs, holders, resolutions: [] };
  const manifest = join(f.control, "bundle.json"), output = join(f.control, mode === "compact" ? "compact-plan.json" : "plan.json");
  writeFileSync(manifest, canonicalScopedJson(bundle), { mode: 0o600 });
  const inspection = inspectBundleFile(manifest);
  if (!skipVerdictAssertions) {
    if (hold) {
      for (const file of f.workFiles) expect(inspection.verdicts.find(v => v.file === file)).toMatchObject({ candidate: false, unresolved: [hold] });
    } else expect(inspection.verdicts.filter(v => v.candidate), JSON.stringify(inspection.verdicts.flatMap(v => v.unresolved))).toHaveLength(candidates);
  }
  const local = f.sources[0], global = join(local.globalRoot, "spider.db");
  vi.stubEnv("SPIDER_GLOBAL_ROOT", local.globalRoot);
  const run = (...args: string[]) => {
    let out = "", err = "";
    const code = runLedgerUpgradeCli(args, { out: text => { out += text; }, err: text => { err += text; } });
    return { code, out: out.trim(), err: err.trim() };
  };
  const plan = () => run("plan", "--manifest", manifest, "--limit", "65536", "--out", output);
  const apply = (digest: string) => run("apply", "--manifest", manifest, "--plan", output, "--cohort", cohort, "--confirm", digest);
  return { f, plan, apply, run, pkg, output, manifest, local, global, parts, inspection };
}

function retiredWorktree(f: ReturnType<typeof roamingInput>, association = true) {
  const local = f.sources[1], directory = join(local.globalRoot, "roam", "stores");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const global = openDb(join(local.globalRoot, "spider.db"), { fileMustExist: true });
  const pairs: { source: string; target: string }[] = [];
  try {
    ensureStoreLinkSchema(global);
    for (const [source, scope] of [[local.projects[0].path, "worktree"], [local.repos[0].path, "repo"]] as const) {
      const original = openDb(source, { fileMustExist: true });
      if (scope === "repo") original.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1");
      const { key, stream } = original.prepare("SELECT store_key AS key,stream_id AS stream FROM roam_meta WHERE id=1").get() as { key: StoreKey; stream: string };
      original.close();
      const target = join(directory, `${createHash("sha256").update(key).digest("hex")}.db`);
      copyFileSync(source, target);
      const old = lstatSync(source, { bigint: true }), copy = lstatSync(target, { bigint: true });
      const targetDb = openDb(target, { fileMustExist: true });
      try { writeLocal(targetDb, "context-cutover-source", key, { source: { key, file: source, machineId: BOX, streamId: stream,
        storage: "native", dev: String(old.dev), ino: String(old.ino) }, sha256: "a".repeat(64) }); }
      finally { targetDb.close(); }
      const sourceDb = openDb(source, { fileMustExist: true });
      try { fenceReplicaForMapping(sourceDb, key, { file: target, device: String(copy.dev), inode: String(copy.ino), clearOnCancel: false }); }
      finally { sourceDb.close(); }
      global.prepare("INSERT INTO roam_store_links VALUES (?,?,'private',?,?,?,?)")
        .run(key, target, BOX, stream, String(copy.dev), String(copy.ino));
      writeLocal(global, "mapping-redirect", key, target);
      local.additional.push({ path: target, scope });
      pairs.push({ source, target });
    }
    if (association) {
      const project = local.projects[0].project, stat = lstatSync(project, { bigint: true });
      associateFolder(global, { path: project, dev: String(stat.dev), ino: String(stat.ino),
        worktreeKey: WORK_KEY, repoKey: "repo:fixture-repo" });
    }
  } finally { global.close(); }
  for (const pair of pairs) openDb(pair.target, { fileMustExist: true }).close();
  return { ...pairs[0], repo: pairs[1] };
}

it("plans retired copies containing vector tables", () => {
  const f = roamingInput("first");
  const db = openDb(f.workFiles[1], { fileMustExist: true });
  try {
    db.loadVec();
    db.prepare("INSERT INTO vectors (rowid, embedding) VALUES (?, ?)")
      .run(1n, Buffer.from(new Float32Array(384).fill(0.5).buffer));
  } finally { db.close(); }
  const pair = retiredWorktree(f), before = [readFileSync(pair.source), readFileSync(pair.repo.source)];
  const { inspection, plan } = fixture("first", f), planned = plan();
  expect(inspection.impacts.find(item => item.file === pair.source)).toMatchObject({ status: "context" });
  expect(inspection.impacts.find(item => item.file === pair.repo.source)).toMatchObject({ status: "context" });
  expect(planned.code, planned.err).toBe(0);
  for (const [index, path] of [pair.source, pair.repo.source].entries()) expect(readFileSync(path).equals(before[index])).toBe(true);
});

it("verifies retained vector history on read-only snapshots and detects changes", () => {
  const work = legacyReplica("worktree", HUB), path = work.db.raw.name;
  work.db.loadVec();
  work.db.prepare("INSERT INTO vectors (rowid, embedding) VALUES (?, ?)")
    .run(1n, Buffer.from(new Float32Array(384).fill(0.5).buffer));
  work.db.close();
  const backup = readFileSync(path), backupPath = join(work.root, "backup.db"), currentPath = join(work.root, "current.db");
  const coldSnapshot = (bytes: Buffer) => { const copy = Buffer.from(bytes); copy[18] = 1; copy[19] = 1; return copy; };
  const backupSnapshot = coldSnapshot(backup); writeFileSync(backupPath, backupSnapshot);
  const db = openDb(path, { fileMustExist: true });
  try { db.exec("DROP TABLE IF EXISTS todos_fts; DROP TABLE todos"); } finally { db.close(); }
  const current = readFileSync(path), currentSnapshot = coldSnapshot(current); writeFileSync(currentPath, currentSnapshot);
  const filesBefore = readdirSync(work.root).sort();
  expect(() => assertPreservedCutover(backup, current, [], "generation", "worktree")).not.toThrow();
  expect(() => assertPreservedCutover(backupPath, currentPath, [], "generation", "worktree")).not.toThrow();
  const readonly = openSqliteRaw(currentPath, { readonly: true, fileMustExist: true });
  try {
    expect(() => assertPreservedCutover(backup, readonly, [], "generation", "worktree")).not.toThrow();
    expect(readonly.readonly).toBe(true);
  } finally { readonly.close(); }
  expect(readdirSync(work.root).sort()).toEqual(filesBefore);
  expect(readFileSync(backupPath).equals(backupSnapshot)).toBe(true);
  expect(readFileSync(currentPath).equals(currentSnapshot)).toBe(true);
  expect(readFileSync(path).equals(current)).toBe(true);
  const changed = openDb(path, { fileMustExist: true });
  try {
    changed.loadVec();
    changed.prepare("UPDATE vectors SET embedding=? WHERE rowid=?")
      .run(Buffer.from(new Float32Array(384).fill(0.25).buffer), 1n);
  } finally { changed.close(); }
  expect(() => assertPreservedCutover(backup, readFileSync(path), [], "generation", "worktree"))
    .toThrow(/retained table history changed/i);
});

it("reports a failed vector extension load as a cutover hold", () => {
  const f = roamingInput("first"), pair = retiredWorktree(f);
  const sqliteVec = createRequire(import.meta.url)("sqlite-vec") as { getLoadablePath(): string };
  const spy = vi.spyOn(sqliteVec, "getLoadablePath").mockImplementation(() => { throw new Error("fixture extension failure"); });
  onTestFinished(() => spy.mockRestore());
  const part = collectOffline(f.sources[1], { cohort: "joined", scratchRoot: f.control });
  for (const path of [pair.source, pair.target]) {
    expect(part.files.find(file => file.path === path)?.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "cutover-digest-unavailable", detail: expect.stringMatching(/extension/i) }),
    ]));
  }
});

it("reports a vector extension load failure during apply without writing", () => {
  const f = roamingInput("first"), pair = retiredWorktree(f), { plan, apply } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const before = readFileSync(pair.target);
  const sqliteVec = createRequire(import.meta.url)("sqlite-vec") as { getLoadablePath(): string };
  const spy = vi.spyOn(sqliteVec, "getLoadablePath").mockImplementation(() => { throw new Error("fixture extension failure"); });
  onTestFinished(() => spy.mockRestore());
  const result = apply(planned.out);
  expect(result.code).not.toBe(0);
  expect(result.err).toBe("Unable to load sqlite-vec extension.");
  expect(readFileSync(pair.target).equals(before)).toBe(true);
  expect(existsSync(join(f.sources[1].globalRoot, "roam", "backups"))).toBe(false);
});

it.each([1, 2] as const)("rejects extra conversation metadata columns before planning a retired copy: format %s", format => {
  const f = roamingInput("first"), repo = openDb(f.sources[1].repos[0].path, { fileMustExist: true });
  try {
    repo.exec(`${CONVERSATIONS_SCHEMA} DELETE FROM conversation_meta;
      ALTER TABLE conversation_meta ADD COLUMN extra TEXT DEFAULT 'default'`);
  } finally { repo.close(); }
  const pair = retiredWorktree(f);
  temporaryRelease(f.control);
  const parts = f.sources.map(source => {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    if (source.repos.length) {
      const db = openDb(source.repos[0].path, { fileMustExist: true });
      try { db.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1"); } finally { db.close(); }
    }
    const content = collectOffline(source, { cohort: "joined", scratchRoot: f.control, format });
    return { content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") };
  });
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = [WORK_KEY, "global", "repo:fixture-repo"].map(key => ({ key,
    parts: parts.filter(part => part.content.files.some(file => file.inventory?.storeKey === key)).map(part => part.sha256) }));
  const manifest = join(f.control, "unsupported-meta.json"), output = join(f.control, "unsupported-meta-plan.json");
  writeFileSync(manifest, canonicalScopedJson({ version: 1, cohort: "joined", parts, writers: refs, stores: refs, holders, resolutions: [] }), { mode: 0o600 });
  const paths = [join(f.sources[1].globalRoot, "spider.db"), pair.target, pair.repo.target];
  const before = paths.map(path => readFileSync(path));
  let err = "";
  const code = runLedgerUpgradeCli(["plan", "--manifest", manifest, "--limit", "65536", "--out", output],
    { out: () => {}, err: text => { err += text; } });
  expect(code).not.toBe(0);
  expect(err).toBe("Unsupported conversation metadata layout.\n");
  expect(existsSync(output)).toBe(false);
  expect(existsSync(join(f.sources[1].globalRoot, "roam", "backups"))).toBe(false);
  for (const [index, path] of paths.entries()) {
    expect(readFileSync(path).equals(before[index])).toBe(true);
    expect(before[index].readUInt32BE(60)).toBe(14);
  }
});

it.each(["first", "compact"] as const)("retains a proved retired copy as context while confirming and applying its active copy: %s", mode => {
  const f = roamingInput("first"), { source, target } = retiredWorktree(f);
  const { inspection, plan, apply, manifest, output } = fixture(mode, f);
  expect(inspection.impacts.find(item => item.file === source)).toMatchObject({ status: "context", mustStayIntact: true });
  expect(inspection.verdicts.find(item => item.file === target)).toMatchObject({ candidate: true });
  const before = readFileSync(source), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, []);
  expect(files.some(file => file.inventory.file.path === source)).toBe(false);
  expect(files.some(file => file.inventory.file.path === target)).toBe(true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
  expect(readFileSync(source).equals(before)).toBe(true);
  const active = openDb(target, { fileMustExist: true });
  try { expect(active.pragma("user_version")).toBe(15); } finally { active.close(); }
  expect(apply(planned.out).code).toBe(0);
  expect(readFileSync(source).equals(before)).toBe(true);
});

it("resumes a cutover after adding missing v14 session-row keys", () => {
  const f = roamingInput("first"), db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try {
    for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
    for (const table of ["decisions", "status_reports", "status_pull_requests"]) {
      db.exec(`DROP INDEX IF EXISTS "idx_${table}_roam_key"; ALTER TABLE "${table}" DROP COLUMN roam_key`);
    }
  } finally { db.close(); }
  const { source, target } = retiredWorktree(f), { plan, apply, manifest, output } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const active = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
    .find(file => file.inventory.file.path === target)!;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const before = readFileSync(source);
  upgradeLocal([active], HUB);
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  expect(readFileSync(source).equals(before)).toBe(true);
});

it.each(["decisions", "status_reports", "status_pull_requests"] as const)(
  "resumes a retired target missing the v14 %s table after the global commit", table => {
    const f = roamingInput("first"), db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
    try {
      for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) if (trigger.name.includes(table)) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
      db.exec(`DROP TABLE "${table}"`);
    } finally { db.close(); }
    const { source, target, repo } = retiredWorktree(f), before = readFileSync(source);
    const { plan, apply, manifest, output } = fixture("first", f), planned = plan();
    expect(planned.code, planned.err).toBe(0);
    const global = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
      .find(file => file.inventory.file.path === join(f.sources[1].globalRoot, "spider.db"))!;
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot); upgradeLocal([global], HUB);
    const result = apply(planned.out);
    expect(result.code, result.err).toBe(0);
    const active = openDb(target, { fileMustExist: true });
    try {
      expect(active.pragma("user_version")).toBe(15);
      expect(active.prepare(`SELECT count(*) FROM "${table}"`).pluck().get()).toBe(0);
    } finally { active.close(); }
    for (const path of [global.inventory.file.path, repo.target]) {
      const file = openDb(path, { fileMustExist: true });
      try { expect(file.pragma("user_version")).toBe(15); } finally { file.close(); }
    }
    expect(apply(planned.out).code).toBe(0);
    expect(readFileSync(source).equals(before)).toBe(true);
  },
);

it("directly applies a retired target missing all v14 session tables", () => {
  const f = roamingInput("first"), db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try {
    for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
    db.exec("DROP TABLE decisions; DROP TABLE status_reports; DROP TABLE status_pull_requests");
  } finally { db.close(); }
  const { target, repo } = retiredWorktree(f), { plan, apply } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  for (const path of [join(f.sources[1].globalRoot, "spider.db"), target, repo.target]) {
    const file = openDb(path, { fileMustExist: true });
    try { expect(file.pragma("user_version")).toBe(15); } finally { file.close(); }
  }
  expect(apply(planned.out).code).toBe(0);
});

it.each(["view", "key-index", "answer-index", "partial-triggers"] as const)(
  "refuses a conflicting %s before planning a retired target with a missing table", conflict => {
    const f = roamingInput("first"), db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
    const table = conflict === "answer-index" ? "decisions" : "status_pull_requests";
    try {
      if (conflict === "partial-triggers") for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) {
        db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`); db.exec(trigger.sql);
      }
      for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) if (trigger.name.includes(table)) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
      db.exec(`DROP TABLE "${table}"`);
      if (conflict === "view") db.exec("CREATE VIEW status_pull_requests AS SELECT name FROM sessions");
      if (conflict === "key-index") db.exec("CREATE INDEX idx_status_pull_requests_roam_key ON sessions(name)");
      if (conflict === "answer-index") db.exec("CREATE INDEX idx_decisions_session_answer_seq ON sessions(name)");
    } finally { db.close(); }
    retiredWorktree(f);
    const { plan } = fixture("first", f), result = plan();
    expect(result.code).not.toBe(0);
    expect(existsSync(join(f.sources[1].globalRoot, "roam", "backups"))).toBe(false);
    for (const path of [join(f.sources[1].globalRoot, "spider.db"), ...f.workFiles]) {
      const file = openDb(path, { fileMustExist: true });
      try { expect(file.pragma("user_version")).toBe(14); } finally { file.close(); }
    }
  },
);

it.each(["decisions-row", "status_reports-row", "status_pull_requests-row", "schema", "extra-index", "missing-index", "missing-tables"] as const)(
  "refuses %s in a newly introduced session table before continuing recovery", change => {
    const f = roamingInput("first"), db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
    try {
      for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
      db.exec("DROP TABLE decisions; DROP TABLE status_reports; DROP TABLE status_pull_requests");
    } finally { db.close(); }
    const { target } = retiredWorktree(f), { plan, apply, manifest, output } = fixture("first", f), planned = plan();
    expect(planned.code, planned.err).toBe(0);
    const active = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
      .find(file => file.inventory.file.path === target)!;
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot); upgradeLocal([active], HUB);
    const current = openDb(target, { fileMustExist: true });
    try {
      current.exec("UPDATE roam_meta SET capture_enabled=0");
      if (change === "decisions-row") current.exec("INSERT INTO decisions(session_id,number,title,why,question,options_json,created_at,updated_at) VALUES ('unproved',1,'x','x','x','[]',1,1)");
      if (change === "status_reports-row") current.exec("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES ('unproved',1,'{}',1)");
      if (change === "status_pull_requests-row") current.exec("INSERT INTO status_pull_requests(session_id,key,url,generation) VALUES ('unproved','1','x','x')");
      if (change === "schema") current.exec("ALTER TABLE status_pull_requests ADD COLUMN unproved TEXT");
      if (change === "extra-index") current.exec("CREATE INDEX unproved_session_index ON status_pull_requests(url)");
      if (change === "missing-index") current.exec("DROP INDEX idx_status_pull_requests_roam_key");
      if (change === "missing-tables") current.exec("DROP TABLE decisions; DROP TABLE status_reports; DROP TABLE status_pull_requests");
      current.exec("UPDATE roam_meta SET capture_enabled=1");
    } finally { current.close(); }
    const global = join(f.sources[1].globalRoot, "spider.db"), before = readFileSync(global);
    expect(apply(planned.out).code).not.toBe(0);
    expect(readFileSync(global).equals(before)).toBe(true);
  },
);

it("refuses unproved newly created session rows during cutover recovery", () => {
  const f = roamingInput("first"), db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try {
    for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
    db.exec("DROP TABLE decisions; DROP TABLE status_reports; DROP TABLE status_pull_requests");
  } finally { db.close(); }
  const { target } = retiredWorktree(f), { plan, apply, manifest, output } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const active = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
    .find(file => file.inventory.file.path === target)!;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot); upgradeLocal([active], HUB);
  const current = openDb(target, { fileMustExist: true });
  try { current.exec("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES ('unproved',1,'{}',1)"); }
  finally { current.close(); }
  expect(apply(planned.out).code).not.toBe(0);
});

it("resumes a proved old cutover whose project binding predates folder associations", () => {
  const f = roamingInput("first"), { source, target } = retiredWorktree(f, false);
  const { inspection, plan, apply, manifest, output } = fixture("first", f);
  expect(inspection.impacts.find(item => item.file === source)).toMatchObject({ status: "context" });
  expect(inspection.verdicts.find(item => item.file === target)).toMatchObject({ candidate: true });
  const before = readFileSync(source), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, []);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  upgradeLocal([files.find(file => file.inventory.file.path === target)!], HUB);
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  expect(readFileSync(source).equals(before)).toBe(true);
});

it.each(["work-fence", "repo-fence", "third-stream", "registration"] as const)(
  "holds an old cutover when its %s is unproved", problem => {
    const f = roamingInput("first"), pair = retiredWorktree(f, false), local = f.sources[1];
    if (problem === "work-fence" || problem === "repo-fence") {
      const db = openDb(problem === "work-fence" ? pair.source : pair.repo.source, { fileMustExist: true });
      try { db.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").run(); }
      finally { db.close(); }
    } else if (problem === "registration") {
      const db = openDb(join(local.globalRoot, "spider.db"), { fileMustExist: true });
      try { db.prepare("UPDATE projects SET git_common_dir=?").run(join(local.projects[0].project, "other")); }
      finally { db.close(); }
    } else {
      const staged = join(local.globalRoot, "roam", "stores", ".cutover-staged-third.db");
      copyFileSync(pair.source, staged);
      const db = openDb(staged, { fileMustExist: true });
      try { db.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run("33333333-3333-4333-8333-333333333333"); }
      finally { db.close(); }
    }
    const { inspection, plan } = fixture("first", f, undefined, 2, undefined, false, false, true, true);
    expect(inspection.impacts.some(item => item.status === "hold")).toBe(true);
    expect(plan().code).not.toBe(0);
    expect(existsSync(join(local.globalRoot, "roam", "backups"))).toBe(false);
  },
);

it("rejects a new transcript discovery error after a partial global commit", () => {
  const f = roamingInput("first"), transcripts = join(f.root, "box-transcripts");
  mkdirSync(transcripts); f.sources[1].transcriptRoots.push(transcripts);
  const pair = retiredWorktree(f), { plan, apply, manifest, output } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const global = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
    .find(file => file.inventory.file.path === join(f.sources[1].globalRoot, "spider.db"))!;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot); upgradeLocal([global], HUB);
  nodeFs.symlinkSync(join(transcripts, "missing"), join(transcripts, "unproved.jsonl"));
  expect(apply(planned.out).code).not.toBe(0);
  const active = openDb(pair.target, { fileMustExist: true });
  try { expect(active.pragma("user_version")).toBe(14); } finally { active.close(); }
});

it.each([["symlink", "first"], ["unreadable", "first"], ["unreadable", "compact"]] as const)(
  "rejects a new %s transcript hold after a non-retired global commit: %s", (kind, mode) => {
    const f = roamingInput("first"), sessions = join(f.root, "box", "sessions"), transcripts = join(sessions, "project");
    mkdirSync(transcripts, { recursive: true }); f.sources[1].transcriptRoots.push(sessions);
    const { plan, apply, manifest, output } = fixture(mode, f), planned = plan();
    expect(planned.code, planned.err).toBe(0);
    const global = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
      .find(file => file.inventory.file.path === join(f.sources[1].globalRoot, "spider.db"))!;
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot); upgradeLocal([global], HUB, [], mode === "compact" ? 2 : 1);
    if (kind === "symlink") nodeFs.symlinkSync(join(transcripts, "missing"), join(transcripts, "unproved.jsonl"));
    else writeFileSync(join(transcripts, "2026-01-01T00-00-00-000Z_0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a.jsonl"), "not json\n");
    expect(readFileSync(global.inventory.file.path).readUInt32BE(60)).toBe(15);
    const pending = [f.workFiles[1], ...f.sources[1].repos.map(repo => repo.path)];
    const before = pending.map(path => readFileSync(path));
    expect(apply(planned.out).code).not.toBe(0);
    for (const [index, path] of pending.entries()) expect(readFileSync(path).equals(before[index])).toBe(true);
  },
);

it.each(["first", "compact"] as const)("resumes a non-retired committed worktree with confirmed child ancestry: %s", mode => {
  const f = roamingInput("first"), run = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", child = "worker-only";
  const root = join(f.root, "box-sessions"), dir = join(root, "subagent-sessions", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${run}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: child,
    timestamp: "2026-01-01T00:00:00.000Z", cwd: f.sources[1].projects[0].project })}\n`);
  f.sources[1].transcriptRoots.push(root);
  const work = openDb(f.workFiles[1], { fileMustExist: true });
  try {
    work.exec("UPDATE roam_meta SET capture_enabled=0; UPDATE roam_sessions SET state='active' WHERE session_id='parent'");
    work.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(child, BOX);
    work.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, BOX);
    work.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
      .run("e".repeat(32), run, JSON.stringify({ version: 1, directory: dir }));
    work.exec("UPDATE roam_sessions SET state='retired' WHERE session_id='parent'; UPDATE roam_meta SET capture_enabled=1");
  } finally { work.close(); }
  const { plan, apply, manifest, output, parts } = fixture(mode, f), planned = plan();
  expect(parts.find(part => part.content.machine === BOX)?.content.childBindings).toMatchObject([{ child, parent: "parent", run }]);
  expect(planned.code, planned.err).toBe(0);
  const active = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
    .find(file => file.inventory.file.path === f.workFiles[1])!;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot); upgradeLocal([active], HUB, [], parts[0].content.version);
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  expect(apply(planned.out).code).toBe(0);
});

it.each(["source-fence", "source-inode", "target-history", "target-inode", "third-stream"] as const)(
  "does not start apply after %s changes the proved cutover", change => {
    const f = roamingInput("first"), { source, target } = retiredWorktree(f), { plan, apply } = fixture("first", f);
    const planned = plan(), global = join(f.sources[1].globalRoot, "spider.db"), beforeGlobal = readFileSync(global);
    expect(planned.code, planned.err).toBe(0);
    if (change === "source-fence" || change === "target-history") {
      const db = openDb(change === "source-fence" ? source : target, { fileMustExist: true });
      try {
        if (change === "source-fence") db.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").run();
        else db.prepare("UPDATE roam_meta SET hlc_count=hlc_count+1 WHERE id=1").run();
      } finally { db.close(); }
    } else if (change === "source-inode" || change === "target-inode") {
      const path = change === "source-inode" ? source : target, bytes = readFileSync(path);
      renameSync(path, `${path}.old`); writeFileSync(path, bytes);
    } else {
      const staged = join(f.sources[1].globalRoot, "roam", "stores", ".cutover-staged-third.db");
      copyFileSync(source, staged);
      const db = openDb(staged, { fileMustExist: true });
      try { db.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run("33333333-3333-4333-8333-333333333333"); }
      finally { db.close(); }
    }
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
    expect(apply(planned.out).code).not.toBe(0);
    expect(readFileSync(global).equals(beforeGlobal)).toBe(true);
    expect(existsSync(join(f.sources[1].globalRoot, "roam", "backups"))).toBe(false);
  },
);

it.each(["none", "source", "source-fence", "source-inode", "target", "target-proof", "target-inode", "target-unprojected",
  "target-change-history", "target-cursor", "target-new-table", "target-trigger", "target-index", "target-extra-proof", "target-fts", "target-ledger-schema", "target-ledger-index", "target-expected-index", "backup", "third-stream"] as const)(
  "resumes a partially applied retired-copy plan and refuses %s changes", change => {
    const f = roamingInput("first");
    if (change === "target-unprojected" || change === "target-expected-index") {
      const db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
      try { db.exec(change === "target-unprojected" ? "CREATE TABLE custom_history(value TEXT); INSERT INTO custom_history VALUES ('original')"
        : "DROP INDEX IF EXISTS idx_run_events_run_id"); }
      finally { db.close(); }
    }
    const { source, target } = retiredWorktree(f);
    const { plan, apply, manifest, output } = fixture("first", f);
    const original = readFileSync(source), planned = plan();
    expect(planned.code, planned.err).toBe(0);
    const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, []);
    const targetFile = files.find(file => file.inventory.file.path === target)!;
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
    upgradeLocal([targetFile], HUB);
    const global = join(f.sources[1].globalRoot, "spider.db"), beforeGlobal = readFileSync(global);
    if (change === "source") appendFileSync(source, "changed");
    if (change === "source-fence") {
      const db = openDb(source, { fileMustExist: true });
      try { db.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").run(); }
      finally { db.close(); }
    }
    if (change === "source-inode" || change === "target-inode") {
      const path = change === "source-inode" ? source : target, bytes = readFileSync(path);
      renameSync(path, `${path}.old`); writeFileSync(path, bytes);
    }
    if (change === "target") appendFileSync(target, "changed");
    if (["target-proof", "target-unprojected", "target-change-history", "target-cursor", "target-new-table", "target-trigger", "target-index", "target-extra-proof", "target-fts", "target-ledger-schema", "target-ledger-index", "target-expected-index"].includes(change)) {
      const db = openDb(target, { fileMustExist: true });
      try {
        if (change === "target-proof") db.prepare("UPDATE roam_ledger_upgrade SET proof='{}' WHERE k=?").run('["store"]');
        if (change === "target-unprojected") db.exec("UPDATE custom_history SET value='changed'");
        if (change === "target-change-history") expect(db.prepare("UPDATE roam_changes SET body_json='{}' WHERE seq=(SELECT min(seq) FROM roam_changes)").run().changes).toBe(1);
        if (change === "target-cursor") expect(db.prepare("UPDATE roam_cursors SET last_seq=last_seq+1 WHERE peer_machine='' AND peer_stream LIKE 'spider-local:context-cutover-source:%'").run().changes).toBe(1);
        if (change === "target-new-table") db.exec("CREATE TABLE unrelated_after_upgrade(value TEXT)");
        if (change === "target-trigger") db.exec("CREATE TRIGGER unproved_trigger AFTER UPDATE ON sessions BEGIN SELECT 1; END");
        if (change === "target-index") db.exec("CREATE INDEX unproved_index ON sessions(name)");
        if (change === "target-extra-proof") db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)").run('["rogue"]', '{}');
        if (change === "target-fts") db.exec("INSERT INTO ledger_status_fts(headline) VALUES ('unproved')");
        if (change === "target-ledger-schema") db.exec("ALTER TABLE ledger_work ADD COLUMN unrelated TEXT");
        if (change === "target-ledger-index") db.exec("CREATE UNIQUE INDEX unproved_ledger_index ON ledger_work(goal)");
        if (change === "target-expected-index") db.exec("DROP INDEX idx_run_events_run_id; CREATE INDEX idx_run_events_run_id ON run_events(id,run_id)");
      } finally { db.close(); }
    }
    if (change === "backup") {
      const directory = join(f.sources[1].globalRoot, "roam", "backups");
      const prefix = `worktree-${createHash("sha256").update(target).digest("hex")}-v14`;
      const backup = readdirSync(directory).find(name => name.startsWith(prefix) && name.endsWith(".db"))!;
      appendFileSync(join(directory, backup), "changed");
    }
    if (change === "third-stream") {
      const third = join(f.sources[1].globalRoot, "roam", "stores", ".cutover-staged-third.db");
      copyFileSync(source, third);
      const db = openDb(third, { fileMustExist: true });
      try { db.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run("33333333-3333-4333-8333-333333333333"); }
      finally { db.close(); }
    }
    const result = apply(planned.out);
    if (change === "none") {
      expect(result.code, result.err).toBe(0);
      expect(readFileSync(source).equals(original)).toBe(true);
      const db = openDb(global, { fileMustExist: true });
      try { expect(db.pragma("user_version")).toBe(15); } finally { db.close(); }
    } else {
      expect(result.code).not.toBe(0);
      expect(readFileSync(global).equals(beforeGlobal)).toBe(true);
    }
  },
);

function atBackupPublication(effect: (path: string) => void) {
  const original = nodeFs.linkSync;
  const spy = vi.spyOn(nodeFs, "linkSync").mockImplementation((source, target) => {
    original(source, target);
    if (typeof target === "string" && target.includes("/backups/") && target.endsWith(".db.json")) effect(target);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
}

it("resumes the same CLI apply after a later backup fails following the first commit", () => {
  const f = roamingInput("first"), { source, target, repo } = retiredWorktree(f, false);
  const { plan, apply, manifest, output } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
    .filter(file => file.machine === BOX);
  const targetIndex = files.findIndex(file => [target, repo.target].includes(file.inventory.file.path));
  expect(targetIndex).toBeGreaterThanOrEqual(0);
  expect(targetIndex).toBeLessThan(files.length - 1);
  const before = readFileSync(source), publications: string[] = [];
  const link = nodeFs.linkSync, open = nodeFs.openSync;
  const links = vi.spyOn(nodeFs, "linkSync").mockImplementation((from, to) => {
    link(from, to);
    if (typeof to === "string" && to.includes("/backups/") && to.endsWith(".db.json")) publications.push(to);
  });
  let interrupted = false, finalPublicationValidated = false;
  const opens = vi.spyOn(nodeFs, "openSync").mockImplementation((path, flags, mode) => {
    if (publications.length === files.length && path === publications.at(-1) && !finalPublicationValidated) {
      finalPublicationValidated = true;
      return open(path, flags, mode);
    }
    if (!interrupted && finalPublicationValidated && path === publications[targetIndex + 1]) {
      interrupted = true;
      throw new Error("simulated interruption after first commit");
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { links.mockRestore(); opens.mockRestore(); syncBuiltinESMExports(); });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  expect(apply(planned.out).code).not.toBe(0);
  expect(interrupted).toBe(true);
  expect(files.map(file => readFileSync(file.inventory.file.path).readUInt32BE(60)))
    .toEqual(files.map((_, index) => index <= targetIndex ? 15 : 14));
  expect(readFileSync(source).equals(before)).toBe(true);
  links.mockRestore(); opens.mockRestore(); syncBuiltinESMExports();
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  expect(files.map(file => readFileSync(file.inventory.file.path).readUInt32BE(60))).toEqual([15, 15, 15]);
  expect(readFileSync(source).equals(before)).toBe(true);
});

it("rechecks a newly committed target backup before committing the next file", () => {
  const f = roamingInput("first"), pair = retiredWorktree(f), { plan, apply, manifest, output } = fixture("first", f);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
    .filter(file => file.machine === BOX);
  const targetIndex = files.findIndex(file => [pair.target, pair.repo.target].includes(file.inventory.file.path));
  expect(targetIndex).toBeGreaterThanOrEqual(0);
  expect(targetIndex).toBeLessThan(files.length - 1);
  const before = readFileSync(pair.source), publications: string[] = [];
  const link = nodeFs.linkSync, open = nodeFs.openSync;
  const links = vi.spyOn(nodeFs, "linkSync").mockImplementation((from, to) => {
    link(from, to);
    if (typeof to === "string" && to.includes("/backups/") && to.endsWith(".db.json")) publications.push(to);
  });
  let originalBackup: Buffer | undefined, backupPath = "", finalPublicationValidated = false;
  const opens = vi.spyOn(nodeFs, "openSync").mockImplementation((path, flags, mode) => {
    if (publications.length === files.length && path === publications.at(-1) && !finalPublicationValidated) {
      finalPublicationValidated = true;
      return open(path, flags, mode);
    }
    if (!originalBackup && finalPublicationValidated && path === publications[targetIndex + 1]) {
      backupPath = publications[targetIndex].slice(0, -5);
      originalBackup = readFileSync(backupPath);
      appendFileSync(backupPath, "changed");
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { links.mockRestore(); opens.mockRestore(); syncBuiltinESMExports(); });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  expect(apply(planned.out).code).not.toBe(0);
  expect(originalBackup).toBeDefined();
  expect(files.map(file => readFileSync(file.inventory.file.path).readUInt32BE(60)))
    .toEqual(files.map((_, index) => index <= targetIndex ? 15 : 14));
  expect(readFileSync(pair.source).equals(before)).toBe(true);
  links.mockRestore(); opens.mockRestore(); syncBuiltinESMExports();
  writeFileSync(backupPath, originalBackup!);
  expect(apply(planned.out).code).toBe(0);
});

it("refuses recovery if a completed target backup changes before remaining commits", () => {
  const f = roamingInput("first"), { source, target } = retiredWorktree(f);
  const { plan, apply, manifest, output } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, []);
  const file = files.find(item => item.inventory.file.path === target)!;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  upgradeLocal([file], HUB);
  const before = readFileSync(source), global = join(f.sources[1].globalRoot, "spider.db"), beforeGlobal = readFileSync(global);
  const directory = join(f.sources[1].globalRoot, "roam", "backups");
  const prefix = `worktree-${createHash("sha256").update(target).digest("hex")}-v14`;
  const backup = join(directory, readdirSync(directory).find(name => name.startsWith(prefix) && name.endsWith(".db"))!);
  let changed = false;
  atBackupPublication(() => {
    if (!changed) { changed = true; appendFileSync(backup, "changed"); }
  });
  expect(apply(planned.out).code).not.toBe(0);
  expect(changed).toBe(true);
  expect(readFileSync(global).equals(beforeGlobal)).toBe(true);
  expect(readFileSync(source).equals(before)).toBe(true);
});

it("refuses before migration if the retained source changes during backup", () => {
  const f = roamingInput("first"), { source, target } = retiredWorktree(f), { plan, apply } = fixture("first", f);
  const planned = plan(), global = join(f.sources[1].globalRoot, "spider.db"), beforeGlobal = readFileSync(global);
  expect(planned.code, planned.err).toBe(0);
  let changed = false;
  atBackupPublication(() => { if (!changed) { changed = true; appendFileSync(source, "changed"); } });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  expect(apply(planned.out).code).not.toBe(0);
  expect(changed).toBe(true);
  expect(readFileSync(global).equals(beforeGlobal)).toBe(true);
  const active = openDb(target, { fileMustExist: true });
  try { expect(active.pragma("user_version")).toBe(14); } finally { active.close(); }
});

it("holds an exclusive fence on each retired source through backup and migration", () => {
  const f = roamingInput("first"), { source, target } = retiredWorktree(f);
  const { plan, apply } = fixture("first", f), before = readFileSync(source), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  let outcome = "not attempted";
  atBackupPublication(() => {
    if (outcome !== "not attempted") return;
    let db: ReturnType<typeof openDb> | undefined;
    try {
      db = openDb(source, { fileMustExist: true, busyTimeoutMs: 0, checkpointOnClose: false });
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE roam_meta SET hlc_count=hlc_count WHERE id=1").run();
      outcome = "writer admitted";
    } catch (error) {
      if (!["SQLITE_BUSY", "SQLITE_LOCKED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      outcome = "blocked";
    } finally {
      if (db?.raw.inTransaction) db.exec("ROLLBACK");
      db?.close();
    }
  });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  expect(outcome).toBe("blocked");
  expect(readFileSync(source).equals(before)).toBe(true);
  const active = openDb(target, { fileMustExist: true });
  try { expect(active.pragma("user_version")).toBe(15); } finally { active.close(); }
});

it("refuses an active backup with changed unprojected history before any migration", () => {
  const f = roamingInput("first"), original = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try { original.exec("CREATE TABLE custom_history(value TEXT); INSERT INTO custom_history VALUES ('original')"); }
  finally { original.close(); }
  const { source, target } = retiredWorktree(f), { plan, apply } = fixture("first", f);
  const planned = plan(), before = readFileSync(source), global = join(f.sources[1].globalRoot, "spider.db");
  const beforeGlobal = readFileSync(global);
  expect(planned.code, planned.err).toBe(0);
  const prefix = `worktree-${createHash("sha256").update(target).digest("hex")}-v14`;
  let changed = false;
  atBackupPublication(manifest => {
    if (changed || !manifest.includes(`/backups/${prefix}`)) return;
    changed = true;
    const path = manifest.slice(0, -5), backup = openSqliteRaw(path, { fileMustExist: true });
    try { backup.exec("UPDATE custom_history SET value='changed'"); } finally { backup.close(); }
    const saved = JSON.parse(readFileSync(manifest, "utf8"));
    saved.sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    writeFileSync(manifest, JSON.stringify(saved));
  });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  expect(apply(planned.out).code).not.toBe(0);
  expect(changed).toBe(true);
  expect(readFileSync(source).equals(before)).toBe(true);
  expect(readFileSync(global).equals(beforeGlobal)).toBe(true);
  const active = openDb(target, { fileMustExist: true });
  try { expect(active.pragma("user_version")).toBe(14); } finally { active.close(); }
});

it("upgrades a cutover copy with gaps in unprojected row identities", () => {
  const f = roamingInput("first"), original = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try { original.exec("CREATE TABLE custom_history(value TEXT); INSERT INTO custom_history VALUES ('first'),('removed'),('last'); DELETE FROM custom_history WHERE value='removed'"); }
  finally { original.close(); }
  const { source, target } = retiredWorktree(f), { plan, apply } = fixture("first", f), before = readFileSync(source), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  expect(readFileSync(source).equals(before)).toBe(true);
  const db = openDb(target, { fileMustExist: true });
  try { expect(db.prepare("SELECT rowid,value FROM custom_history ORDER BY rowid").all()).toEqual([{ rowid: 1, value: "first" }, { rowid: 3, value: "last" }]); }
  finally { db.close(); }
});

it.each(["global", "repo", "both", "repo-old", "repo-old-content", "repo-empty", "repo-empty-counter", "repo-empty-generation", "repo-conversation", "repo-counter", "repo-generation", "repo-schema"] as const)("resumes after the %s retired-copy targets commit first", completed => {
  const f = roamingInput("first");
  if (completed.startsWith("repo-")) {
    const db = openDb(f.sources[1].repos[0].path, { fileMustExist: true });
    try { db.exec(`DROP TABLE IF EXISTS conversation_fts; DROP TABLE IF EXISTS conversation_progress;
      DROP TABLE IF EXISTS conversation_lease; DROP TABLE IF EXISTS conversation_messages;
      DROP TABLE IF EXISTS conversation_sessions; DROP TABLE IF EXISTS conversation_meta`);
      if (completed.startsWith("repo-empty")) db.exec(`${CONVERSATIONS_SCHEMA} DELETE FROM conversation_meta`);
      if (completed === "repo-old-content") db.exec(`${CONVERSATIONS_SCHEMA}
        INSERT INTO conversation_sessions(session_id,rev,started_at) VALUES ('old',3,'now');
        INSERT INTO conversation_messages(seq,row_key,session_id,entry_at,entry_id,part,kind,text)
          VALUES (5,'key','old','now','entry',0,'user','old message');
        DROP TABLE conversation_fts; DROP TABLE conversation_meta`);
    } finally { db.close(); }
  }
  const pair = retiredWorktree(f);
  const { plan, apply, manifest, output } = fixture("first", f);
  const sourceBytes = [readFileSync(pair.source), readFileSync(pair.repo.source)], planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, []);
  const paths = completed === "global" ? [join(f.sources[1].globalRoot, "spider.db")]
    : completed.startsWith("repo") ? [pair.repo.target] : [pair.target, pair.repo.target];
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  upgradeLocal(files.filter(file => paths.includes(file.inventory.file.path)), HUB);
  if (completed === "repo-conversation" || completed === "repo-counter" || completed === "repo-generation" || completed === "repo-schema" || completed === "repo-empty-counter" || completed === "repo-empty-generation") {
    const db = openDb(pair.repo.target, { fileMustExist: true });
    try {
      if (completed === "repo-conversation") db.exec("INSERT INTO conversation_sessions(session_id,rev,started_at) VALUES ('unproved',1,'now')");
      else if (completed === "repo-counter" || completed === "repo-empty-counter") db.exec("UPDATE conversation_meta SET next_seq=next_seq+1");
      else if (completed === "repo-generation" || completed === "repo-empty-generation") db.exec("UPDATE conversation_meta SET generation='00000000000000000000000000000000'");
      else db.exec("ALTER TABLE conversation_sessions ADD COLUMN unrelated TEXT");
    } finally { db.close(); }
    expect(apply(planned.out).code).not.toBe(0);
    expect(readFileSync(pair.target).readUInt32BE(60)).toBe(14);
    return;
  }
  const result = apply(planned.out);
  expect(result.code, result.err).toBe(0);
  expect(readFileSync(pair.source).equals(sourceBytes[0])).toBe(true);
  expect(readFileSync(pair.repo.source).equals(sourceBytes[1])).toBe(true);
  expect(apply(planned.out).code).toBe(0);
  for (const target of [pair.target, pair.repo.target]) {
    const db = openDb(target, { fileMustExist: true });
    try { expect(db.pragma("user_version")).toBe(15); } finally { db.close(); }
  }
});

async function movedInput(mode: "moved" | "mixed-runs" | "boxMove" | "returned" | "undo-return" | "late" | "lateSession" | "mixed" | "undone" | "revisit" | "revisit-return", problem?: string, adopted = false, legacyEpoch = 1) {
  const f = roamingInput(mode, adopted, legacyEpoch), timestamp = "2026-01-01T00:00:00.000Z", sessionId = "parent";
  if (problem?.startsWith("shared")) {
    const source = f.sources[0], project = source.projects[0].project, common = join(project, ".git");
    const repoFile = join(common, "spider", "repo.db");
    mkdirSync(join(common, "spider"), { recursive: true });
    renameSync(source.repos[0].path, repoFile);
    source.repos[0].path = repoFile;
    const sibling = join(f.root, HUB, "sibling"), siblingFile = join(sibling, ".spider", "project.db");
    mkdirSync(join(sibling, ".spider"), { recursive: true });
    const second = legacyReplica("worktree", HUB);
    second.db.prepare("UPDATE roam_meta SET store_key='worktree:fixture-repo:sibling'").run();
    second.db.close();
    if (problem === "shared-reversed") {
      const originalFile = source.projects[0].path;
      renameSync(originalFile, siblingFile);
      renameSync(join(second.root, "store.db"), originalFile);
      source.projects[0] = { path: siblingFile, project: sibling };
      source.projects.push({ path: originalFile, project });
      f.workFiles[0] = siblingFile;
    } else {
      renameSync(join(second.root, "store.db"), siblingFile);
      source.projects.push({ path: siblingFile, project: sibling });
    }
    const global = openDb(join(source.globalRoot, "spider.db"), { fileMustExist: true });
    try {
      global.prepare("UPDATE projects SET git_common_dir=?,repo_key=? WHERE project_key=?").run(common, "fixture-repo", project);
      global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?,1,1)")
        .run(sibling, sibling, problem === "shared-wrong-common" ? join(sibling, ".git") : common,
          problem === "shared-wrong-pair" ? "other-repo" : "fixture-repo", siblingFile);
    } finally { global.close(); }
  }
  const historyMachine = mode === "boxMove" ? BOX : HUB;
  const placements = f.sources.map(({ machine, globalRoot, projects, repos }, index) => {
    const project = projects[0].project;
    const cwd = index && problem === "outside" ? join(project, "../project-other") :
      mode === "returned" || index && problem === "nested" ? join(project, "subdir") : project;
    mkdirSync(cwd, { recursive: true });
    const dir = index ? join(f.root, machine, "agent", "sessions", "roaming") : join(f.root, "sessions", "project");
    mkdirSync(dir, { recursive: true });
    if (index) f.sources[index].transcriptRoots.push(dir);
    const file = join(dir, index ? "parent.jsonl" : "2026-01-01T00-00-00-000Z_parent.jsonl");
    writeFileSync(file, [JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp, cwd }),
      JSON.stringify({ type: "message", id: "turn", parentId: null, timestamp, message: { role: "user", content: "work", timestamp: 1 } }), ""].join("\n"));
    const stat = statSync(project, { bigint: true });
    const folder = { path: project, dev: String(stat.dev), ino: String(stat.ino) };
    const here = statSync(cwd, { bigint: true });
    const nativeOrigin = index ? null : { machineId: machine, folder: { path: cwd, dev: String(here.dev), ino: String(here.ino) }, file };
    const placement = parsePlacementV1({ version: 1, machineId: machine, sessionId, historyMachine, cwd, file,
      logicalPath: ["project"], nativeOrigin, stores: [WORK_KEY, "repo:fixture-repo"] });
    const global = openDb(join(globalRoot, "spider.db"), { fileMustExist: true });
    try {
      chmodSync(join(globalRoot, "roam"), 0o700);
      writeRoamMachineRole(global, { version: 1, role: index ? "box" : "hub", machineId: machine, hubMachineId: HUB });
      const replica = mode === "boxMove" && machine === HUB;
      if (nativeOrigin && !replica) writeLocal(global, "relocate-native-origin", sessionId, nativeOrigin);
      const saved = index && problem === "placement" ? { ...placement, logicalPath: ["elsewhere"] } : placement;
      writeLocal(global, "relocate-managed", sessionId, replica ? undefined : saved);
      if ((mode === "mixed" || mode === "mixed-runs") && !index) {
        const other = file.replace("_parent.jsonl", "_other.jsonl");
        writeFileSync(other, `${JSON.stringify({ type: "session", version: 3, id: "other", timestamp, cwd })}\n`);
        writeLocal(global, "relocate-managed", "other", { ...placement, sessionId: "other", file: other, nativeOrigin: { machineId: machine, folder, file: other } });
      }
      const links = [projects[0], repos[0]].map(({ path }, i) => {
        const db = openDb(path, { fileMustExist: true }), { dev, ino } = statSync(path, { bigint: true });
        const key = placement.stores[i];
        let streamId: string;
        try {
          if (i) db.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1");
          streamId = String(db.prepare("SELECT stream_id FROM roam_meta").pluck().get());
        } finally { db.close(); }
        linkVerifiedStore(global, { key, machineId: machine, file: path, storage: index ? "private" : "native",
          dev: String(dev), ino: String(ino), streamId });
        return verifyStoreLink(global, key);
      });
      associateFolder(global, { ...folder, worktreeKey: WORK_KEY, repoKey: "repo:fixture-repo",
        ...(!index && problem?.startsWith("shared") ? { gitCommonDir: dirname(dirname(repos[0].path)) } : {}) });
      if (index && (problem?.startsWith("registered") || problem === "realistic")) {
        // linkedProject strips the repo: prefix when writable resolution registers this row.
        const common = problem === "registered-git" ? join(project, ".git") : null;
        global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?,1,1)")
          .run(project, project, common, "fixture-repo", projects[0].path);
      }
      // Close a final writer after read-only link verification to drain WAL sidecars.
      for (const link of links) openDb(link.file, { fileMustExist: true }).close();
      return { placement, links, journal: openJournal(join(globalRoot, "roam", "journal.db")) };
    } finally { global.close(); }
  });
  const journal = createRelocateJournal(placements[0].journal, HUB);
  const moves = ["v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    "v0-cccccccc-cccc-4ccc-8ccc-cccccccccccc", "v0-dddddddd-dddd-4ddd-8ddd-dddddddddddd"];
  const endpoints = mode === "boxMove" ? placements.slice(1) : placements;
  for (const [index, through] of f.departures!.slice(mode === "boxMove" ? 1 : 0).entries()) {
    if (through === undefined || !index && problem === "boundary") continue;
    const from = endpoints[index % 2], to = endpoints[1 - index % 2], epoch = legacyEpoch + index * 2, startedAt = epoch + 1;
    const source = { sessionId, state: "running", machineId: from.placement.machineId, epoch, destination: null,
      updatedAt: (!index && (problem === "initial-zero" || problem === "realistic")) || (index && problem === "later-zero") ? 0 :
        !index && problem === "initial-mismatch" ? 9 : index ? index * 2 : 1, moveId: moves[index - 1] ?? null };
    const startup = (problem === "realistic" || problem?.startsWith("startup")) && from.placement.machineId === HUB;
    const plan = parseContextPlan({ version: 1, moveId: moves[index], source, startedAt,
      sourcePlacement: from.placement, destinationPlacement: to.placement, ...(startup ? { startupRows: 2 } : {}) });
    const moveId = plan.moveId, artifactId = sessionArtifactForMove(moveId);
    const sourceCuts = from.links.map(({ key, machineId, streamId }, i) => ({ key, sender: machineId, streamId, through: i ? 0 : through }));
    if (problem === "beyond head") sourceCuts[0].through += 1000;
    if (problem === "swapped stream") sourceCuts[0].streamId = to.links[0].streamId;
    const session = await inspectSession(from.placement.file, sessionId);
    const transcriptArtifact = await stageArtifact(session.file, "session", DEFAULT_LIMITS, { root: join(f.root, "stage"), artifactId });
    const captured = parseContextCapture({ session: { ...session, artifactId }, transcriptArtifact, sourceCuts }, plan);
    await journal.save(parseCheckpoint({ version: 1, plan, completed: steps.slice(0, 1), captured: null, installed: null,
      terminal: null, result: null, destinationCuts: [] }), problem === "timing" || problem === "realistic" ?
        { step: steps[0], startedAt: 1, endedAt: 2, elapsedMs: 1234.5678 } : undefined);
    for (const endpoint of [from, to]) {
      const localPlan = endpoint === placements[0] ? plan : wireContextPlan(plan);
      endpoint.journal.begin({ id: moveId, machineId: HUB, expectedEpoch: epoch, kind: "relocate-v0", args: json({ plan: localPlan }) });
      endpoint.journal.record(moveId, endpoint === from ? "relocate-context-source" : incomingMoveAction,
        json({ plan: localPlan, links: endpoint.links }));
    }
    if ((mode === "undone" || mode === "undo-return" && index === 1) && problem === "early") {
      const restored = { ...source, epoch: epoch + 2, moveId, updatedAt: startedAt };
      await journal.save(parseCheckpoint({ version: 1, plan, completed: steps.slice(0, 2), captured: null, installed: null,
        terminal: "fixture", result: { disposition: "undone", home: restored, moveId, placement: from.placement, terminal: "fixture" }, destinationCuts: [] }));
      continue;
    }
    if (problem !== "capture") from.journal.record(moveId, "relocate-capture", json({ captured }));
    if (mode === "undone" && problem === "captured-only") {
      const restored = { ...source, epoch: epoch + 2, moveId, updatedAt: startedAt };
      await journal.save(parseCheckpoint({ version: 1, plan, completed: steps.slice(0, 4), captured, installed: null,
        terminal: "fixture", result: { disposition: "undone", home: restored, moveId, placement: from.placement, terminal: "fixture" }, destinationCuts: [] }));
      continue;
    }
    if (problem === "metadata") from.journal.record(moveId, "diagnostic", json({ duration: 0.125 }));
    if (problem === "role") to.journal.record(moveId, "relocate-context-source", json({ plan: wireContextPlan(plan), links: from.links }));
    if (problem === "unmatched") {
      const extra = { ...wireContextPlan(plan), moveId: moves[1] };
      to.journal.begin({ id: extra.moveId, machineId: HUB, expectedEpoch: epoch, kind: "relocate-v0", args: json({ plan: extra }) });
      to.journal.record(extra.moveId, incomingMoveAction, json({ plan: extra, links: to.links }));
    }
    const home = { ...source, machineId: to.placement.machineId, epoch: epoch + 2, moveId, updatedAt: startedAt };
    const note = { timestamp, text: "Arrived", epoch: home.epoch };
    const installed = { placement: to.placement, session: { ...await inspectSession(to.placement.file, sessionId), artifactId: moveId },
      proof: { sessionId, originMachine: historyMachine, ...(startup ? { stores: to.links.map(link => ({ ...link })),
        startupRows: { capture: startupCaptureDigest(captured), digests: ["a".repeat(64), "b".repeat(64)], cuts: sourceCuts } } :
        { stores: to.links.map((link, i) => ({ ...link, cursor: sourceCuts[i] })) }) },
      arrival: { ...note, bytes: arrivalNoteBytes({ ...note, sessionId, moveId, leaf: session.leaf }) } };
    if (problem === "installed stream" || problem === "startup installed stream") installed.proof.stores[0].streamId = from.links[0].streamId;
    const receipt = parseContextInstall(installed, plan, captured, captured.sourceCuts);
    to.journal.record(moveId, transcriptReadyAction, json({ session: installed.session,
      ...(startup ? { capture: startupCaptureDigest(captured), cuts: sourceCuts } : {}) }));
    recordInstalledSession(to.journal, moveId, receipt);
    if (problem === "retry" || problem === "retry-conflict") {
      const retried = structuredClone(receipt);
      if (problem === "retry-conflict") retried.session.sha256 = "f".repeat(64);
      recordInstalledSession(to.journal, moveId, retried);
    }
    const undo = mode === "undone" || mode === "undo-return" && index === 1;
    if (problem !== "finalize" && !undo || problem === "late install") recordFinalizedArrival(to.journal, plan, receipt);
    if (problem === "startup spawn") recordStartupSpawn(to.journal, plan, receipt);
    if (problem === "retry-after" || problem === "late install") recordInstalledSession(to.journal, moveId, receipt);
    const result = { disposition: "relocated", home, moveId, placement: to.placement, terminal: "fixture" };
    const destinationCuts = structuredClone(sourceCuts);
    if (problem === "different cuts") destinationCuts[0].through--;
    const undone = { ...result, disposition: "undone", home: { ...home, machineId: from.placement.machineId }, placement: from.placement };
    await journal.save(parseCheckpoint({ version: 1, plan, completed: problem === "no commit" || undo ? steps.slice(0, 6) : steps,
      captured, installed, terminal: "fixture", result: problem === "incomplete" ? null : problem === "undo" || undo ? undone : result, destinationCuts }));
  }
  if (problem === "metadata") {
    placements[0].journal.begin({ id: "metrics", machineId: HUB, expectedEpoch: null, kind: "metrics", args: {} });
    placements[0].journal.record("metrics", "done", { duration: 0.125 });
  }
  return f;
}

it.each(["direct", "partial", "extra-ledger", "extra-fts"] as const)("applies a retired-copy target with a seeded moved home: %s", async mode => {
  const f = await movedInput("moved"), local = f.sources[1], project = local.projects[0].project;
  const global = openDb(join(local.globalRoot, "spider.db"), { fileMustExist: true });
  const pairs: { source: string; target: string }[] = [];
  try {
    for (const [target, scope] of [[local.projects[0].path, "worktree"], [local.repos[0].path, "repo"]] as const) {
      const source = join(project, ".spider", scope === "worktree" ? "project.db" : "repo.db");
      copyFileSync(target, source);
      const native = lstatSync(source, { bigint: true }), linked = lstatSync(target, { bigint: true });
      const targetDb = openDb(target, { fileMustExist: true });
      const { key, stream } = targetDb.prepare("SELECT store_key AS key,stream_id AS stream FROM roam_meta WHERE id=1").get() as { key: StoreKey; stream: string };
      try { writeLocal(targetDb, "context-cutover-source", key, { source: { key, file: source, machineId: BOX, streamId: stream,
        storage: "native", dev: String(native.dev), ino: String(native.ino) }, sha256: "a".repeat(64) }); }
      finally { targetDb.close(); }
      const sourceDb = openDb(source, { fileMustExist: true });
      try { fenceReplicaForMapping(sourceDb, key, { file: target, device: String(linked.dev), inode: String(linked.ino), clearOnCancel: false }); }
      finally { sourceDb.close(); }
      writeLocal(global, "mapping-redirect", key, target);
      if (scope === "worktree") local.additional.push({ path: source, scope, project });
      else local.repos.push({ path: source, project });
      pairs.push({ source, target });
    }
    global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,?,?,1,1)")
      .run(project, project, "fixture-repo", pairs[0].source);
  } finally { global.close(); }
  for (const pair of pairs) openDb(pair.target, { fileMustExist: true }).close();
  const { plan, apply, manifest, output } = fixture("first", f, undefined, 2, undefined, false, true);
  const before = readFileSync(pairs[0].source), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, []);
  const active = files.find(file => file.inventory.file.path === pairs[0].target)!;
  expect(active.roots.some(root => root.kind === "home")).toBe(true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", local.globalRoot);
  if (mode !== "direct") upgradeLocal([active], HUB);
  if (mode === "extra-ledger" || mode === "extra-fts") {
    const db = openDb(pairs[0].target, { fileMustExist: true });
    try {
      if (mode === "extra-ledger") db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,?,1,2)").run(WORK_KEY, "unrelated");
      else db.exec("DELETE FROM ledger_work_fts WHERE rowid=(SELECT rowid FROM ledger_work LIMIT 1)");
    } finally { db.close(); }
  }
  const result = apply(planned.out);
  if (mode === "extra-ledger" || mode === "extra-fts") {
    expect(result.code).not.toBe(0);
    expect(readFileSync(pairs[0].source).equals(before)).toBe(true);
    return;
  }
  expect(result.code, result.err).toBe(0);
  expect(readFileSync(pairs[0].source).equals(before)).toBe(true);
  const db = openDb(pairs[0].target, { fileMustExist: true });
  try { expect(db.prepare("SELECT goal FROM ledger_work").all()).toEqual([{ goal: "From second home" }]); }
  finally { db.close(); }
});

it("collects a checkpoint saved with fractional elapsed time", async () => {
  const f = await movedInput("returned", "timing"), hub = f.sources[0];
  const content = collectOffline(hub, { cohort: "joined", scratchRoot: f.control });
  const row = content.journal!.tables.roam_operation_actions!.rows.find(action => action.action === "relocate-checkpoint")!;
  expect(JSON.parse(row.result_json as string).timing).toEqual({ step: steps[0], startedAt: 1, endedAt: 2, elapsedMs: 1234.5678 });
  expect(content.errors.filter(error => error.code === "journal-invalid-json")).toEqual([]);
});

it("inspects and confirms a move with fractional checkpoint timing", async () => {
  const f = await movedInput("returned", "timing");
  const { plan, apply } = fixture("first", f, undefined, f.sources.length, undefined, true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it("applies a plan when unrelated agent output appears after collection", async () => {
  const f = await movedInput("returned", "timing"), root = join(f.root, "agent-tmp");
  mkdirSync(root);
  f.sources[0].transcriptRoots.push(root);
  const { plan, apply, parts } = fixture("first", f, undefined, f.sources.length, undefined, true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  writeFileSync(join(root, "capture.jsonl"), '{"t":1713.5,"line":"output"}\n');
  const before = parts.find(part => part.content.machine === f.sources[0].machine)!.content;
  const after = collectOffline(f.sources[0], { cohort: "joined", scratchRoot: f.control });
  expect(after.transcriptDiscovery?.skippedNonSessions).toBe(1);
  expect({ ...after, transcriptDiscovery: before.transcriptDiscovery }).toEqual(before);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it("refuses a plan when a valid transcript body changes after collection", async () => {
  const f = await movedInput("returned", "timing");
  const { plan, apply, global, local } = fixture("first", f, undefined, f.sources.length, undefined, true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const before = readFileSync(global);
  const file = join(f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl");
  appendFileSync(file, `${JSON.stringify({ type: "message", id: "next", parentId: "turn", timestamp: "2026-01-01T00:00:00.000Z", message: {} })}\n`);
  expect(apply(planned.out).code).toBe(1);
  expect(readFileSync(global)).toEqual(before);
  expect(existsSync(join(local.globalRoot, "roam", "backups"))).toBe(false);
});

it("converts a first hub-to-box move and return with deployed journal shapes", async () => {
  const f = await movedInput("returned", "realistic");
  const { plan, apply, parts } = fixture("first", f, undefined, f.sources.length, undefined, false, true);
  const installed = (machine: string, id: string) => {
    const row = parts.find(part => part.content.machine === machine)!.content.journal!.tables.roam_operation_actions!.rows
      .find(row => row.operation_id === id && row.action === "relocate-installed")!;
    return JSON.parse(row.result_json as string).installed.proof;
  };
  const outbound = installed(BOX, "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  const returning = installed(HUB, "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  expect(outbound.startupRows).toMatchObject({ capture: expect.any(String), cuts: expect.any(Array) });
  expect(outbound.stores.every((store: object) => !("cursor" in store))).toBe(true);
  expect(returning.startupRows).toBeUndefined();
  expect(returning.stores.every((store: object) => "cursor" in store)).toBe(true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  for (const source of f.sources) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", source.globalRoot);
    const applied = apply(planned.out);
    expect(applied.code, applied.err).toBe(0);
  }
});

it("accepts finite fractional metadata in journal actions and completed operations", async () => {
  const f = await movedInput("returned", "metadata");
  const { plan, apply } = fixture("first", f);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it.each(["registered", "registered-git"])("accepts the %s private project produced by writable resolution", async problem => {
  const f = await movedInput("returned", problem);
  const { plan, apply } = fixture("first", f, undefined, f.sources.length, undefined, false, true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it("collects a native linked worktree and registered sibling sharing one Git repo", async () => {
  const f = await movedInput("returned", "shared"), source = f.sources[0];
  const content = collectOffline(source, { cohort: "joined", scratchRoot: f.control });
  const repos = content.files.filter(file => file.scope === "repo");
  expect(content.catalog!.tables.projects!.rows).toHaveLength(2);
  expect(content.catalog!.tables.roam_folder_associations!.rows).toHaveLength(1);
  expect(content.files.filter(file => file.scope === "worktree")).toHaveLength(2);
  expect(repos).toHaveLength(1);
  expect(repos[0].path).toBe(source.repos[0].path);
  expect(content.errors).toEqual([]);
  expect(content.files.flatMap(file => file.errors)).toEqual([]);
  const { inspection } = fixture("first", f);
  expect(inspection.verdicts.filter(verdict => verdict.candidate)).toHaveLength(2);
});

it("inspects a linked sibling whose shared repo is declared by the other worktree", async () => {
  const f = await movedInput("returned", "shared-reversed");
  const { inspection, parts } = fixture("first", f);
  const hub = parts.find(part => part.content.machine === HUB)!.content;
  const repo = hub.files.find(file => file.scope === "repo")!;
  expect(repo.project).not.toBe(f.sources[0].projects[0].project);
  expect(inspection.verdicts.filter(verdict => verdict.root === "parent").every(verdict => verdict.candidate)).toBe(true);
});

it.each(["shared-wrong-common", "shared-wrong-pair"])("holds a sibling registration with %s", async problem => {
  const f = await movedInput("returned", problem), source = f.sources[0];
  const content = collectOffline(source, { cohort: "joined", scratchRoot: f.control });
  expect(content.files.some(file => file.errors.length > 0)).toBe(true);
});

it("holds a registered path that is neither native nor linked", async () => {
  const f = await movedInput("returned", "registered-git"), source = f.sources[1];
  const unrelated = join(source.projects[0].project, "unknown.db");
  const db = openDb(join(source.globalRoot, "spider.db"), { fileMustExist: true });
  try { db.prepare("UPDATE projects SET db_path=?").run(unrelated); } finally { db.close(); }
  const content = collectOffline({ ...source, repos: [], additional: [{ scope: "repo", path: source.repos[0].path }] },
    { cohort: "joined", scratchRoot: f.control });
  expect(content.files.find(file => file.path === unrelated)?.errors.map(error => error.code)).toContain("repo-location-unproved");
  expect(content.files.some(file => file.path === join(source.projects[0].project, ".git", "spider", "repo.db"))).toBe(false);
});

it("converts an adopted legacy home that has not moved", () => {
  const f = roamingInput("first", true);
  const { inspection, plan, apply, parts } = fixture("first", f, undefined, 2, undefined, false, false, true);
  const global = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  expect(originalChanges(global).filter(row => row.entity === "session_homes").map(row => [row.body?.state, row.body?.epoch]))
    .toEqual([[null, 1], ["running", 1]]);
  expect(inspection.verdicts.filter(v => v.candidate), JSON.stringify(inspection.verdicts.flatMap(v => v.unresolved))).toHaveLength(2);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  expect(apply(planned.out).code).toBe(0);
});

it("converts an adopted legacy home after its first move with a zero preflight timestamp", async () => {
  const f = await movedInput("moved", "initial-zero", true);
  const { inspection, plan, apply, parts } = fixture("first", f, undefined, 2, undefined, false, false, true);
  const global = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  expect(originalChanges(global).filter(row => row.entity === "session_homes").map(row => [row.body?.state, row.body?.epoch]))
    .toEqual([[null, 1], ["running", 1], ["moving", 2], ["running", 3]]);
  expect(inspection.verdicts.filter(v => v.candidate), JSON.stringify(inspection.verdicts.flatMap(v => v.unresolved))).toHaveLength(2);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  expect(apply(planned.out).code).toBe(0);
});

it("converts a stationary legacy home adopted at epoch seven", () => {
  const f = roamingInput("first", true, 7);
  const { inspection, plan, apply, parts } = fixture("first", f, undefined, 2, undefined, false, false, true);
  const global = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  const chain = originalChanges(global).filter(row => row.entity === "session_homes");
  expect(chain.map(row => [row.body?.state, row.body?.epoch])).toEqual([[null, 7], ["running", 7]]);
  expect(checkHomeChain(chain, HUB, global.stream!, "parent", chain[1].body!).count).toBe(2);
  expect(inspection.verdicts.filter(v => v.candidate), JSON.stringify(inspection.verdicts.flatMap(v => v.unresolved))).toHaveLength(2);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it("converts the first move after adoption at epoch seven", async () => {
  const f = await movedInput("moved", "initial-zero", true, 7);
  const { inspection, plan, apply, parts } = fixture("first", f, undefined, 2, undefined, false, false, true);
  const global = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  const chain = originalChanges(global).filter(row => row.entity === "session_homes");
  expect(chain.map(row => [row.body?.state, row.body?.epoch])).toEqual([[null, 7], ["running", 7], ["moving", 8], ["running", 9]]);
  expect(checkHomeChain(chain, HUB, global.stream!, "parent", chain[3].body!).count).toBe(4);
  expect(inspection.verdicts.filter(v => v.candidate), JSON.stringify(inspection.verdicts.flatMap(v => v.unresolved))).toHaveLength(2);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
  const db = openDb(f.workFiles[1], { fileMustExist: true });
  try { expect(db.prepare("SELECT goal FROM ledger_work").all()).toEqual([{ goal: "From second home" }]); }
  finally { db.close(); }
});

it.each(["epoch", "machine", "initial move ID", "adoption move ID", "out of order", "clock order", "late unmanaged"] as const)("rejects adoption with %s mismatch", async problem => {
  const f = problem === "late unmanaged" ? await movedInput("moved", "initial-zero", true, 7) : roamingInput("first", true, 7);
  const { parts } = fixture("first", f, undefined, 2, undefined, false, false, true);
  const global = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  const chain = originalChanges(global).filter(row => row.entity === "session_homes");
  const live = chain.at(-1)!.body!;
  expect(() => checkHomeChain(chain, HUB, global.stream!, "parent", live)).not.toThrow();
  const changed = structuredClone(chain);
  if (problem === "epoch") changed[1].body!.epoch = 8;
  else if (problem === "machine") changed[1].body!.machine_id = BOX;
  else if (problem === "initial move ID") changed[0].body!.move_id = "move";
  else if (problem === "adoption move ID") changed[1].body!.move_id = "move";
  else if (problem === "out of order") changed[1].seq = changed[0].seq;
  else if (problem === "clock order") changed[1].clock = { ...changed[0].clock };
  else changed[2].body!.state = null;
  expect(() => checkHomeChain(changed, HUB, global.stream!, "parent", live)).toThrow("Invalid original home history");
});

it("rejects a direct running home at epoch seven", () => {
  const { parts } = fixture("first", roamingInput("first", true, 7), undefined, 2, undefined, false, false, true);
  const global = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  const chain = originalChanges(global).filter(row => row.entity === "session_homes");
  expect(() => checkHomeChain(chain, HUB, global.stream!, "parent", chain[1].body!)).not.toThrow();
  expect(() => checkHomeChain(chain.slice(1), HUB, global.stream!, "parent", chain[1].body!))
    .toThrow("Invalid original home history");
});

it("rejects an unmanaged epoch seven without its adoption record", () => {
  const { parts } = fixture("first", roamingInput("first", true, 7), undefined, 2, undefined, false, false, true);
  const global = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  const first = originalChanges(global).filter(row => row.entity === "session_homes").slice(0, 1);
  expect(() => checkHomeChain(first, HUB, global.stream!, "parent", first[0].body!)).toThrow("Invalid original home history");
});

it("holds an adopted move with a mismatched first-home timestamp", async () => {
  const f = await movedInput("moved", "initial-mismatch", true);
  expect(fixture("first", f, "Move cut disagrees with history").plan().code).not.toBe(0);
});

it("rejects a changed unmanaged prefix before proving an adopted move", async () => {
  const { parts } = fixture("first", await movedInput("moved", "initial-zero", true));
  const chain = originalChanges(parts[0].content.files.find(file => file.scope === "global")!.inventory!);
  const stores = parts.map(part => part.content.files.find(file => file.scope === "worktree")!.inventory!);
  chain[0].body!.machine_id = BOX;
  expect(() => proveMovedHistory(HUB, "parent", WORK_KEY, chain, stores, readDepartures(parts.map(p => p.content), new Set())))
    .toThrow("Invalid original home history");
});

it("accepts the zero timestamp saved by first-home preflight", async () => {
  const f = await movedInput("returned", "initial-zero");
  const { plan, apply } = fixture("first", f);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it.each(["later-zero", "initial-mismatch"])("holds a %s home timestamp", async problem => {
  expect(fixture("first", await movedInput("returned", problem), "Move cut disagrees with history").plan().code).not.toBe(0);
});

it("accepts an identical retried install before finalization", async () => {
  const f = await movedInput("returned", "retry");
  const { plan, apply } = fixture("first", f);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it.each(["retry-conflict", "retry-after"])("holds an invalid install sequence: %s", async problem => {
  expect(fixture("first", await movedInput("returned", problem), "Unproved move arrival").plan().code).not.toBe(0);
});

it.each(["moved", "returned", "mixed", "boxMove"] as const)("converts only at the current home after a %s session", async mode => {
  const f = await movedInput(mode), index = mode === "returned" ? 0 : mode === "boxMove" ? 2 : 1;
  const { plan, apply, parts } = fixture("first", f, undefined, mode === "mixed" ? 4 : f.sources.length);
  const participant = parts.find(part => part.content.machine === BOX)!.content.journal!;
  expect(participant.tables.roam_operations!.rows.map(row => row.result_json)).toEqual(mode === "returned" ? [null, null] : [null]);
  if (mode === "boxMove") {
    const replica = parts[0].content.files.find(file => file.scope === "worktree")!.inventory!;
    expect(replica.tables.roam_sessions!.rows).toMatchObject([{ epoch: 1, state: "retired", move_id: null, freeze_seq: null }]);
  }
  const home = parts[index].content.files.find(file => file.scope === "worktree")!.inventory!;
  expect(home.tables.roam_seed_progress!.rows.length).toBeGreaterThan(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[index].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  for (const machine of [index, ...f.sources.map((_, i) => i).filter(i => i !== index)]) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[machine].globalRoot);
    const applied = apply(planned.out);
    expect(applied.code, applied.err).toBe(0);
    const db = openDb(f.workFiles[machine], { fileMustExist: true });
    try {
      expect(db.pragma("user_version")).toBe(15);
      const goals = db.prepare("SELECT session_id,goal,display_number FROM ledger_work").all();
      expect(goals).toEqual(machine === index ? [{ session_id: "parent", goal: "From second home", display_number: 1 }] :
        mode === "mixed" ? [{ session_id: "other", goal: "Separate task", display_number: 1 }] : []);
    } finally { db.close(); }
  }
});

it.each([
  ["late", "Write outside frozen move interval"], ["lateSession", "Write outside frozen move interval"],
  ["boundary", "Missing move checkpoint"], ["capture", "Missing or conflicting source capture"],
  ["freeze", "Conflicting frozen membership"],
  ["different cuts", "Conflicting move checkpoint"], ["beyond head", "Move cut disagrees with history"],
  ["swapped stream", "Unbound participant store"], ["installed stream", "Unproved move arrival"],
  ["no commit", "Conflicting move checkpoint"], ["undo", "Conflicting undo checkpoint"], ["placement", "Move placement disagrees"],
  ["unmatched", "Hub move record missing or pruned"], ["role", "Conflicting move participant role"],
  ["finalize", "Unproved move arrival"], ["outside", "Move placement disagrees"],
  ["receipt", "Incomplete move delivery"], ["gap", "Missing legacy stream"],
  ["clock", "Writer clock disagrees"], ["head clock", "Writer clock disagrees"],
] as const)("holds a moved session with a %s problem", async (problem, reason) => {
  const f = await movedInput(problem === "late" || problem === "lateSession" ? problem : problem === "boundary" ? "returned" : "moved", problem);
  if (problem === "freeze") {
    const db = openDb(f.workFiles[0], { fileMustExist: true });
    try { db.exec("UPDATE roam_sessions SET freeze_seq=2 WHERE session_id='parent'"); } finally { db.close(); }
  }
  if (problem === "clock" || problem === "head clock") {
    const db = openDb(f.workFiles[0], { fileMustExist: true });
    try { db.exec(problem === "clock" ? "UPDATE roam_changes SET hlc_ms=0,hlc_count=0 WHERE seq=2" : "UPDATE roam_meta SET hlc_ms=0,hlc_count=0"); }
    finally { db.close(); }
  }
  if (problem === "gap" || problem === "receipt") {
    const db = openDb(f.workFiles[problem === "gap" ? 0 : 1], { fileMustExist: true });
    try { expect(db.prepare(problem === "gap" ? "DELETE FROM roam_changes WHERE seq=2" : "DELETE FROM roam_receipts WHERE through_seq=3").run().changes).toBe(1); }
    finally { db.close(); }
  }
  const input = fixture("first", f, reason);
  if (problem === "unmatched") expect(input.inspection.verdicts.filter(v => v.root === "parent").every(v => v.reasons.length === 0)).toBe(true);
  expect(input.plan().code).not.toBe(0);
  if (["different cuts", "unmatched", "role", "receipt", "gap", "undo"].includes(problem)) {
    const compact = fixture("compact", f, reason);
    expect(compact.plan().code).not.toBe(0);
  }
});

it.each(["digest", "result"] as const)("rejects a hub %s inconsistent with the checkpoint", async problem => {
  const f = await movedInput("moved");
  const input = fixture("first", f, problem === "digest" ? "Unbound move operation" : "Incomplete move journal", 0, (_, hub) => {
    const tables = hub.journal!.tables, operation = tables.roam_operations!.rows[0];
    const actions = tables.roam_operation_actions!.rows;
    if (problem === "digest") {
      const { plan } = JSON.parse(String(actions.find(row => row.action === "relocate-context-source")!.result_json));
      operation.digest = evidenceDigest({ machineId: HUB, kind: "relocate-v0", expectedEpoch: 1, args: { plan: { ...plan, startedAt: 99 } } });
    } else {
      const value = JSON.parse(String(operation.result_json));
      value.result.terminal = "different";
      operation.result_json = actions.find(row => row.action === "done")!.result_json = JSON.stringify(value);
    }
  });
  expect(input.plan().code).not.toBe(0);
});

function pruneHubMove(hub: ReturnType<typeof collectOffline>, id: string) {
  for (const table of ["roam_operations", "roam_operation_actions"]) {
    const rows = hub.journal!.tables[table]!.rows;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].operation_id === id) {
      rows.splice(i, 1);
      const summary = hub.journal!.projection;
      if (summary) (table === "roam_operations" ? summary.operations : summary.actions).total--;
    }
  }
}

it.each([["mixed", "first"], ["mixed-runs", "first"], ["mixed", "compact"], ["mixed-runs", "compact"]] as const)(
  "holds only the root whose hub move record was pruned: %s %s", async (mode, evidence) => {
  const f = await movedInput(mode), id = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const { inspection, plan } = fixture(evidence, f, undefined, 0, (_box, hub) => {
    pruneHubMove(hub, id);
  }, false, false, true);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  const other = inspection.verdicts.filter(v => v.root === "other");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.every(v => !v.candidate && v.unresolved.includes("Hub move record missing or pruned"))).toBe(true);
  expect(other.length).toBeGreaterThan(0);
  expect(other.every(v => v.candidate && !v.unresolved.includes("Unmatched participant operation")), JSON.stringify(other)).toBe(true);
  expect(plan().code).not.toBe(0);
});

it.each(["first", "compact"] as const)("does not isolate a pruned root when its live row names another owner: %s", async evidence => {
  const f = await movedInput("mixed-runs"), id = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const { inspection } = fixture(evidence, f, undefined, 0, (_box, hub) => {
    pruneHubMove(hub, id);
    const inventory = hub.files.find(file => file.path === f.workFiles[0])!.inventory!;
    const events = inventory.tables.run_events!;
    if (events.projection) events.projection.owners![0][1] = "other";
    else events.rows[0].session_id = "other";
    const { digest: _digest, ...body } = inventory;
    inventory.digest = evidenceDigest(body);
  }, false, false, true);
  const other = inspection.verdicts.filter(v => v.root === "other");
  expect(other.length).toBeGreaterThan(0);
  expect(other.every(v => !v.candidate)).toBe(true);
});

it.each(["first", "compact"] as const)("holds the cohort when a pruned participant cannot identify its root: %s", async evidence => {
  const f = await movedInput("mixed"), id = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const { inspection } = fixture(evidence, f, undefined, 0, (box, hub) => {
    pruneHubMove(hub, id);
    box.journal!.tables.roam_operation_actions!.rows.find(row => row.operation_id === id && row.action === incomingMoveAction)!.result_json = '{"plan":null}';
  }, false, false, true);
  const other = inspection.verdicts.filter(v => v.root === "other");
  expect(other.length).toBeGreaterThan(0);
  expect(other.every(v => !v.candidate && v.unresolved.includes("Unidentified participant operation"))).toBe(true);
});

it("accepts a participant's own earlier arrival marker on a second visit", async () => {
  const f = await movedInput("revisit"), box = openDb(f.workFiles[1], { fileMustExist: true });
  try { expect(box.prepare("SELECT epoch,state,move_id FROM roam_sessions WHERE session_id='parent'").get()).toEqual({
    epoch: 7, state: "active", move_id: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }); }
  finally { box.close(); }
  const { plan, apply } = fixture("first", f);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  for (const index of [1, 0]) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[index].globalRoot);
    const applied = apply(planned.out);
    expect(applied.code, applied.err).toBe(0);
  }
});

it("accepts the earlier arrival marker after the revisited participant freezes again", async () => {
  const f = await movedInput("revisit-return"), box = openDb(f.workFiles[1], { fileMustExist: true });
  try { expect(box.prepare("SELECT epoch,state,move_id FROM roam_sessions WHERE session_id='parent'").get()).toEqual({
    epoch: 7, state: "frozen", move_id: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }); }
  finally { box.close(); }
  const { plan, apply } = fixture("first", f);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const applied = apply(planned.out);
  expect(applied.code, applied.err).toBe(0);
});

it("rejects an earlier move that was not this participant's arrival", async () => {
  const f = await movedInput("revisit"), box = openDb(f.workFiles[1], { fileMustExist: true });
  try { box.prepare("UPDATE roam_sessions SET move_id=? WHERE session_id='parent'")
    .run("v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"); }
  finally { box.close(); }
  expect(fixture("first", f, "Conflicting active membership").plan().code).not.toBe(0);
});

it("converts after an installed return to the hub is undone back to the box", async () => {
  const f = await movedInput("undo-return"), id = "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const { plan, apply, parts } = fixture("first", f);
  const hubActions = parts[0].content.journal!.tables.roam_operation_actions!.rows.filter(row => row.operation_id === id);
  expect(hubActions.map(row => row.action)).toEqual(expect.arrayContaining(["relocate-checkpoint", incomingMoveAction, "relocate-installed", "done"]));
  const checkpoint = JSON.parse(String(hubActions.filter(row => row.action === "relocate-checkpoint").at(-1)!.result_json)).checkpoint;
  expect(checkpoint).toMatchObject({ plan: { source: { machineId: BOX, epoch: 3 }, destinationPlacement: { machineId: HUB } },
    captured: expect.any(Object), installed: expect.any(Object), result: { disposition: "undone", home: { machineId: BOX, epoch: 5 } } });
  expect(checkpoint.completed).toContain("install-destination");
  expect(checkpoint.completed).not.toContain("commit-home");
  const pending = new Set([canonicalScopedJson([BOX, id])]);
  const departure = readDepartures(parts.map(part => part.content), pending)(HUB, "parent", WORK_KEY, id);
  expect(departure).toMatchObject({ disposition: "undone", destinationMachine: HUB, arrival: { machineId: BOX, epoch: 5 } });
  expect(pending.size).toBe(0);
  const unbound = structuredClone(parts.map(part => part.content));
  const actions = unbound[0].journal!.tables.roam_operation_actions!.rows;
  const incoming = actions.findIndex(row => row.operation_id === id && row.action === incomingMoveAction);
  expect(incoming).toBeGreaterThanOrEqual(0);
  actions.splice(incoming, 1);
  expect(() => readDepartures(unbound, new Set())(HUB, "parent", WORK_KEY, id)).toThrow("Unbound participant plan");
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  for (const index of [1, 0]) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[index].globalRoot);
    const applied = apply(planned.out);
    expect(applied.code, applied.err).toBe(0);
    const db = openDb(f.workFiles[index], { fileMustExist: true });
    try {
      expect(db.prepare("SELECT session_id,goal FROM ledger_work").all()).toEqual(index === 1
        ? [{ session_id: "parent", goal: "After undone return" }] : []);
    } finally { db.close(); }
  }
});

it("holds a return to the hub undone before capture", async () => {
  const f = await movedInput("undo-return", "early"), id = "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const { inspection, plan, parts } = fixture("first", f, undefined, 0, undefined, false, false, true);
  const actions = parts[0].content.journal!.tables.roam_operation_actions!.rows.filter(row => row.operation_id === id);
  const checkpoints = actions.filter(row => row.action === "relocate-checkpoint").map(row => JSON.parse(String(row.result_json)).checkpoint);
  const checkpoint = checkpoints.find(value => value.result?.disposition === "undone");
  expect(checkpoint).toMatchObject({ captured: null, installed: null, result: { disposition: "undone" } });
  const departure = readDepartures(parts.map(part => part.content), new Set())(HUB, "parent", WORK_KEY, id);
  expect(departure).toMatchObject({ disposition: "undone", destinationMachine: HUB, arrival: { machineId: BOX, epoch: 5 } });
  expect(departure.cut).toBeUndefined();
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected).toHaveLength(2);
  for (const verdict of affected) expect(verdict).toMatchObject({ candidate: false, unresolved: ["Missing undo boundary"] });
  expect(plan().code).not.toBe(0);
});

it("accepts a proven undone move and keeps the original machine as home", async () => {
  const f = await movedInput("undone");
  const { plan, apply, parts } = fixture("first", f);
  const box = parts.find(part => part.content.machine === BOX)!.content.journal!.tables.roam_operations!.rows;
  expect(box).toEqual([expect.objectContaining({ result_json: null, completed_at: null })]);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  for (const source of f.sources) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", source.globalRoot);
    const applied = apply(planned.out);
    expect(applied.code, applied.err).toBe(0);
  }
  const db = openDb(f.workFiles[0], { fileMustExist: true });
  try { expect(db.prepare("SELECT goal FROM ledger_work").all()).toEqual([{ goal: "After undo" }]); }
  finally { db.close(); }
});

it("holds an undone move whose destination cuts differ from the captured cuts", async () => {
  const f = await movedInput("undone", "different cuts");
  const { inspection, plan, parts } = fixture("first", f, undefined, 0, undefined, false, false, true);
  const hub = parts.find(part => part.content.machine === HUB)!.content;
  const checkpoint = JSON.parse(hub.journal!.tables.roam_operation_actions!.rows
    .filter(row => row.action === "relocate-checkpoint").at(-1)!.result_json as string).checkpoint;
  expect(checkpoint.destinationCuts.length).toBeGreaterThan(0);
  expect(checkpoint.destinationCuts).not.toEqual(checkpoint.captured.sourceCuts);
  for (const [index, cut] of checkpoint.destinationCuts.entries()) {
    const cursor = checkpoint.installed.proof.stores[index].cursor;
    expect(cursor).toMatchObject({ key: cut.key, sender: cut.sender, streamId: cut.streamId });
    expect(cursor.through).toBeGreaterThanOrEqual(cut.through);
  }
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.map(v => v.candidate)).not.toContain(true);
  for (const verdict of affected) expect(verdict.unresolved).toContain("Conflicting undo checkpoint");
  expect(plan().code).not.toBe(0);
});

it.each([["cursor", "installed stream"], ["plain startup", "startup installed stream"]] as const)(
  "holds an undone move whose %s installed stores differ from the authorized links", async (kind, problem) => {
  const f = await movedInput("undone", problem);
  const { inspection, plan, parts } = fixture("first", f, undefined, 0, undefined, false, false, true);
  const hub = parts.find(part => part.content.machine === HUB)!.content;
  const box = parts.find(part => part.content.machine === BOX)!.content;
  const checkpoint = JSON.parse(hub.journal!.tables.roam_operation_actions!.rows
    .filter(row => row.action === "relocate-checkpoint").at(-1)!.result_json as string).checkpoint;
  const rows = box.journal!.tables.roam_operation_actions!.rows;
  const installed = JSON.parse(rows.find(row => row.action === "relocate-installed")!.result_json as string).installed;
  const links = JSON.parse(rows.find(row => row.action === incomingMoveAction)!.result_json as string).links;
  expect(installed).toEqual(checkpoint.installed);
  expect(installed.proof.stores.every((store: object) => "cursor" in store)).toBe(kind === "cursor");
  expect(Boolean(installed.proof.startupRows)).toBe(kind === "plain startup");
  expect(installed.proof.stores[0].streamId).not.toBe(links[0].streamId);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.map(v => v.candidate)).not.toContain(true);
  for (const verdict of affected) expect(verdict.unresolved).toContain("Unproved move arrival");
  expect(plan().code).not.toBe(0);
});

it("holds an undone move with a startup spawn but no finalized arrival", async () => {
  const f = await movedInput("undone", "startup spawn");
  const { inspection, plan, parts } = fixture("first", f, undefined, 0, undefined, false, false, true);
  const box = parts.find(part => part.content.machine === BOX)!.content;
  const rows = box.journal!.tables.roam_operation_actions!.rows;
  expect(rows.filter(row => row.action === "relocate-startup-spawn")).toHaveLength(1);
  expect(rows.filter(row => row.action === "relocate-arrival-finalized")).toHaveLength(0);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.map(v => v.candidate)).not.toContain(true);
  for (const verdict of affected) expect(verdict.unresolved).toContain("Conflicting move participant role");
  expect(plan().code).not.toBe(0);
});

it("accepts an undone startup move with matching plain install links", async () => {
  const f = await movedInput("undone", "startup");
  const { plan, apply, parts } = fixture("first", f);
  const box = parts.find(part => part.content.machine === BOX)!.content;
  const rows = box.journal!.tables.roam_operation_actions!.rows;
  const installed = JSON.parse(rows.find(row => row.action === "relocate-installed")!.result_json as string).installed;
  const links = JSON.parse(rows.find(row => row.action === incomingMoveAction)!.result_json as string).links;
  expect(installed.proof.startupRows).toBeDefined();
  expect(installed.proof.stores).toEqual(links);
  expect(installed.proof.stores.every((store: object) => !("cursor" in store))).toBe(true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  expect(apply(planned.out).code).toBe(0);
});

it("accepts a captured-only undo before destination cuts are pinned", async () => {
  const f = await movedInput("undone", "captured-only");
  const { plan, apply, parts } = fixture("first", f);
  const hub = parts.find(part => part.content.machine === HUB)!.content;
  const checkpoint = JSON.parse(hub.journal!.tables.roam_operation_actions!.rows
    .filter(row => row.action === "relocate-checkpoint").at(-1)!.result_json as string).checkpoint;
  expect(checkpoint.captured.sourceCuts).toHaveLength(2);
  expect(checkpoint.destinationCuts).toEqual([]);
  expect(checkpoint.installed).toBeNull();
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  expect(apply(planned.out).code).toBe(0);
});

it.each([["retry-conflict", "Unproved move arrival"], ["late install", "Conflicting move participant role"]] as const)(
  "holds an undone move with %s", async (problem, reason) => {
  const f = await movedInput("undone", problem);
  const { inspection, plan } = fixture("first", f, undefined, 0, undefined, false, false, true);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.map(v => v.candidate)).not.toContain(true);
  for (const verdict of affected) expect(verdict.unresolved).toContain(reason);
  expect(plan().code).not.toBe(0);
});

it("holds an undo without a recorded frozen boundary", async () => {
  expect(fixture("first", await movedInput("undone", "early"), "Missing undo boundary").plan().code).not.toBe(0);
});

it("holds an undone move with an unbound participant operation", async () => {
  const f = await movedInput("undone");
  const { inspection, plan } = fixture("first", f, undefined, 0, box => {
    box.journal!.tables.roam_operations!.rows[0].digest = "0".repeat(64);
  }, false, false, true);
  expect(inspection.verdicts.filter(v => v.root === "parent").every(v => !v.candidate)).toBe(true);
  expect(plan().code).not.toBe(0);
});

it.each(["role", "missing authorization", "missing install", "missing participant", "finalized"] as const)("holds an undone move with %s evidence", async problem => {
  const f = await movedInput("undone");
  const { inspection, plan } = fixture("first", f, undefined, 0, box => {
    const rows = box.journal!.tables.roam_operation_actions!.rows;
    const incoming = rows.find(row => row.action === incomingMoveAction)!;
    if (problem === "role") incoming.action = "relocate-context-source";
    else if (problem === "missing authorization") rows.splice(rows.indexOf(incoming), 1);
    else if (problem === "missing install") rows.splice(rows.findIndex(row => row.action === "relocate-installed"), 1);
    else if (problem === "missing participant") { rows.length = 0; box.journal!.tables.roam_operations!.rows.length = 0; }
    else rows.push({ operation_id: incoming.operation_id, seq: Math.max(...rows.map(row => Number(row.seq))) + 1,
      action: "relocate-arrival-finalized", result_json: "{}" });
  }, false, false, true);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.every(v => !v.candidate)).toBe(true);
  expect(plan().code).not.toBe(0);
});

it.each(["receiver links", "completed push"] as const)(
  "holds an undo with no destination participant after %s", async evidence => {
    const f = await movedInput("undone", "captured-only");
    const { inspection, plan } = fixture("first", f, undefined, 0, (box, hub) => {
      const boxRows = box.journal!.tables.roam_operation_actions!.rows;
      const incoming = boxRows.find(row => row.action === incomingMoveAction)!;
      const links = JSON.parse(String(incoming.result_json)).links;
      boxRows.length = 0;
      box.journal!.tables.roam_operations!.rows.length = 0;
      const rows = hub.journal!.tables.roam_operation_actions!.rows;
      const last = rows.filter(row => row.action === "relocate-checkpoint").at(-1)!;
      const record = JSON.parse(String(last.result_json));
      if (evidence === "completed push") {
        record.checkpoint.completed = steps.slice(0, 5);
        record.checkpoint.destinationCuts = record.checkpoint.captured.sourceCuts;
        last.result_json = JSON.stringify(record);
      } else {
        const done = rows.find(row => row.action === "done")!;
        rows.push({ ...done, action: "relocate-receiver-links", result_json: JSON.stringify({ links }) });
        done.seq = Number(done.seq) + 1;
      }
    }, false, false, true);
    const affected = inspection.verdicts.filter(v => v.root === "parent");
    expect(affected.length).toBeGreaterThan(0);
    expect(affected.map(v => v.candidate)).not.toContain(true);
    for (const verdict of affected) expect(verdict.unresolved).toContain("Missing move participant");
    expect(plan().code).not.toBe(0);
  });

it.each(["receiver links", "completed push"] as const)(
  "holds an undo with an empty destination operation after %s", async evidence => {
    const f = await movedInput("undone", "captured-only");
    const { inspection, plan } = fixture("first", f, undefined, 0, (box, hub) => {
      const boxRows = box.journal!.tables.roam_operation_actions!.rows;
      const incoming = boxRows.find(row => row.action === incomingMoveAction)!;
      const links = JSON.parse(String(incoming.result_json)).links;
      boxRows.length = 0;
      const rows = hub.journal!.tables.roam_operation_actions!.rows;
      const last = rows.filter(row => row.action === "relocate-checkpoint").at(-1)!;
      const record = JSON.parse(String(last.result_json));
      if (evidence === "completed push") {
        record.checkpoint.completed = steps.slice(0, 5);
        record.checkpoint.destinationCuts = record.checkpoint.captured.sourceCuts;
        last.result_json = JSON.stringify(record);
      } else {
        const done = rows.find(row => row.action === "done")!;
        rows.push({ ...done, action: "relocate-receiver-links", result_json: JSON.stringify({ links }) });
        done.seq = Number(done.seq) + 1;
      }
    }, false, false, true);
    const affected = inspection.verdicts.filter(v => v.root === "parent");
    expect(affected.length).toBeGreaterThan(0);
    expect(affected.map(v => v.candidate)).not.toContain(true);
    for (const verdict of affected) expect(verdict.unresolved).toContain("Unbound participant plan");
    expect(plan().code).not.toBe(0);
  });

it("accepts a captured-only undo before the destination participates", async () => {
  const f = await movedInput("undone", "captured-only");
  const { inspection, plan } = fixture("first", f, undefined, 0, box => {
    box.journal!.tables.roam_operation_actions!.rows.length = 0;
    box.journal!.tables.roam_operations!.rows.length = 0;
  }, false, false, true);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.every(v => v.candidate)).toBe(true);
  expect(plan().code).toBe(0);
});

it("accepts an empty destination operation before destination authorization", async () => {
  const f = await movedInput("undone", "captured-only");
  const { inspection, plan } = fixture("first", f, undefined, 0, box => {
    box.journal!.tables.roam_operation_actions!.rows.length = 0;
  }, false, false, true);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.every(v => v.candidate)).toBe(true);
  expect(plan().code).toBe(0);
});

it("accepts an authorized transcript staged before the destination push completed", async () => {
  const f = await movedInput("undone");
  const { inspection, plan } = fixture("first", f, undefined, 0, (box, hub) => {
    const rows = box.journal!.tables.roam_operation_actions!.rows;
    rows.splice(rows.findIndex(row => row.action === "relocate-installed"), 1);
    const last = hub.journal!.tables.roam_operation_actions!.rows.filter(row => row.action === "relocate-checkpoint").at(-1)!;
    const record = JSON.parse(String(last.result_json));
    record.checkpoint.completed = steps.slice(0, 4);
    record.checkpoint.installed = null;
    last.result_json = JSON.stringify(record);
  }, false, false, true);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.every(v => v.candidate)).toBe(true);
  expect(plan().code).toBe(0);
});

it.each(["transcript", "other action"] as const)(
  "holds an undo with destination %s but no incoming authorization", async action => {
    const f = await movedInput("undone");
    const { inspection, plan } = fixture("first", f, undefined, 0, (box, hub) => {
      const rows = box.journal!.tables.roam_operation_actions!.rows;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].action === incomingMoveAction || rows[i].action === "relocate-installed") rows.splice(i, 1);
      }
      if (action === "other action") rows.find(row => row.action === transcriptReadyAction)!.action = "diagnostic";
      const last = hub.journal!.tables.roam_operation_actions!.rows.filter(row => row.action === "relocate-checkpoint").at(-1)!;
      const record = JSON.parse(String(last.result_json));
      record.checkpoint.completed = steps.slice(0, 4);
      record.checkpoint.installed = null;
      record.checkpoint.destinationCuts = [];
      last.result_json = JSON.stringify(record);
    }, false, false, true);
    const affected = inspection.verdicts.filter(v => v.root === "parent");
    expect(affected.length).toBeGreaterThan(0);
    expect(affected.map(v => v.candidate)).not.toContain(true);
    for (const verdict of affected) expect(verdict.unresolved).toContain("Unbound participant plan");
    expect(plan().code).not.toBe(0);
  });

it.each(["undone", "moved"] as const)(
  "holds a %s move when retained hub receiver links name a different stream", async mode => {
    const f = await movedInput(mode);
    const { inspection, plan } = fixture("first", f, undefined, 0, (box, hub) => {
      const incoming = box.journal!.tables.roam_operation_actions!.rows.find(row => row.action === incomingMoveAction)!;
      const links = JSON.parse(String(incoming.result_json)).links;
      const outgoing = hub.journal!.tables.roam_operation_actions!.rows.find(row => row.action === "relocate-context-source")!;
      links[0].streamId = JSON.parse(String(outgoing.result_json)).links[0].streamId;
      const rows = hub.journal!.tables.roam_operation_actions!.rows;
      const done = rows.find(row => row.action === "done")!;
      rows.push({ ...done, action: "relocate-receiver-links", result_json: JSON.stringify({ links }) });
      done.seq = Number(done.seq) + 1;
    }, false, false, true);
    const affected = inspection.verdicts.filter(v => v.root === "parent");
    expect(affected.length).toBeGreaterThan(0);
    expect(affected.map(v => v.candidate)).not.toContain(true);
    for (const verdict of affected) expect(verdict.unresolved).toContain("Conflicting receiver links");
    expect(plan().code).not.toBe(0);
  });

it.each(["undone", "moved"] as const)(
  "accepts a %s move when retained receiver links match the destination authorization", async mode => {
    const f = await movedInput(mode);
    const { inspection, plan } = fixture("first", f, undefined, 0, (box, hub) => {
      const incoming = box.journal!.tables.roam_operation_actions!.rows.find(row => row.action === incomingMoveAction)!;
      const links = JSON.parse(String(incoming.result_json)).links;
      const rows = hub.journal!.tables.roam_operation_actions!.rows;
      const done = rows.find(row => row.action === "done")!;
      rows.push({ ...done, action: "relocate-receiver-links", result_json: JSON.stringify({ links }) });
      done.seq = Number(done.seq) + 1;
    }, false, false, true);
    const affected = inspection.verdicts.filter(v => v.root === "parent");
    expect(affected.length).toBeGreaterThan(0);
    expect(affected.every(v => v.candidate)).toBe(true);
    expect(plan().code).toBe(0);
  });

it("holds an undo recorded after commit-home", async () => {
  const f = await movedInput("undone");
  const { inspection, plan } = fixture("first", f, undefined, 0, (_box, hub) => {
    const last = hub.journal!.tables.roam_operation_actions!.rows.filter(row => row.action === "relocate-checkpoint").at(-1)!;
    const record = JSON.parse(String(last.result_json));
    record.checkpoint.completed = steps.slice(0, 7);
    last.result_json = JSON.stringify(record);
  }, false, false, true);
  const affected = inspection.verdicts.filter(v => v.root === "parent");
  expect(affected.length).toBeGreaterThan(0);
  expect(affected.map(v => v.candidate)).not.toContain(true);
  for (const verdict of affected) expect(verdict.unresolved).toContain("Conflicting undo checkpoint");
  expect(plan().code).not.toBe(0);
});

it("names an undischarged participant when confirmation refuses an otherwise ready inventory", async () => {
  const f = await movedInput("undone"), extraId = "v0-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const state = fixture("first", f, undefined, 0, box => {
    const operations = box.journal!.tables.roam_operations!.rows;
    const actions = box.journal!.tables.roam_operation_actions!.rows;
    const incoming = actions.find(row => row.action === incomingMoveAction)!;
    const value = JSON.parse(String(incoming.result_json));
    const extra = structuredClone(value.plan);
    extra.moveId = extraId;
    extra.source.sessionId = "absent";
    extra.sourcePlacement.sessionId = "absent";
    extra.destinationPlacement.sessionId = "absent";
    actions.push({ ...incoming, operation_id: extraId, result_json: JSON.stringify({ ...value, plan: extra }) });
    operations.push({ ...operations[0], operation_id: extraId,
      digest: evidenceDigest({ machineId: HUB, expectedEpoch: extra.source.epoch, kind: "relocate-v0", args: { plan: extra } }) });
  }, false, false, true);
  const { inspection, plan, manifest, output } = state;
  const roots = inspection.verdicts.filter(v => v.scope === "worktree");
  expect(roots.length).toBeGreaterThan(0);
  expect(roots.every(v => v.candidate)).toBe(true);
  expect(inspection.impacts.every(impact => impact.status === "candidate" || impact.status === "context")).toBe(true);
  expect(plan().code).not.toBe(0);
  const digest = priorPlan(state), selected = confirmedManifest(manifest, output);
  expect(() => confirmedFiles(selected, selected.cohort, digest, [])).toThrow("Undischarged participant operation");
});

it("rejects a home chain that undoes the move instead of arriving", async () => {
  const { parts } = fixture("first", await movedInput("moved"));
  const chain = originalChanges(parts[0].content.files.find(file => file.scope === "global")!.inventory!);
  const stores = parts.map(part => part.content.files.find(file => file.scope === "worktree")!.inventory!);
  chain[2].body!.machine_id = HUB;
  expect(() => proveMovedHistory(HUB, "parent", WORK_KEY, chain, stores, readDepartures(parts.map(p => p.content), new Set())))
    .toThrow("Unproved move transition");
});

it.each(["running epoch", "session origin", "duplicate sequence"] as const)("rejects a changed %s in move evidence", async problem => {
  const { parts } = fixture("first", await movedInput("returned"));
  const chain = originalChanges(parts[0].content.files.find(file => file.scope === "global")!.inventory!);
  const stores = parts.map(part => part.content.files.find(file => file.scope === "worktree")!.inventory!);
  if (problem === "running epoch") chain[0].body!.epoch = 2;
  if (problem === "session origin") stores[0].tables.sessions!.rows.find(row => row.id === "parent")!.origin_machine = BOX;
  if (problem === "duplicate sequence") {
    const rows = parts[0].content.journal!.tables.roam_operation_actions!.rows.filter(row => row.operation_id === "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    rows[1].seq = rows[0].seq;
  }
  const reason = problem === "running epoch" ? "Unproved running epoch" : problem === "session origin" ? "Moved session origin disagrees" : "Invalid move journal";
  expect(() => proveMovedHistory(HUB, "parent", WORK_KEY, chain, stores, readDepartures(parts.map(part => part.content), new Set()))).toThrow(reason);
});

// Exercise the apply proof independently: neither inspectBundleFile nor a pending-operation
// check can make this assertion pass in place of checkedCut's own departure replay.
it.each(["returned", "timing", "late", "lateSession", "missing reader"] as const)("replays the move interval at confirmation: %s", async mode => {
  const stale = mode === "late" || mode === "lateSession";
  const f = await movedInput(mode === "missing reader" || mode === "timing" ? "returned" : mode);
  const { parts } = fixture("first", f, stale ? "Write outside frozen move interval" : undefined);
  if (mode === "timing") {
    for (const row of parts[0].content.journal!.tables.roam_operation_actions!.rows.filter(row => row.action === "relocate-checkpoint")) {
      row.result_json = JSON.stringify({ ...JSON.parse(row.result_json as string),
        timing: { step: steps[0], startedAt: 1, endedAt: 2, elapsedMs: 1234.5678 } });
    }
  }
  const files = parts.flatMap(({ content }) => content.files.map(file => ({ machine: content.machine,
    globalRoot: content.sources.globalRoot, inventory: file.inventory! })));
  const generation = evidenceDigest(parts.map(part => part.content.configuration)), writers = parts.map(part => part.content.machine);
  const owners = files.filter(f => f.inventory.scope === "worktree").map(({ machine, inventory }) =>
    ({ machine, project: WORK_KEY, instance: inventory.file.instance, session: "parent", root: "parent" }));
  const facts: ReplayedCut = { hub: HUB, release: evidenceDigest("release"), generation, writers, observed: writers,
    limit: 65536, owners, missing: [], operations: [], backup: files.map(f => f.inventory.file.sha256 as ReturnType<typeof evidenceDigest>),
    placements: owners.map(({ machine, root, project }) => ({ machine, root, project, home: HUB, epoch: 5, generation })),
    pins: files.map(({ machine, inventory }) => ({ machine, key: inventory.storeKey!, instance: inventory.file.instance, stream: inventory.stream! })),
    readDeparture: mode === "missing reader" ? undefined : readDepartures(parts.map(p => p.content), new Set()) };
  const confirm = () => checkedCut(files, facts, evidenceDigest(parts), []);
  if (mode === "returned" || mode === "timing") expect(confirm().flatMap(file => file.roots.map(root => root.kind)).sort()).toEqual(["home", "waiting"]);
  else expect(confirm).toThrow(stale ? "Write outside frozen move interval" : "Missing move checkpoint");
});

it.each(["rounded epoch", "rounded cut", "unsafe epoch", "duplicate key"] as const)(
  "rejects %s in move journal proof", async problem => {
    const { parts } = fixture("first", await movedInput("returned"));
    const id = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const rows = parts[0].content.journal!.tables.roam_operation_actions!.rows.filter(row => row.operation_id === id && row.action === "relocate-checkpoint");
    const row = problem === "rounded cut" ? rows.at(-1)! : rows[0];
    const original = row.result_json as string;
    const mutated = problem === "rounded cut" ? original.replace(/"through":(\d+)/, '"through":$1.00000000000000001') :
      problem === "duplicate key" ? original.replace('"checkpoint":', '"checkpoint":null,"\\u0063heckpoint":') :
      original.replace('"epoch":1', problem === "unsafe epoch" ? '"epoch":9007199254740991.1' : '"epoch":1.00000000000000001');
    expect(mutated).not.toBe(original);
    row.result_json = mutated;
    const read = readDepartures(parts.map(part => part.content), new Set());
    expect(() => read(HUB, "parent", WORK_KEY, id)).toThrow(problem === "duplicate key" ? "Duplicate roaming JSON key" : "Invalid roaming integer literal");
  });

it.each([
  ["boxMove", 0, "epoch=2", "Conflicting replica membership"],
  ["boxMove", 0, "epoch=5", "Conflicting replica membership"],
  ["boxMove", 0, "freeze_seq=1", "Conflicting replica membership"],
  ["returned", 1, "move_id='unrelated'", "Conflicting frozen membership"],
  ["moved", 1, "move_id='unrelated'", "Conflicting active membership"],
] as const)("holds %s member %i with %s", async (mode, member, change, reason) => {
  const f = await movedInput(mode), db = openDb(f.workFiles[member], { fileMustExist: true });
  try { expect(db.prepare(`UPDATE roam_sessions SET ${change} WHERE session_id='parent'`).run().changes).toBe(1); }
  finally { db.close(); }
  expect(fixture("first", f, reason).plan().code).not.toBe(0);
});

it("distinguishes malformed move history from missing journal evidence", async () => {
  const { parts } = fixture("first", await movedInput("moved"));
  const reader = readDepartures(parts.map(part => part.content), new Set());
  const chain = originalChanges(parts[0].content.files.find(file => file.scope === "global")!.inventory!);
  expect(() => proveMovedHistory(HUB, "parent", WORK_KEY, chain.slice(0, 2), [], reader)).toThrow("Invalid move history length");
});

it("reports an unsettled moved home without claiming it was an initial home", async () => {
  const f = await movedInput("moved"), db = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
  try { db.prepare("UPDATE session_homes SET state='moving',destination=?,epoch=4,move_id='return',updated_at=4").run(HUB); }
  finally { db.close(); }
  expect(fixture("first", f, "Home is not a settled running epoch").plan().code).not.toBe(0);
});

it("holds the hub until it has recorded its result", async () => {
  const f = await movedInput("moved", "incomplete");
  expect(collectOffline(f.sources[0], { cohort: "joined", scratchRoot: f.control }).errors).toEqual([
    expect.objectContaining({ code: "pending-operation", detail: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
  ]);
});

it("does not defer an unrelated unfinished box operation", async () => {
  const f = await movedInput("moved"), box = f.sources[1];
  openJournal(join(box.globalRoot, "roam", "journal.db")).begin({ id: "other", machineId: HUB, expectedEpoch: 1, kind: "export", args: {} });
  expect(collectOffline(box, { cohort: "joined", scratchRoot: f.control }).errors).toEqual([
    expect.objectContaining({ code: "pending-operation", detail: "other" }),
  ]);
});

it("holds a hub result without its final done action", async () => {
  const f = await movedInput("moved");
  const journal = openDb(join(f.sources[0].globalRoot, "roam", "journal.db"), { fileMustExist: true });
  try { expect(journal.prepare("DELETE FROM roam_operation_actions WHERE action='done'").run().changes).toBe(1); }
  finally { journal.close(); }
  expect(fixture("first", f, "Incomplete move journal").plan().code).not.toBe(0);
});

it.each([
  ["operation", "Unbound move operation"], ["digest", "Unbound move operation"],
  ["incoming", "Unbound participant plan"], ["full plan", "Unbound participant plan"], ["install", "Unproved move arrival"],
  ["hub action", "Conflicting move participant role"],
] as const)("holds a participant with missing or contradictory %s evidence", async (problem, reason) => {
  const f = await movedInput("moved");
  const input = fixture("first", f, reason, 0, (part, hub) => {
    const tables = part.journal!.tables, operations = tables.roam_operations!.rows, actions = tables.roam_operation_actions!.rows;
    switch (problem) {
      case "operation": operations.length = 0; break;
      case "digest": operations[0].digest = "0".repeat(64); break;
      case "incoming": actions.splice(actions.findIndex(row => row.action === incomingMoveAction), 1); break;
      case "full plan": {
        const row = actions.find(row => row.action === incomingMoveAction)!;
        const checkpoint = hub.journal!.tables.roam_operation_actions!.rows.find(row => row.action === "relocate-checkpoint")!;
        row.result_json = JSON.stringify({ ...JSON.parse(row.result_json as string), plan: JSON.parse(checkpoint.result_json as string).checkpoint.plan });
        break;
      }
      case "install": actions.splice(actions.findIndex(row => row.action === "relocate-installed"), 1); break;
      case "hub action": actions.find(row => row.action === transcriptReadyAction)!.action = "done"; break;
    }
  });
  expect(input.plan().code).not.toBe(0);
});

it.each(["machine", "identity", "stream", "pair", "missing", "folder", "key", "storage"] as const)(
  "rejects a changed private %s proof during replay", async problem => {
    const f = await movedInput("moved");
    const input = fixture("first", f, "Unproved private store pair", 0, part => {
      const tables = part.catalog!.tables, folder = tables.roam_folder_associations!.rows[0];
      const links = tables.roam_store_links!.rows, repo = links.find(link => link.store_key === folder.repo_key)!;
      switch (problem) {
        case "machine": repo.machine_id = HUB; break;
        case "identity": repo.ino = "0"; break;
        case "stream": repo.stream_id = HUB; break;
        case "pair": folder.repo_key = "repo:other"; break;
        case "missing": tables.roam_folder_associations!.rows.length = 0; break;
        case "folder": folder.ino = "0"; break;
        case "key": repo.store_key = "repo:other"; break;
        case "storage": repo.storage = "native"; break;
      }
    });
    expect(input.plan().code).not.toBe(0);
  });

it("refuses a placement under a different, more specific folder association", async () => {
  const f = await movedInput("moved", "nested");
  const input = fixture("first", f, "Move placement disagrees", 0, part => {
    const folders = part.catalog!.tables.roam_folder_associations!.rows;
    folders.push({ ...folders[0], path: join(String(folders[0].path), "subdir"), worktree_key: "worktree:fixture-repo:other" });
  });
  expect(input.plan().code).not.toBe(0);
});

it("includes the private repo with no project label in the history proof", async () => {
  const f = await movedInput("moved");
  const input = fixture("first", f, "Incomplete holder evidence", 0, part => {
    const inventory = part.files.find(file => file.scope === "repo")!.inventory!;
    inventory.tables.roam_receipts = null;
    const { digest: _, ...body } = inventory;
    inventory.digest = evidenceDigest(body);
  });
  expect(input.plan().code).not.toBe(0);
});

it.each(["missing upload receipt", "unproved partial download", "missing holder receipt"] as const)(
  "refuses global-only peer evidence with %s", problem => {
    const f = roamingInput(problem === "unproved partial download" ? "globalOnly" : "globalOnlySynced"), third = f.sources[2].machine;
    const hub = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
    const hubStream = hub.prepare("SELECT stream_id FROM roam_meta").pluck().get();
    if (problem === "missing upload receipt") {
      expect(hub.prepare("DELETE FROM roam_receipts WHERE peer_machine=?").run(third).changes).toBeGreaterThan(0);
    }
    hub.close();
    if (problem !== "missing upload receipt") {
      const target = openDb(join(f.sources[problem === "unproved partial download" ? 2 : 1].globalRoot, "spider.db"), { fileMustExist: true });
      try {
        if (problem === "unproved partial download") target.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,1)").run(HUB, hubStream);
        else expect(target.prepare("DELETE FROM roam_receipts WHERE peer_machine=?").run(HUB).changes).toBeGreaterThan(0);
      } finally { target.close(); }
    }
    const state = fixture("first", f, undefined, 2, undefined, false, false, true);
    const { inspection, plan, manifest, output } = state;
    const planned = plan();
    if (problem === "missing holder receipt") {
      expect(planned.code).not.toBe(0);
      const digest = priorPlan(state);
      expect(() => confirmedFiles(confirmedManifest(manifest, output), "joined", digest, [])).toThrow("Incomplete delivery");
    } else {
      const reason = problem === "missing upload receipt" ? "Global peer upload delivery is unproved; sync before upgrade" :
        "Global peer hub-stream delivery is unproved; sync before upgrade";
      for (const file of f.workFiles) expect(inspection.verdicts.find(v => v.file === file)).toMatchObject({ candidate: false, unresolved: [reason] });
      expect(planned.code).not.toBe(0);
    }
  });

it("says when the hub has not received a global-only peer's new rows", () => {
  const f = roamingInput("globalOnlySynced"), third = f.sources[2];
  const peer = openDb(join(third.globalRoot, "spider.db"), { fileMustExist: true });
  try { peer.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','new peer row',1)").run("f".repeat(32)); }
  finally { peer.close(); }
  const { inspection, plan } = fixture("first", f, undefined, 2, undefined, false, false, true);
  for (const file of f.workFiles) expect(inspection.verdicts.find(v => v.file === file)).toMatchObject({
    candidate: false, unresolved: ["Hub has not received the global peer stream; sync before upgrade"],
  });
  expect(plan().code).not.toBe(0);
});

it("does not blame the hub stream when global-only peer history is broken", () => {
  const f = roamingInput("globalOnlySynced");
  const { inspection, plan } = fixture("first", f, undefined, 2, (_box, _hub, third) => {
    const inventory = third.files.find(file => file.scope === "global")!.inventory!;
    inventory.head! += 1;
    const { digest: _, ...body } = inventory;
    inventory.digest = evidenceDigest(body);
  }, false, false, true);
  for (const file of f.workFiles) expect(inspection.verdicts.find(v => v.file === file)).toMatchObject({
    candidate: false, unresolved: ["Global peer delivery is unproved; sync before upgrade"],
  });
  expect(plan().code).not.toBe(0);
});

it("holds an undelivered global-only peer at inspection, planning and confirmation", () => {
  const f = roamingInput("globalOnly");
  const peer = openDb(join(f.sources[2].globalRoot, "spider.db"), { fileMustExist: true });
  const hub = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
  try {
    expect(hub.prepare("SELECT count(*) FROM session_homes WHERE session_id='parent'").pluck().get()).toBe(1);
    expect(peer.prepare("SELECT count(*) FROM session_homes WHERE session_id='parent'").pluck().get()).toBe(0);
    const memory = "SELECT uuid,category,content,created_at FROM global_memory ORDER BY uuid";
    expect(peer.prepare(memory).all()).toEqual(hub.prepare(memory).all());
    expect(peer.prepare(memory).all()).toHaveLength(1);
  } finally { peer.close(); hub.close(); }
  const { inspection, plan, manifest, output } = fixture("first", f, undefined, 2, undefined, false, false, true);
  for (const file of f.workFiles) expect(inspection.verdicts.find(v => v.file === file)).toMatchObject({
    candidate: false, unresolved: ["Global peer has not received the hub stream; sync before upgrade"],
  });
  expect(plan().code).not.toBe(0);
  writeFileSync(output, "{}", { mode: 0o600 });
  expect(() => confirmedManifest(manifest, output)).toThrow("Inventory contains a held file or dependency");
});

it("independently rejects undelivered global-only evidence at confirmation", () => {
  const f = roamingInput("globalOnly");
  const { inspection, manifest, pkg } = fixture("first", f, undefined, 2, undefined, false, false, true);
  const bundle = JSON.parse(readFileSync(manifest, "utf8")) as InventoryBundle;
  const plan = checkedPlan(bundle, releaseDigest(pkg), 65536, []);
  // Model an erroneously permissive inspection to exercise the independent gate.
  const verdicts = inspection.verdicts.map(v => v.scope === "worktree" && v.root ? {
    ...v, classification: "roamed" as const, candidate: true, owner: { machine: HUB, epoch: 1 }, unresolved: [],
  } : v);
  const selected = { version: 1 as const, cohort: bundle.cohort, parts: bundle.parts.map(part => part.content),
    writers: bundle.writers, stores: bundle.stores, holders: bundle.holders, resolutions: plan.resolutions,
    evidence: { bundle, plan, verdicts } };
  expect(() => confirmedFiles(selected, bundle.cohort, evidenceDigest(plan), [])).toThrow("Incomplete delivery");
});

it("holds when a global-only peer has the session home but misses hub memory", () => {
  const f = roamingInput("globalOnlyMemory");
  const peer = openDb(join(f.sources[2].globalRoot, "spider.db"), { fileMustExist: true });
  const hub = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
  try {
    const home = "SELECT * FROM session_homes WHERE session_id='parent'";
    expect(hub.prepare(home).all()).toHaveLength(1);
    expect(peer.prepare(home).all()).toEqual(hub.prepare(home).all());
    expect(hub.prepare("SELECT count(*) FROM global_memory WHERE uuid=?").pluck().get("d".repeat(32))).toBe(1);
    expect(peer.prepare("SELECT count(*) FROM global_memory WHERE uuid=?").pluck().get("d".repeat(32))).toBe(0);
  } finally { peer.close(); hub.close(); }
  const { inspection, plan } = fixture("first", f, undefined, 2, undefined, false, false, true);
  for (const file of f.workFiles) expect(inspection.verdicts.find(v => v.file === file)).toMatchObject({
    candidate: false, unresolved: ["Global peer has not received the hub stream; sync before upgrade"],
  });
  expect(plan().code).not.toBe(0);
});

it("applies a synced global-only peer and proves both sealed prefixes ready", () => {
  const f = roamingInput("globalOnlySynced"), third = f.sources[2];
  const { plan, apply, parts, manifest, output } = fixture("first", f);
  const hubInventory = parts[0].content.files.find(file => file.scope === "global")!.inventory!;
  const peerInventory = parts[2].content.files.find(file => file.scope === "global")!.inventory!;
  const hubCut = { machine: HUB, stream: hubInventory.stream!, through: hubInventory.head! };
  const peerCut = { machine: third.machine, stream: peerInventory.stream!, through: peerInventory.head! };
  expect(hubCut.through).toBeGreaterThan(0);
  expect(peerCut.through).toBeGreaterThan(0);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const confirmed = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, []);
  expect(confirmed.some(file => file.inventory.file.instance === peerInventory.file.instance)).toBe(true);
  const hubApply = apply(planned.out);
  expect(hubApply.code, hubApply.err).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", third.globalRoot);
  const peerApply = apply(planned.out);
  expect(peerApply.code, peerApply.err).toBe(0);
  const hub = openDb(join(f.sources[0].globalRoot, "spider.db"), { fileMustExist: true });
  const peer = openDb(join(third.globalRoot, "spider.db"), { fileMustExist: true });
  try {
    expect(hub.pragma("user_version")).toBe(15);
    expect(peer.pragma("user_version")).toBe(15);
    expect(sealedThrough(hub)).toBe(hubCut.through);
    expect(sealedThrough(peer)).toBe(peerCut.through);
    expect(() => checkSyncDelivery(peer, hubCut)).not.toThrow();
    expect(() => checkSyncDelivery(hub, peerCut)).not.toThrow();
  } finally { hub.close(); peer.close(); }
});

it("converts open work without changing peer memory, its history or local repo memory", () => {
  const { plan, apply, global, local, f } = fixture("memory");
  const snapshot = (schema: number) => {
    const db = openDb(global, { fileMustExist: true }), repo = openDb(local.repos[0].path, { fileMustExist: true });
    try {
      expect([db.pragma("user_version"), repo.pragma("user_version")]).toEqual([schema, schema]);
      return { global: db.prepare("SELECT * FROM global_memory").all(), repo: repo.prepare("SELECT * FROM memory").all(),
        history: db.prepare("SELECT * FROM roam_changes WHERE entity='global_memory'").all(),
        versions: db.prepare("SELECT * FROM roam_versions WHERE entity='global_memory'").all() };
    } finally { db.close(); repo.close(); }
  };
  const before = snapshot(14);
  expect(before).toMatchObject({ global: [{ content: "Shared note" }], repo: [{ content: "Local note", machine_id: HUB }],
    history: [{ origin_machine: BOX }], versions: [{ origin_machine: BOX }] });
  const result = plan();
  expect(result.code, result.err).toBe(0);
  const applied = apply(result.out);
  expect(applied.code, applied.err).toBe(0);
  expect(snapshot(15)).toEqual(before);
  const work = openDb(f.workFiles[0], { fileMustExist: true });
  try { expect(work.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(1); } finally { work.close(); }
});

function repoOnlyPeer(different: "text" | "id" | "extra" | "done" | "uuid" | "missing" | "extra row" | null = null) {
  const input = roamingInput("globalOnlySynced"), peer = input.sources[2];
  const replica = legacyReplica("repo", peer.machine);
  replica.db.prepare("UPDATE roam_meta SET capture_enabled=1").run();
  replica.db.close();
  const storeDir = join(peer.globalRoot, "roam", "stores"), key = "repo:fixture-repo";
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const path = join(storeDir, `${createHash("sha256").update(key).digest("hex")}.db`);
  renameSync(join(replica.root, "store.db"), path);
  peer.additional.push({ scope: "repo", path });
  const paths = [input.sources[0].repos[0].path, input.sources[1].repos[0].path, path];
  for (const [index, repoPath] of paths.entries()) {
    const repo = openDb(repoPath, { fileMustExist: true });
    try {
      repo.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER, note TEXT)`);
      const peer = index === 2;
      repo.prepare("INSERT INTO todos VALUES (?,'parent',7,?,?,?,10,NULL,?)").run(
        peer && different === "id" ? 9 : 7, (peer && different === "uuid" ? "e" : "c").repeat(32),
        peer && different === "text" ? "Different peer" : "Repo original", Number(peer && different === "done"),
        peer && different === "extra" ? "different" : "same");
      if (!peer || different !== "missing") {
        repo.prepare("INSERT INTO todos VALUES (8,'parent',8,?,'Repo done',1,11,12,'same')").run("d".repeat(32));
      }
      if (peer && different === "extra row") {
        repo.prepare("INSERT INTO todos VALUES (9,'parent',9,?,'Extra',0,13,NULL,'same')").run("f".repeat(32));
      }
    } finally { repo.close(); }
  }
  const repo = openDb(path, { fileMustExist: true });
  const streamId = String(repo.prepare("SELECT stream_id FROM roam_meta").pluck().get());
  repo.close();
  const { dev, ino } = statSync(path, { bigint: true });
  const global = openDb(join(peer.globalRoot, "spider.db"), { fileMustExist: true });
  try { linkVerifiedStore(global, { key, machineId: peer.machine, file: path, storage: "private", dev: String(dev), ino: String(ino), streamId }); }
  finally { global.close(); }
  openDb(path, { fileMustExist: true }).close();
  return { input, paths };
}

it("upgrades a repo-only peer only with its owner's committed proof", () => {
  const { input, paths } = repoOnlyPeer();
  expect(input.sources[2].projects).toEqual([]);
  const { f, inspection, plan, apply, run, manifest, output, parts } = fixture("first", input);
  expect(inspection.impacts.find(item => item.file === paths[2])).toMatchObject({ scope: "repo", status: "context" });
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  expect(() => confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])).not.toThrow();
  const withoutProof = apply(planned.out);
  expect(withoutProof.code).not.toBe(0);
  const home = openDb(f.workFiles[0], { fileMustExist: true });
  try {
    expect(home.pragma("user_version"), withoutProof.err).toBe(15);
    expect(home.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all()).toEqual(["B", "Repo original"]);
  }
  finally { home.close(); }
  const proofPath = join(f.control, "repo-only-home.json");
  const exported = run("inspect", "--manifest", manifest, "--plan", output, "--committed-home", f.workFiles[0], "--out", proofPath);
  expect(exported.code, exported.err).toBe(0);
  const proof = JSON.parse(readFileSync(proofPath, "utf8"));
  const peerInventory = parts[2].content.files.find(file => file.path === paths[2])!.inventory!;
  expect(proof[0].root.mapping).toContainEqual(expect.objectContaining({ instance: peerInventory.file.instance,
    id: 7, session: "parent", uuid: "c".repeat(32) }));
  const applyProof = (path: string) => run("apply", "--manifest", manifest, "--plan", output, "--cohort", "joined",
    "--confirm", planned.out, "--home-proof", path);
  expect(applyProof(proofPath).code).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", input.sources[2].globalRoot);
  expect(apply(planned.out).code).not.toBe(0);
  for (const problem of ["row", "stream"] as const) {
    const invalid = structuredClone(proof), path = join(f.control, `repo-only-${problem}.json`);
    if (problem === "row") invalid[0].root.mapping.find((row: { instance: string }) => row.instance === peerInventory.file.instance).uuid = "e".repeat(32);
    else invalid[0].pin.stream = "33333333-3333-4333-8333-333333333333";
    writeFileSync(path, canonicalScopedJson(invalid), { mode: 0o600 });
    expect(applyProof(path).code).not.toBe(0);
  }
  const before = openDb(paths[2], { fileMustExist: true });
  try {
    expect(before.pragma("user_version")).toBe(14);
    expect(before.prepare("SELECT text,done FROM todos ORDER BY id").all()).toEqual([
      { text: "Repo original", done: 0 }, { text: "Repo done", done: 1 },
    ]);
  } finally { before.close(); }
  const applied = applyProof(proofPath);
  expect(applied.code, applied.err).toBe(0);
  expect(applyProof(proofPath).code).toBe(0);
  const peer = openDb(paths[2], { fileMustExist: true });
  try {
    expect(peer.pragma("user_version")).toBe(15);
    expect(peer.prepare("SELECT name FROM sqlite_schema WHERE name IN ('todos','ledger_work')").all()).toEqual([]);
  } finally { peer.close(); }
  const verified = openDb(f.workFiles[0], { fileMustExist: true });
  try { expect(verified.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all()).toEqual(["B", "Repo original"]); }
  finally { verified.close(); }
});

// Model a previously issued plan independently of the CLI planning gate.
function priorPlan(state: ReturnType<typeof fixture>) {
  const bundle = JSON.parse(readFileSync(state.manifest, "utf8")) as InventoryBundle;
  const plan = { ...checkedPlan(bundle, releaseDigest(state.pkg), 65536, []), bundleSha256: state.inspection.sha256 };
  writeFileSync(state.output, canonicalScopedJson(plan), { mode: 0o600 });
  return evidenceDigest(plan);
}

it.each(["text", "id", "extra", "done", "uuid", "missing", "extra row"] as const)("refuses a repo-only peer with different %s", problem => {
  const { input, paths } = repoOnlyPeer(problem);
  const peerBefore = openDb(paths[2], { fileMustExist: true });
  const rows = peerBefore.prepare("SELECT * FROM todos ORDER BY id").all();
  peerBefore.close();
  const state = fixture("first", input), { f, apply, run, manifest, output } = state;
  const digest = priorPlan(state);
  expect(() => confirmedFiles(confirmedManifest(manifest, output), "joined", digest, [])).toThrow(/repo.*(match|original|contribution)/i);
  for (const source of input.sources) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", source.globalRoot);
    expect(apply(digest).code).not.toBe(0);
  }
  const proofPath = join(f.control, "different-home.json");
  vi.stubEnv("SPIDER_GLOBAL_ROOT", input.sources[0].globalRoot);
  expect(run("inspect", "--manifest", manifest, "--plan", output, "--committed-home", f.workFiles[0], "--out", proofPath).code).not.toBe(0);
  expect(existsSync(proofPath)).toBe(false);
  for (const path of [...f.workFiles, ...paths]) {
    const db = openDb(path, { fileMustExist: true });
    try { expect(db.pragma("user_version")).toBe(14); } finally { db.close(); }
  }
  const peer = openDb(paths[2], { fileMustExist: true });
  try { expect(peer.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(rows); } finally { peer.close(); }
});

it.each(["text", "id", "extra", "done", "uuid", "missing", "extra row"] as const)("plan reports unmatched repo-only peer %s before apply", problem => {
  const { input } = repoOnlyPeer(problem);
  const { plan, output } = fixture("first", input);
  const result = plan();
  expect(result.code).not.toBe(0);
  expect(result.err).toMatch(/repo.*(match|original|contribution)/i);
  expect(result.err).not.toBe("Ledger migration request refused.");
  expect(existsSync(output)).toBe(false);
});

it.each(["stream", "store key"] as const)("refuses a repo-only peer whose %s changes after collection", problem => {
  const { input, paths } = repoOnlyPeer();
  const { f, plan, apply, run, manifest, output } = fixture("first", input);
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  expect(apply(planned.out).code).not.toBe(0);
  const proofPath = join(f.control, "identity-home.json");
  const exported = run("inspect", "--manifest", manifest, "--plan", output, "--committed-home", f.workFiles[0], "--out", proofPath);
  expect(exported.code, exported.err).toBe(0);
  const peer = openDb(paths[2], { fileMustExist: true });
  try {
    if (problem === "stream") peer.prepare("UPDATE roam_meta SET stream_id=?").run("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    else peer.prepare("UPDATE roam_meta SET store_key='repo:other'").run();
  } finally { peer.close(); }
  vi.stubEnv("SPIDER_GLOBAL_ROOT", input.sources[2].globalRoot);
  const refused = run("apply", "--manifest", manifest, "--plan", output, "--cohort", "joined",
    "--confirm", planned.out, "--home-proof", proofPath);
  expect(refused.code).not.toBe(0);
  const unchanged = openDb(paths[2], { fileMustExist: true });
  try {
    expect(unchanged.pragma("user_version")).toBe(14);
    expect(unchanged.prepare("SELECT text,done FROM todos ORDER BY id").all()).toEqual([
      { text: "Repo original", done: 0 }, { text: "Repo done", done: 1 },
    ]);
  } finally { unchanged.close(); }
});

it("upgrades a repo todo only after its committed home proof", () => {
  const input = roamingInput("first"), repoPath = input.sources[0].repos[0].path;
  const peerRepoPath = input.sources[1].repos[0].path;
  for (const path of [repoPath, peerRepoPath]) {
    const repo = openDb(path, { fileMustExist: true });
    try {
      repo.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER);
        INSERT INTO todos VALUES (7,'parent',7,'${"c".repeat(32)}','Repo original',0,10,NULL);
        INSERT INTO todos VALUES (8,'parent',8,'${"d".repeat(32)}','Repo done',1,11,12)`);
    } finally { repo.close(); }
  }
  const original = openDb(repoPath, { fileMustExist: true });
  const before = original.prepare("SELECT * FROM todos ORDER BY id").all();
  original.close();
  const { f, inspection, plan, apply, run, manifest, output, parts } = fixture("first", input);
  const impact = inspection.impacts.find(item => item.file === repoPath)!;
  expect(impact).toMatchObject({ scope: "repo", status: "context" });
  expect([...impact.reasons, ...impact.nextEvidence].join(" ")).toMatch(/home.*proof|proof.*home/i);
  expect(inspection.impacts.find(item => item.file === f.workFiles[0])).toMatchObject({ status: "candidate" });
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const refused = apply(planned.out);
  expect(refused.code).not.toBe(0);
  const unchanged = openDb(repoPath, { fileMustExist: true });
  try {
    expect(unchanged.pragma("user_version")).toBe(14);
    expect(unchanged.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(before);
  } finally { unchanged.close(); }
  const committedHome = openDb(f.workFiles[0], { fileMustExist: true });
  try {
    expect(committedHome.pragma("user_version")).toBe(15);
    expect(committedHome.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all()).toEqual(["B", "Repo original"]);
  } finally { committedHome.close(); }
  const homeProof = join(f.control, "repo-home.json");
  const exported = run("inspect", "--manifest", manifest, "--plan", output,
    "--committed-home", f.workFiles[0], "--out", homeProof);
  expect(exported.code, exported.err).toBe(0);
  const proof = JSON.parse(readFileSync(homeProof, "utf8"));
  const homeRepo = parts[0].content.files.find(file => file.path === repoPath)!.inventory!;
  const peerInventory = parts[1].content.files.find(file => file.path === peerRepoPath)!.inventory!;
  expect(homeRepo.storeKey).toBe(peerInventory.storeKey);
  // Each writer has its own stream, and the cohort proof binds both streams.
  expect(homeRepo.stream).not.toBe(peerInventory.stream);
  for (const instance of [homeRepo.file.instance, peerInventory.file.instance]) {
    expect(proof[0].root.mapping).toContainEqual(expect.objectContaining({ instance, id: 7, session: "parent", uuid: "c".repeat(32) }));
  }
  expect(() => verifyRepoDisposition(peerInventory, proof)).not.toThrow();
  const applyProof = (path: string) => run("apply", "--manifest", manifest, "--plan", output, "--cohort", "joined",
    "--confirm", planned.out, "--home-proof", path);
  for (const problem of ["row", "stream"] as const) {
    const invalid = structuredClone(proof), path = join(f.control, `invalid-home-${problem}.json`);
    if (problem === "row") invalid[0].root.mapping.find((row: { id: number }) => row.id === 7).uuid = "e".repeat(32);
    else invalid[0].pin.stream = "33333333-3333-4333-8333-333333333333";
    writeFileSync(path, canonicalScopedJson(invalid), { mode: 0o600 });
    expect(applyProof(path).code).not.toBe(0);
  }
  const stillOriginal = openDb(repoPath, { fileMustExist: true });
  try { expect(stillOriginal.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(before); }
  finally { stillOriginal.close(); }
  const withProof = () => applyProof(homeProof);
  const applied = withProof();
  expect(applied.code, applied.err).toBe(0);
  const home = openDb(f.workFiles[0], { fileMustExist: true });
  const upgraded = openDb(repoPath, { fileMustExist: true });
  try {
    expect(home.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all()).toEqual(["B", "Repo original"]);
    expect(upgraded.pragma("user_version")).toBe(15);
    expect(upgraded.prepare("SELECT name FROM sqlite_schema WHERE name='todos'").get()).toBeUndefined();
  } finally { home.close(); upgraded.close(); }
  const backupDir = join(input.sources[0].globalRoot, "roam", "backups");
  const repoBackups = readdirSync(backupDir).filter(name => name.startsWith("repo-") && name.endsWith(".db"));
  expect(repoBackups.length).toBeGreaterThan(0);
  for (const name of repoBackups) {
    const path = join(backupDir, name), bytes = readFileSync(path);
    const backup = openDbReadOnly(path);
    if (!backup) throw new Error("Missing repo backup");
    try { expect(backup.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(before); }
    finally { backup.close(); }
    expect(readFileSync(path)).toEqual(bytes);
  }
  expect(withProof().code).toBe(0);
  const retried = openDb(f.workFiles[0], { fileMustExist: true });
  try { expect(retried.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all()).toEqual(["B", "Repo original"]); }
  finally { retried.close(); }
  vi.stubEnv("SPIDER_GLOBAL_ROOT", input.sources[1].globalRoot);
  expect(apply(planned.out).code).not.toBe(0);
  const peerBefore = openDb(peerRepoPath, { fileMustExist: true });
  try { expect(peerBefore.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(before); }
  finally { peerBefore.close(); }
  const peerApplied = withProof();
  expect(peerApplied.code, peerApplied.err).toBe(0);
  const peerRepo = openDb(peerRepoPath, { fileMustExist: true });
  const peerWork = openDb(f.workFiles[1], { fileMustExist: true });
  try {
    expect(peerRepo.pragma("user_version")).toBe(15);
    expect(peerRepo.prepare("SELECT name FROM sqlite_schema WHERE name='todos'").get()).toBeUndefined();
    expect(peerWork.prepare("SELECT goal FROM ledger_work").all()).toEqual([]);
  } finally { peerRepo.close(); peerWork.close(); }
});

it("refuses a peer repo todo that differs from the home original", () => {
  const input = roamingInput("first");
  for (const [index, source] of input.sources.entries()) {
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try {
      repo.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER)`);
      repo.prepare("INSERT INTO todos VALUES (7,'parent',7,?,?,0,10,NULL)")
        .run("c".repeat(32), index ? "Different peer" : "Repo original");
    } finally { repo.close(); }
  }
  const state = fixture("first", input), { apply, manifest, output, plan } = state;
  const digest = priorPlan(state);
  expect(() => confirmedFiles(confirmedManifest(manifest, output), "joined", digest, []))
    .toThrow(/repo.*(match|original|contribution)/i);
  expect(apply(digest).code).not.toBe(0);
  expect(plan().code).not.toBe(0);
  for (const [index, source] of input.sources.entries()) {
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try {
      expect(repo.pragma("user_version")).toBe(14);
      expect(repo.prepare("SELECT text FROM todos WHERE id=7").pluck().get()).toBe(index ? "Different peer" : "Repo original");
    } finally { repo.close(); }
  }
});

it.each(["row ID", "extra column"] as const)("does not map a peer repo todo with a different %s", problem => {
  const input = roamingInput("first");
  for (const [index, source] of input.sources.entries()) {
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try {
      repo.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER, note TEXT)`);
      repo.prepare("INSERT INTO todos VALUES (?,'parent',7,?,'Repo original',0,10,NULL,?)")
        .run(index && problem === "row ID" ? 9 : 7, "c".repeat(32), index && problem === "extra column" ? "peer" : "same");
    } finally { repo.close(); }
  }
  const state = fixture("first", input), { f, plan, apply, manifest, output } = state;
  const digest = priorPlan(state);
  expect(() => confirmedFiles(confirmedManifest(manifest, output), "joined", digest, [])).toThrow(/repo.*(match|original|contribution)/i);
  for (const source of input.sources) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", source.globalRoot);
    expect(apply(digest).code).not.toBe(0);
  }
  const planned = plan();
  expect(planned.code).not.toBe(0);
  expect(planned.err).toMatch(/repo.*(match|original|contribution)/i);
  for (const path of f.workFiles) {
    const home = openDb(path, { fileMustExist: true });
    try { expect(home.pragma("user_version")).toBe(14); } finally { home.close(); }
  }
  const repo = openDb(input.sources[1].repos[0].path, { fileMustExist: true });
  try {
    expect(repo.pragma("user_version")).toBe(14);
    expect(repo.prepare("SELECT id,text,note FROM todos").all()).toEqual([{
      id: problem === "row ID" ? 9 : 7, text: "Repo original", note: problem === "extra column" ? "peer" : "same",
    }]);
  } finally { repo.close(); }
});

function peerRepoMissingHomeRow(done: 0 | 1) {
  const input = roamingInput("first");
  for (const [index, source] of input.sources.entries()) {
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try {
      repo.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        uuid TEXT, text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER)`);
      repo.prepare("INSERT INTO todos VALUES (7,'parent',7,?,'Repo original',0,10,NULL)").run("c".repeat(32));
      if (!index) repo.prepare("INSERT INTO todos VALUES (8,'parent',8,?,'Home only',?,11,NULL)").run("d".repeat(32), done);
    } finally { repo.close(); }
  }
  return input;
}

it.each([0, 1] as const)("refuses to plan with an empty owned peer repo and home row done=%s", done => {
  const input = peerRepoMissingHomeRow(done);
  const peer = openDb(input.sources[1].repos[0].path, { fileMustExist: true });
  const home = openDb(input.sources[0].repos[0].path, { fileMustExist: true });
  try { peer.exec("DELETE FROM todos"); home.exec("DELETE FROM todos WHERE id=7"); }
  finally { peer.close(); home.close(); }
  const { plan, output, f } = fixture("first", input);
  const paths = [...f.workFiles, ...input.sources.flatMap(source => [join(source.globalRoot, "spider.db"), source.repos[0].path])];
  const before = paths.map(path => readFileSync(path));
  const result = plan();
  expect(result.code).not.toBe(0);
  expect(result.err).toMatch(/repo.*(match|original|contribution)/i);
  expect(existsSync(output)).toBe(false);
  paths.forEach((path, i) => expect(readFileSync(path).equals(before[i])).toBe(true));
});

it.each([0, 1] as const)("refuses to apply with an empty owned peer repo and home row done=%s", done => {
  const input = peerRepoMissingHomeRow(done);
  const peer = openDb(input.sources[1].repos[0].path, { fileMustExist: true });
  const home = openDb(input.sources[0].repos[0].path, { fileMustExist: true });
  try { peer.exec("DELETE FROM todos"); home.exec("DELETE FROM todos WHERE id=7"); }
  finally { peer.close(); home.close(); }
  const state = fixture("first", input), { f, apply } = state;
  const digest = priorPlan(state);
  const paths = [...f.workFiles, ...input.sources.flatMap(source => [join(source.globalRoot, "spider.db"), source.repos[0].path])];
  const before = paths.map(path => readFileSync(path));
  for (const source of input.sources) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", source.globalRoot);
    const result = apply(digest);
    expect(result.code).not.toBe(0);
    expect(result.err).toMatch(/repo.*(match|original|contribution)/i);
    expect(existsSync(join(source.globalRoot, "roam", "backups"))).toBe(false);
  }
  paths.forEach((path, i) => expect(readFileSync(path).equals(before[i])).toBe(true));
});

it.each([0, 1] as const)("refuses to plan when a locally owned peer repo lacks a home row with done=%s", done => {
  const input = peerRepoMissingHomeRow(done), { plan, output } = fixture("first", input);
  const result = plan();
  expect(result.code).not.toBe(0);
  expect(result.err).toMatch(/repo.*(match|original|contribution)/i);
  expect(existsSync(output)).toBe(false);
});

it.each([0, 1] as const)("refuses to apply when a locally owned peer repo lacks a home row with done=%s", done => {
  const input = peerRepoMissingHomeRow(done), state = fixture("first", input), { f, apply, manifest, output } = state;
  const digest = priorPlan(state);
  const results = input.sources.map(source => {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", source.globalRoot);
    return apply(digest);
  });
  const paths = [...f.workFiles, ...input.sources.flatMap(source => [join(source.globalRoot, "spider.db"), source.repos[0].path])];
  for (const path of paths) {
    const db = openDb(path, { fileMustExist: true });
    try { expect(db.pragma("user_version"), path).toBe(14); } finally { db.close(); }
  }
  for (const [index, source] of input.sources.entries()) {
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try {
      expect(repo.prepare("SELECT id,text,done FROM todos ORDER BY id").all()).toEqual([
        { id: 7, text: "Repo original", done: 0 },
        ...(!index ? [{ id: 8, text: "Home only", done }] : []),
      ]);
    } finally { repo.close(); }
    expect(existsSync(join(source.globalRoot, "roam", "backups"))).toBe(false);
  }
  for (const result of results) {
    expect(result.code).not.toBe(0);
    expect(result.err).toMatch(/repo.*(match|original|contribution)/i);
  }
  expect(() => confirmedFiles(confirmedManifest(manifest, output), "joined", digest, [])).toThrow(/repo.*(match|original|contribution)/i);
});

it("confirms the separate plan, never a bundle digest, and refuses stale fields before backups", () => {
  const { plan, apply, pkg, output, global, local, inspection, run, manifest } = fixture();
  const before = readFileSync(global), result = plan();
  expect(result.code, result.err).toBe(0);
  const saved = JSON.parse(readFileSync(output, "utf8"));
  expect(saved).toMatchObject({ version: 1, bundleSha256: inspection.sha256, releaseDigest: releaseDigest(pkg),
    generation: expect.stringMatching(/^[a-f0-9]{64}$/), hub: HUB, limit: 65536, resolutions: [] });
  expect(result.out).toBe(evidenceDigest(saved));
  expect(plan().code).not.toBe(0);
  expect(apply(inspection.sha256).code).not.toBe(0);
  const disabled = run("resolve", "--manifest", manifest, "--plan", output, "--session", "missing", "--store", WORK_KEY,
    "--root", "parent", "--disposition", "convert", "--home", HUB, "--out", `${output}.override`);
  expect(disabled.code).not.toBe(0);
  expect(disabled.err).toContain("LEDGER_RESOLUTIONS_UNSUPPORTED");
  expect(existsSync(`${output}.override`)).toBe(false);
  for (const patch of [{ hub: BOX }, { generation: evidenceDigest("changed") }, { releaseDigest: evidenceDigest("old") },
      { bundleSha256: evidenceDigest("other") }, { limit: 1 }, { limit: 1_000_000_000 }, { extra: true },
      { resolutions: [{ disposition: "convert", home: HUB, session: "parent", store: WORK_KEY, root: "parent", source: saved.bundleSha256 }] }]) {
    const revised = { ...saved, ...patch };
    writeFileSync(output, canonicalScopedJson(revised));
    expect(apply(result.out).code).not.toBe(0);
    const refused = apply(evidenceDigest(revised));
    expect(refused.code).not.toBe(0);
    if ("resolutions" in patch) expect(refused.err).toContain("LEDGER_RESOLUTIONS_UNSUPPORTED");
    expect(readFileSync(global).equals(before)).toBe(true);
    expect(existsSync(join(local.globalRoot, "roam", "backups"))).toBe(false);
  }
});

it("rechecks every confirmed source, including the transcript body, before the first write", () => {
  const { plan, apply, f, global, local, parts } = fixture();
  const before = readFileSync(global), result = plan();
  expect(result.code, result.err).toBe(0);
  const config = join(local.globalRoot, "roam", "config.json"), header = parts[0].content.headers[0].path;
  const journal = join(local.globalRoot, "roam", "journal.db");
  for (const path of [config, journal, header, f.workFiles[0]]) {
    const bytes = readFileSync(path);
    if (path === header) writeFileSync(path, Buffer.concat([Buffer.from(" "), bytes]));
    else appendFileSync(path, " ");
    expect(apply(result.out).code, path).not.toBe(0);
    writeFileSync(path, bytes);
    renameSync(path, `${path}.absent`);
    expect(apply(result.out).code, path).not.toBe(0);
    renameSync(`${path}.absent`, path);
    expect(readFileSync(global).equals(before)).toBe(true);
    expect(existsSync(join(local.globalRoot, "roam", "backups"))).toBe(false);
  }
  const extra = join(local.globalRoot, "roam", "late");
  writeFileSync(extra, "new");
  expect(apply(result.out).code).not.toBe(0);
  renameSync(extra, join(f.control, "late"));
  const originalHeader = readFileSync(header);
  appendFileSync(header, "trailing body not inventoried\n");
  expect(apply(result.out).code).not.toBe(0);
  expect(readFileSync(global).equals(before)).toBe(true);
  expect(existsSync(join(local.globalRoot, "roam", "backups"))).toBe(false);
  writeFileSync(header, originalHeader);
  const applied = apply(result.out);
  expect(applied.code, applied.err).toBe(0);
  const catalog = openDb(global), store = openDb(f.workFiles[0]);
  try {
    expect(readUpgrade(store)).toMatchObject({ kind: "upgrade", manifest: result.out, backup: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(readRoot(store, WORK_KEY, "parent")).toMatchObject({ kind: "home", value: { count: 1 } });
    expect(readPlan(catalog).holders).toHaveLength(6);
    expect(readBinding(catalog)).toEqual(readBinding(store));
    expect(store.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["B"]);
  } finally { catalog.close(); store.close(); }
  const committed = readFileSync(f.workFiles[0]);
  expect(apply(result.out).code).toBe(0);
  expect(readFileSync(f.workFiles[0]).equals(committed)).toBe(true);
  const directory = join(local.globalRoot, "roam", "backups");
  const backups = readdirSync(directory).filter(name => name.startsWith("worktree-") && name.endsWith(".db"));
  expect(backups).toHaveLength(1);
  const [backup] = backups;
  appendFileSync(join(directory, backup), "changed");
  expect(apply(result.out).code).not.toBe(0);
  expect(readFileSync(f.workFiles[0]).equals(committed)).toBe(true);
});

it("resumes after the global commit with the same plan and records the committed home readback", () => {
  const { plan, apply, global, manifest, output, f, run } = fixture();
  const result = plan();
  expect(result.code).toBe(0);
  const selected = confirmedManifest(manifest, output);
  const files = confirmedFiles(selected, selected.cohort, result.out, []).filter(file => file.machine === HUB);
  const globalFile = files.find(file => file.inventory.scope === "global")!;
  upgradeLocal([globalFile], HUB);
  const before = readFileSync(global);
  const resumed = apply(result.out);
  expect(resumed.code, resumed.err).toBe(0);
  expect(readFileSync(global).equals(before)).toBe(true);
  const homeProof = join(f.control, "committed-home.json");
  const inspect = () => run("inspect", "--manifest", manifest, "--plan", output, "--committed-home", f.workFiles[0], "--out", homeProof);
  expect(inspect().code).toBe(0);
  expect(inspect().code).not.toBe(0);
  const exported = JSON.parse(readFileSync(homeProof, "utf8"));
  expect(exported[0]).toMatchObject({ kind: "roaming", manifest: result.out, pin: { machine: HUB, key: WORK_KEY },
    root: { kind: "home", mapping: [{ session: "parent", uuid: "b".repeat(32) }] } });
  const retry = () => run("apply", "--manifest", manifest, "--plan", output, "--cohort", "joined", "--confirm", result.out,
    "--home-proof", homeProof);
  expect(retry().code).toBe(0);
  exported[0].root.mapping[0].digest = evidenceDigest("different source");
  exported[0].readback = evidenceDigest({ manifest: result.out, pin: exported[0].pin, root: exported[0].root });
  writeFileSync(homeProof, canonicalScopedJson(exported));
  expect(retry().code).not.toBe(0);
  const store = openDb(f.workFiles[0]), catalog = openDb(global);
  try {
    const root = readRoot(store, WORK_KEY, "parent");
    if (root.kind !== "home") throw new Error("Expected a converted home");
    expect(readAck(store, WORK_KEY, HUB)?.entries).toEqual([
      { root: "parent", kind: "verified", result: root.value.result, rows: root.value.rows },
    ]);
    expect(verifyLocalUpgrade(catalog, selected)).toEqual([]);
    store.exec("UPDATE roam_changes SET body_json='{}',wire_json=NULL WHERE entity='ledger_work'");
    expect(verifyLocalUpgrade(catalog, selected)).toContainEqual(expect.objectContaining({ file: f.workFiles[0] }));
  } finally { store.close(); catalog.close(); }
});

it("replays its own native global stamp when an unroamed v14 global already has a key", () => {
  const { db, root } = legacyReplica("global", HUB), path = db.raw.name;
  db.close();
  claimMachineIdentity(root, HUB);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ role: "hub", enabled: false, machineId: HUB,
    hubMachineId: HUB, peers: [], coreUnit: "fixture" }), { mode: 0o600 });
  const observed = inspectLegacyFile(path, "global");
  if (observed.kind !== "present") throw new Error("Missing native global");
  expect(observed.inventory).toMatchObject({ head: 0, storeKey: "global" });
  const files = checkedCut([{ machine: HUB, globalRoot: root, inventory: observed.inventory }], {
    hub: null, release: releaseDigest(temporaryRelease(root)), generation: evidenceDigest("native"), limit: 65536,
    writers: [HUB], observed: [HUB], pins: [], owners: [], missing: [], placements: [], backup: [], operations: [],
  }, evidenceDigest("native manifest"), []);
  upgradeLocal(files, HUB);
  const before = readFileSync(path);
  upgradeLocal(files, HUB);
  expect(readFileSync(path).equals(before)).toBe(true);
  const reopened = openDb(path, { fileMustExist: true });
  try { expect(readUpgrade(reopened)).toMatchObject({ kind: "native", key: "global", cut: null }); }
  finally { reopened.close(); }
});


it("exports a committed home without concatenating the database image", () => {
  const { plan, apply, manifest, output, f, run } = fixture();
  const result = plan();
  expect(result.code, result.err).toBe(0);
  expect(apply(result.out).code).toBe(0);
  const target = f.workFiles[0];
  // Sparse growth models a database above the old capture cap at small scale.
  truncateSync(target, Math.ceil(Math.max(statSync(target).size, 2 * 1024 * 1024) / 4096) * 4096);
  const original = Buffer.concat; let oversizedCapture = false;
  const spy = vi.spyOn(Buffer, "concat").mockImplementation((buffers, length) => {
    const bytes = buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0);
    if (bytes > 256 * 1024) { oversizedCapture = true; throw new Error("Scaled database capture limit"); }
    return original(buffers, length);
  });
  onTestFinished(() => spy.mockRestore());
  const homeProof = join(f.control, "streamed-home.json");
  const inspected = run("inspect", "--manifest", manifest, "--plan", output, "--committed-home", target, "--out", homeProof);
  expect(oversizedCapture).toBe(false);
  expect(inspected.code, inspected.err).toBe(0);
  expect(JSON.parse(readFileSync(homeProof, "utf8"))[0]).toMatchObject({ kind: "roaming", manifest: result.out });
});


it("rejects an unsupported departure ID before looking up journal rows", () => {
  const departure = readDepartures([], new Set());
  expect(() => departure(HUB, "parent", WORK_KEY, "legacy-id")).toThrow(/unsupported.*move/i);
});

it("refuses an incomplete compact part when constructing a confirmed plan", () => {
  const { parts } = fixture();
  const compact = { ...structuredClone(parts[0].content), version: 2 as const };
  const bundle = { version: 1, cohort: "joined", parts: [{ content: compact, sha256: "a".repeat(64) }],
    writers: [], stores: [], holders: [], resolutions: [] } as unknown as InventoryBundle;
  expect(() => checkedPlan(bundle, "b".repeat(64) as ReturnType<typeof evidenceDigest>, 65536, [])).toThrow();
  bundle.parts.push({ content: parts[0].content, sha256: "c".repeat(64) });
  expect(() => checkedPlan(bundle, "b".repeat(64) as ReturnType<typeof evidenceDigest>, 65536, [])).toThrow(/mixed evidence formats/i);
});


it("runs a read-only local preflight bound to the confirmed plan and source part", () => {
  const { plan, global, local, parts, run, manifest, output } = fixture();
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const before = readFileSync(global);
  const preflight = () => run("preflight", "--manifest", manifest, "--plan", output, "--cohort", "joined", "--confirm", planned.out);
  const ready = preflight();
  expect(ready.code, ready.err).toBe(0);
  expect(JSON.parse(ready.out)).toMatchObject({ machine: HUB, planDigest: planned.out,
    partDigest: parts.find(part => part.content.machine === HUB)!.sha256, releaseDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(readFileSync(global)).toEqual(before);
  expect(existsSync(join(local.globalRoot, "roam", "backups"))).toBe(false);
  appendFileSync(join(local.globalRoot, "roam", "journal.db"), "changed");
  expect(preflight().code).not.toBe(0);
  expect(readFileSync(global)).toEqual(before);
  expect(existsSync(join(local.globalRoot, "roam", "backups"))).toBe(false);
});


it("reports a missing journal before applying a plan", () => {
  const { plan, apply, global, local } = fixture();
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const before = readFileSync(global), journal = join(local.globalRoot, "roam", "journal.db");
  renameSync(journal, `${journal}.saved`);
  const result = apply(planned.out);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Journal missing");
  expect(readFileSync(global)).toEqual(before);
});


it("reports a missing journal when it disappears during backup", () => {
  const { plan, apply, global, local } = fixture();
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const before = readFileSync(global), journal = join(local.globalRoot, "roam", "journal.db");
  let moved = false;
  atBackupPublication(() => { if (!moved) { moved = true; renameSync(journal, `${journal}.saved`); } });
  const result = apply(planned.out);
  expect(moved).toBe(true);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Journal missing");
  expect(readFileSync(global)).toEqual(before);
});


it("refuses store commits when the cold journal changes during backup", () => {
  const { plan, apply, global, local, f } = fixture();
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const before = readFileSync(global), journal = join(local.globalRoot, "roam", "journal.db");
  let changed = false;
  atBackupPublication(() => { if (!changed) { changed = true; appendFileSync(journal, "changed"); } });
  expect(apply(planned.out).code).not.toBe(0);
  expect(changed).toBe(true);
  expect(readFileSync(global)).toEqual(before);
  const store = openDb(f.workFiles[0], { fileMustExist: true });
  try { expect(store.pragma("user_version")).toBe(14); } finally { store.close(); }
});


it.each(["returned", "undo-return"] as const)("replays %s move journals identically after projection", async mode => {
  const f = await movedInput(mode);
  const replay = (input: ReturnType<typeof fixture>) => {
    const planned = input.plan();
    expect(planned.code, planned.err).toBe(0);
    const files = confirmedFiles(confirmedManifest(input.manifest, input.output), "joined", planned.out, []);
    // The bundle orders machines by part digest, which changes with the evidence format.
    const byFile = (a: { file: string }, b: { file: string }) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
    const owners = input.inspection.verdicts.map(({ file, root, owner, candidate, unresolved }) =>
      ({ file, root, owner, candidate, unresolved })).sort(byFile);
    const cuts = files.map(({ inventory, machine, roots, dispositions, childRoots }) =>
      ({ file: inventory.file.path, machine, roots, dispositions, childRoots })).sort(byFile);
    return { digest: planned.out, owners, cuts };
  };
  const original = fixture("first", f), expected = replay(original);
  const full = original.parts.map(part => part.content);
  const projected = fixture("compact", f), actual = replay(projected);
  const compact = projected.parts.map(part => part.content);
  expect(actual.owners).toEqual(expected.owners);
  expect(actual.cuts).toEqual(expected.cuts);
  const applied = projected.apply(actual.digest);
  expect(applied.code, applied.err).toBe(0);
  const ids = ["v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"];
  const pendingFor = (input: typeof full) => new Set(input.flatMap(part =>
    (part.journal?.tables.roam_operations?.rows ?? []).filter(row => row.result_json === null)
      .map(row => canonicalScopedJson([part.machine, row.operation_id]))));
  const leftPending = pendingFor(full), rightPending = pendingFor(compact);
  for (const id of ids) {
    const left = readDepartures(full, leftPending)(HUB, "parent", WORK_KEY, id);
    const right = readDepartures(compact, rightPending)(HUB, "parent", WORK_KEY, id);
    expect(right).toEqual(left);
    expect([...rightPending].sort()).toEqual([...leftPending].sort());
  }
  expect(leftPending.size).toBe(0);
  for (const problem of ["wrong kind", "duplicate sequence", "missing done", "changed encoding", "missing receipt"] as const) {
    const breakProof = (input: typeof full) => {
      const hub = input.find(part => part.machine === HUB)!.journal!.tables;
      const box = input.find(part => part.machine === BOX)!.journal!.tables;
      const op = hub.roam_operations!.rows.find(row => row.operation_id === ids[0])!;
      const hubActions = hub.roam_operation_actions!.rows;
      const done = hubActions.find(row => row.operation_id === ids[0] && row.action === "done")!;
      if (problem === "wrong kind") op.kind = "other";
      if (problem === "duplicate sequence") hubActions.push({ ...done });
      if (problem === "missing done") hubActions.splice(hubActions.indexOf(done), 1);
      if (problem === "changed encoding") op.result_json = ` ${op.result_json}`;
      if (problem === "missing receipt") {
        const actions = box.roam_operation_actions!.rows;
        const index = actions.findIndex(row => row.operation_id === ids[0] && row.action === "relocate-arrival-finalized");
        expect(index).toBeGreaterThanOrEqual(0); actions.splice(index, 1);
      }
    };
    const left = structuredClone(full), right = structuredClone(compact);
    breakProof(left); breakProof(right);
    const outcome = (input: typeof full) => {
      try { readDepartures(input, new Set())(HUB, "parent", WORK_KEY, ids[0]); return "accepted"; }
      catch (error) { return error instanceof Error ? error.message : "unknown"; }
    };
    expect(outcome(left)).not.toBe("accepted");
    expect(outcome(right)).toBe(outcome(left));
  }
  // Pruned and unmatched participants remain diagnostic holds in both formats.
  for (const removeHub of [false, true]) {
    const left = structuredClone(full), right = structuredClone(compact);
    for (const input of [left, right]) if (removeHub) {
      input.find(part => part.machine === HUB)!.journal!.tables.roam_operations!.rows = [];
    }
    const pending = new Set([canonicalScopedJson([BOX, ids[0]])]);
    const a = pendingMoveHolds(left, pending), b = pendingMoveHolds(right, pending);
    expect({ unknown: b.unknown, roots: [...b.roots] }).toEqual({ unknown: a.unknown, roots: [...a.roots] });
  }
});


it("resumes a large retired cutover without buffering its pinned backup", () => {
  const f = roamingInput("first"), original = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try { original.exec("CREATE TABLE retained_padding(id INTEGER PRIMARY KEY, body BLOB); INSERT INTO retained_padding VALUES (1, zeroblob(2097152))"); }
  finally { original.close(); }
  const { target } = retiredWorktree(f), { plan, apply, manifest, output } = fixture("first", f), planned = plan();
  expect(planned.code, planned.err).toBe(0);
  const active = confirmedFiles(confirmedManifest(manifest, output), "joined", planned.out, [])
    .find(file => file.inventory.file.path === target)!;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  upgradeLocal([active], HUB);
  const alloc = Buffer.alloc; let oversized = false, oversizedStack = "";
  const spy = vi.spyOn(Buffer, "alloc").mockImplementation(((size: number, ...args: unknown[]) => {
    const stack = size > 256 * 1024 ? new Error().stack ?? "" : "";
    if (stack && !stack.includes("inspectBundleFile") && !stack.includes("readPrivateJson")) {
      oversized = true; oversizedStack = stack; throw new Error("Scaled snapshot memory limit");
    }
    return (alloc as (...values: unknown[]) => Buffer)(size, ...args);
  }) as typeof Buffer.alloc);
  onTestFinished(() => spy.mockRestore());
  const resumed = apply(planned.out);
  expect(oversized, oversizedStack).toBe(false);
  expect(resumed.code, resumed.err).toBe(0);
  const current = openDb(target, { fileMustExist: true });
  try { expect(current.pragma("user_version")).toBe(15); } finally { current.close(); }
});

function compactInput() {
  const f = roamingInput("first"), journal = join(f.sources[0].globalRoot, "roam", "journal.db");
  const db = openSqliteRaw(journal, { fileMustExist: true });
  try {
    db.exec(`INSERT INTO roam_operations(operation_id,machine_id,kind,digest,result_json,completed_at)
      VALUES ('omitted','${HUB}','export','digest','{}',1);
      INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES ('omitted','done','{}')`);
  } finally { db.close(); }
  const work = openDb(f.workFiles[0]);
  try {
    work.exec(`UPDATE roam_meta SET capture_enabled=0;
      INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES ('${"d".repeat(32)}','parent',1,'tool','ordinary');
      UPDATE roam_meta SET capture_enabled=1`);
  } finally { work.close(); }
  return { f, journal };
}

it("upgrades compact evidence on two machines after a backups-only interruption and exports the home", () => {
  const { f } = compactInput();
  const { parts, plan, apply, run, manifest, output } = fixture("compact", f);
  expect(parts.map(part => part.content.version)).toEqual([2, 2]);
  expect(parts[0].content.journal!.projection).toMatchObject({ operations: { omittedComplete: 1 }, actions: { omitted: 1 } });
  const events = parts[0].content.files.find(file => file.path === f.workFiles[0])!.inventory!.tables.run_events!;
  expect(events.rows).toEqual([]);
  expect(events.projection?.total).toBe(1);
  const result = plan();
  expect(result.code, result.err).toBe(0);
  const files = confirmedFiles(confirmedManifest(manifest, output), "joined", result.out, []).filter(file => file.machine === HUB);
  for (const source of f.sources) {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", source.globalRoot);
    const ready = run("preflight", "--manifest", manifest, "--plan", output, "--cohort", "joined", "--confirm", result.out);
    expect(ready.code, ready.err).toBe(0);
  }
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  expect(prepareConfirmedBackups(files, HUB, 2)).toHaveLength(3);
  expect(files.map(file => readFileSync(file.inventory.file.path).readUInt32BE(60))).toEqual([14, 14, 14]);
  const resumed = apply(result.out);
  expect(resumed.code, resumed.err).toBe(0);
  expect(apply(result.out).code).toBe(0);
  const proof = join(f.control, "home.json");
  const exported = run("inspect", "--manifest", manifest, "--plan", output, "--committed-home", f.workFiles[0], "--out", proof);
  expect(exported.code, exported.err).toBe(0);
  expect(JSON.parse(readFileSync(proof, "utf8"))[0].root.mapping).toContainEqual(expect.objectContaining({ session: "parent", uuid: "b".repeat(32) }));
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  const peer = run("apply", "--manifest", manifest, "--plan", output, "--cohort", "joined", "--confirm", result.out, "--home-proof", proof);
  expect(peer.code, peer.err).toBe(0);
  expect(f.workFiles.map(path => readFileSync(path).readUInt32BE(60))).toEqual([15, 15]);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const directory = join(f.sources[0].globalRoot, "roam", "backups");
  const backups = readdirSync(directory).filter(name => name.startsWith("worktree-") && name.endsWith(".db"));
  expect(backups.length).toBeGreaterThan(0);
  for (const name of backups) {
    const backup = openDb(join(directory, name), { fileMustExist: true });
    try {
      backup.exec("UPDATE roam_meta SET capture_enabled=0");
      expect(backup.prepare("UPDATE run_events SET payload='tampered' WHERE payload='ordinary'").run().changes).toBe(1);
      backup.exec("UPDATE roam_meta SET capture_enabled=1");
    } finally { backup.close(); }
  }
  expect(apply(result.out).code).not.toBe(0);
  expect(run("inspect", "--manifest", manifest, "--plan", output, "--committed-home", f.workFiles[0], "--out", `${proof}.changed`).code).not.toBe(0);
});

it.each(["operation", "action", "event"])("rejects an omitted %s mutation after compact planning before any local writes", kind => {
  const { f, journal } = compactInput();
  const { plan, apply, parts } = fixture("compact", f);
  const result = plan();
  expect(result.code, result.err).toBe(0);
  const db = openDb(kind === "event" ? f.workFiles[0] : journal);
  try {
    if (kind === "event") db.exec("UPDATE roam_meta SET capture_enabled=0");
    const sql = kind === "event" ? "UPDATE run_events SET payload='altered' WHERE payload='ordinary'" :
      `UPDATE ${kind === "action" ? "roam_operation_actions" : "roam_operations"} SET result_json='[]' WHERE operation_id='omitted'`;
    expect(db.prepare(sql).run().changes).toBe(1);
    if (kind === "event") db.exec("UPDATE roam_meta SET capture_enabled=1");
  } finally { db.close(); }
  const before = parts.flatMap(part => part.content.files.map(file => [file.path, readFileSync(file.path)] as const));
  expect(apply(result.out).code).not.toBe(0);
  for (const [path, bytes] of before) expect(readFileSync(path).equals(bytes)).toBe(true);
  for (const source of f.sources) expect(existsSync(join(source.globalRoot, "roam", "backups"))).toBe(false);
});

it("refuses a rehashed compact peer projection at its origin before backups", () => {
  const f = roamingInput("first");
  const { plan, run, apply, manifest, output } = fixture("compact", f, undefined, 2, box => {
    const inventory = box.files.find(file => file.path === f.workFiles[1])!.inventory!;
    inventory.tables.run_events!.projection!.allRowsSha256 = "f".repeat(64);
    const { digest: _, ...body } = inventory;
    inventory.digest = evidenceDigest(body);
  });
  const planned = plan();
  expect(planned.code, planned.err).toBe(0);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot);
  expect(run("preflight", "--manifest", manifest, "--plan", output, "--cohort", "joined", "--confirm", planned.out).code).not.toBe(0);
  expect(apply(planned.out).code).not.toBe(0);
  for (const source of f.sources) expect(existsSync(join(source.globalRoot, "roam", "backups"))).toBe(false);
});
