import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import nodeUrl from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import { checkedCut } from "@spider/db-core/roam/upgrade-evidence";
import { openDb } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import { readAck, readBinding, readPlan, readRoot, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { BOX, HUB, roamingInput, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { collectOffline, inspectBundleFile } from "../ledger-upgrade-inventory";
import { confirmedFiles } from "../ledger-upgrade-check";
import { confirmedManifest, releaseDigest, runLedgerUpgradeCli, upgradeLocal, verifyLocalUpgrade } from "../ledger-upgrade";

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

function fixture(mode: "first" | "memory" = "first") {
  const f = roamingInput(mode), pkg = temporaryRelease(f.control);
  const cohort = "joined";
  const parts = f.sources.map(source => {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try {
      if (mode === "memory") repo.prepare("INSERT INTO memory(uuid,category,content,created_at,machine_id) VALUES (?,'insight','Local note',2,?)")
        .run((source.machine === HUB ? "d" : "e").repeat(32), source.machine);
      repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1");
    } finally { repo.close(); }
    const content = collectOffline(source, { cohort, scratchRoot: f.control });
    expect(content.errors).toEqual([]);
    expect(content.files.flatMap(file => file.errors)).toEqual([]);
    return { content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") };
  });
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = [WORK_KEY, "global", "repo:fixture-repo"].map(key => ({ key, parts: parts.map(p => p.sha256) }));
  const bundle = { version: 1, cohort, parts, writers: refs, stores: refs, holders, resolutions: [] };
  const manifest = join(f.control, "bundle.json"), output = join(f.control, "plan.json");
  writeFileSync(manifest, canonicalScopedJson(bundle), { mode: 0o600 });
  const inspection = inspectBundleFile(manifest);
  expect(inspection.verdicts.filter(v => v.candidate), JSON.stringify(inspection.verdicts.flatMap(v => v.unresolved))).toHaveLength(2);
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
