import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import nodeUrl from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import { checkedCut, evidenceDigest, originalChanges, proveMovedHistory, type ReplayedCut } from "@spider/db-core/roam/upgrade-evidence";
import { openDb, writeRoamMachineRole } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { readAck, readBinding, readPlan, readRoot, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { BOX, HUB, roamingInput, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { collectOffline, inspectBundleFile } from "../ledger-upgrade-inventory";
import { readDepartures } from "../ledger-upgrade-moves";
import { confirmedFiles } from "../ledger-upgrade-check";
import { confirmedManifest, releaseDigest, runLedgerUpgradeCli, upgradeLocal, verifyLocalUpgrade } from "../ledger-upgrade";
import { openJournal } from "../journal";
import { stageArtifact } from "../artifacts";
import { DEFAULT_LIMITS } from "../contracts";
import { arrivalNoteBytes, inspectSession } from "../session-file";
import { associateFolder, linkVerifiedStore, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { wireContextPlan } from "../relocate/context-placement";
import { createRelocateJournal, incomingMoveAction, json, parseCheckpoint, parseContextCapture, parseContextInstall, parseContextPlan, parsePlacementV1,
  recordFinalizedArrival, recordInstalledSession, sessionArtifactForMove, steps, transcriptReadyAction } from "../relocate/journal";
import { writeLocal } from "@spider/db-core/roam/local-state";

function temporaryRelease(control: string) {
  const pkg = join(control, "package"), entries = join(pkg, "dist", "roam");
  mkdirSync(entries, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry"); writeFileSync(join(entries, "cli-main.mjs"), "main");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });
  return pkg;
}

function fixture(mode: "first" | "memory" = "first", f = roamingInput(mode), hold?: string, candidates = 2,
  alter?: (box: ReturnType<typeof collectOffline>, hub: ReturnType<typeof collectOffline>) => void) {
  const pkg = temporaryRelease(f.control);
  const cohort = "joined";
  const contents = f.sources.map(source => {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try {
      if (mode === "memory") repo.prepare("INSERT INTO memory(uuid,category,content,created_at,machine_id) VALUES (?,'insight','Local note',2,?)")
        .run((source.machine === HUB ? "d" : "e").repeat(32), source.machine);
      repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1");
    } finally { repo.close(); }
    // A private repo is declared without a project. Only the folder and links pair it to the worktree.
    const listed = f.departures?.some(through => through !== undefined) && source.machine !== HUB ? { ...source, repos: [],
      additional: [{ scope: "repo" as const, path: source.repos[0].path }] } : source;
    const content = collectOffline(listed, { cohort, scratchRoot: f.control });
    expect(content.errors).toEqual([]);
    expect(content.files.flatMap(file => file.errors)).toEqual([]);
    if (listed !== source) {
      expect(content.files.find(file => file.scope === "repo")?.project).toBeNull();
      expect(content.catalog!.tables.projects!.rows).toHaveLength(0);
    }
    return content;
  });
  alter?.(contents[1], contents[0]);
  const parts = contents.map(content => ({ content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") }));
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = [WORK_KEY, "global", "repo:fixture-repo"].map(key => ({ key, parts: parts.map(p => p.sha256) }));
  const bundle = { version: 1, cohort, parts, writers: refs, stores: refs, holders, resolutions: [] };
  const manifest = join(f.control, "bundle.json"), output = join(f.control, "plan.json");
  writeFileSync(manifest, canonicalScopedJson(bundle), { mode: 0o600 });
  const inspection = inspectBundleFile(manifest);
  if (hold) {
    for (const file of f.workFiles) expect(inspection.verdicts.find(v => v.file === file)).toMatchObject({ candidate: false, unresolved: [hold] });
  } else expect(inspection.verdicts.filter(v => v.candidate), JSON.stringify(inspection.verdicts.flatMap(v => v.unresolved))).toHaveLength(candidates);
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

async function movedInput(mode: "moved" | "boxMove" | "returned" | "late" | "lateSession" | "mixed", problem?: string) {
  const f = roamingInput(mode), timestamp = "2026-01-01T00:00:00.000Z", sessionId = "parent";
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
      if (mode === "mixed" && !index) {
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
      associateFolder(global, { ...folder, worktreeKey: WORK_KEY, repoKey: "repo:fixture-repo" });
      // Close a final writer after read-only link verification to drain WAL sidecars.
      for (const link of links) openDb(link.file, { fileMustExist: true }).close();
      return { placement, links, journal: openJournal(join(globalRoot, "roam", "journal.db")) };
    } finally { global.close(); }
  });
  const journal = createRelocateJournal(placements[0].journal, HUB);
  const moves = ["v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"];
  const endpoints = mode === "boxMove" ? placements.slice(1) : placements;
  for (const [index, through] of f.departures!.slice(mode === "boxMove" ? 1 : 0).entries()) {
    if (through === undefined || !index && problem === "boundary") continue;
    const from = endpoints[index], to = endpoints[1 - index], epoch = 1 + index * 2, startedAt = epoch + 1;
    const source = { sessionId, state: "running", machineId: from.placement.machineId, epoch, destination: null,
      updatedAt: index ? 2 : 1, moveId: moves[index - 1] ?? null };
    const plan = parseContextPlan({ version: 1, moveId: moves[index], source, startedAt,
      sourcePlacement: from.placement, destinationPlacement: to.placement });
    const moveId = plan.moveId, artifactId = sessionArtifactForMove(moveId);
    const sourceCuts = from.links.map(({ key, machineId, streamId }, i) => ({ key, sender: machineId, streamId, through: i ? 0 : through }));
    if (problem === "beyond head") sourceCuts[0].through += 1000;
    if (problem === "swapped stream") sourceCuts[0].streamId = to.links[0].streamId;
    const session = await inspectSession(from.placement.file, sessionId);
    const transcriptArtifact = await stageArtifact(session.file, "session", DEFAULT_LIMITS, { root: join(f.root, "stage"), artifactId });
    const captured = parseContextCapture({ session: { ...session, artifactId }, transcriptArtifact, sourceCuts }, plan);
    await journal.save(parseCheckpoint({ version: 1, plan, completed: steps.slice(0, 1), captured: null, installed: null,
      terminal: null, result: null, destinationCuts: [] }));
    for (const endpoint of [from, to]) {
      const localPlan = endpoint === placements[0] ? plan : wireContextPlan(plan);
      endpoint.journal.begin({ id: moveId, machineId: HUB, expectedEpoch: epoch, kind: "relocate-v0", args: json({ plan: localPlan }) });
      endpoint.journal.record(moveId, endpoint === from ? "relocate-context-source" : incomingMoveAction,
        json({ plan: localPlan, links: endpoint.links }));
    }
    if (problem !== "capture") from.journal.record(moveId, "relocate-capture", json({ captured }));
    if (problem === "role") to.journal.record(moveId, "relocate-context-source", json({ plan: wireContextPlan(plan), links: from.links }));
    if (problem === "unmatched") {
      const extra = { ...wireContextPlan(plan), moveId: moves[1] };
      to.journal.begin({ id: extra.moveId, machineId: HUB, expectedEpoch: epoch, kind: "relocate-v0", args: json({ plan: extra }) });
      to.journal.record(extra.moveId, incomingMoveAction, json({ plan: extra, links: to.links }));
    }
    const home = { ...source, machineId: to.placement.machineId, epoch: epoch + 2, moveId, updatedAt: startedAt };
    const note = { timestamp, text: "Arrived", epoch: home.epoch };
    const installed = { placement: to.placement, session: { ...await inspectSession(to.placement.file, sessionId), artifactId: moveId },
      proof: { sessionId, originMachine: historyMachine, stores: to.links.map((link, i) => ({ ...link, cursor: sourceCuts[i] })) },
      arrival: { ...note, bytes: arrivalNoteBytes({ ...note, sessionId, moveId, leaf: session.leaf }) } };
    if (problem === "installed stream") installed.proof.stores[0].streamId = from.links[0].streamId;
    const receipt = parseContextInstall(installed, plan, captured, captured.sourceCuts);
    to.journal.record(moveId, transcriptReadyAction, json({ session: installed.session }));
    recordInstalledSession(to.journal, moveId, receipt);
    if (problem !== "finalize") recordFinalizedArrival(to.journal, plan, receipt);
    const result = { disposition: "relocated", home, moveId, placement: to.placement, terminal: "fixture" };
    const destinationCuts = structuredClone(sourceCuts);
    if (problem === "different cuts") destinationCuts[0].through--;
    const undone = { ...result, disposition: "undone", home: { ...home, machineId: from.placement.machineId }, placement: from.placement };
    await journal.save(parseCheckpoint({ version: 1, plan, completed: problem === "no commit" ? steps.slice(0, 6) : steps,
      captured, installed, terminal: "fixture", result: problem === "incomplete" ? null : problem === "undo" ? undone : result, destinationCuts }));
  }
  return f;
}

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
  ["no commit", "Conflicting move checkpoint"], ["undo", "Conflicting move checkpoint"], ["placement", "Move placement disagrees"],
  ["unmatched", "Unmatched participant operation"], ["role", "Conflicting move participant role"],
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
  expect(fixture("first", f, reason).plan().code).not.toBe(0);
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

it("rejects a home chain that undoes the move instead of arriving", async () => {
  const { parts } = fixture("first", await movedInput("moved"));
  const chain = originalChanges(parts[0].content.files.find(file => file.scope === "global")!.inventory!);
  const stores = parts.map(part => part.content.files.find(file => file.scope === "worktree")!.inventory!);
  chain[2].body!.machine_id = HUB;
  expect(() => proveMovedHistory(HUB, "parent", WORK_KEY, chain, stores, readDepartures(parts.map(p => p.content), new Set())))
    .toThrow("Unproved move transition");
});

// Exercise the apply proof independently: neither inspectBundleFile nor a pending-operation
// check can make this assertion pass in place of checkedCut's own departure replay.
it.each(["returned", "late", "lateSession", "missing reader"] as const)("replays the move interval at confirmation: %s", async mode => {
  const stale = mode === "late" || mode === "lateSession";
  const f = await movedInput(mode === "missing reader" ? "returned" : mode);
  const { parts } = fixture("first", f, stale ? "Write outside frozen move interval" : undefined);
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
  if (mode === "returned") expect(confirm().flatMap(file => file.roots.map(root => root.kind)).sort()).toEqual(["home", "waiting"]);
  else expect(confirm).toThrow(stale ? "Write outside frozen move interval" : "Missing move checkpoint");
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
  ["incoming", "Unbound participant plan"], ["install", "Unproved move arrival"],
  ["hub action", "Conflicting move participant role"],
] as const)("holds a participant with missing or contradictory %s evidence", async (problem, reason) => {
  const f = await movedInput("moved");
  const input = fixture("first", f, reason, 0, part => {
    const tables = part.journal!.tables, operations = tables.roam_operations!.rows, actions = tables.roam_operation_actions!.rows;
    switch (problem) {
      case "operation": operations.length = 0; break;
      case "digest": operations[0].digest = "0".repeat(64); break;
      case "incoming": actions.splice(actions.findIndex(row => row.action === incomingMoveAction), 1); break;
      case "install": actions.splice(actions.findIndex(row => row.action === "relocate-installed"), 1); break;
      case "hub action": actions.find(row => row.action === transcriptReadyAction)!.action = "done"; break;
    }
  });
  expect(input.plan().code).not.toBe(0);
});

it.each(["machine", "identity", "stream", "pair", "missing", "folder", "key"] as const)(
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

it("rechecks every confirmed source before the first write and accepts only the retained header range", () => {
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
  appendFileSync(header, "trailing body not inventoried\n");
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
