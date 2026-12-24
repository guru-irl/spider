import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import nodeUrl from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { HUB, WORK_KEY, roamingInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { collectOffline, inspectBundleFile } from "../ledger-upgrade-inventory";
import { confirmedFiles } from "../ledger-upgrade-check";
import { confirmedManifest, runLedgerUpgradeCli, upgradeLocal } from "../ledger-upgrade";

function partialGlobal(f: ReturnType<typeof roamingInput>) {
  const entries = join(f.control, "package", "dist", "roam"); mkdirSync(entries, { recursive: true });
  writeFileSync(join(f.control, "package", "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry"); writeFileSync(join(entries, "cli-main.mjs"), "main");
  writeFileSync(join(entries, "agent-main.mjs"), "agent");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });
  const parts = f.sources.map(source => {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    if (source.repos.length) {
      const repo = openDb(source.repos[0].path, { fileMustExist: true });
      try { repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1"); } finally { repo.close(); }
    }
    const content = collectOffline(source, { cohort: "joined", scratchRoot: f.control });
    expect(content.errors).toEqual([]);
    expect(content.files.flatMap(file => file.errors)).toEqual([]);
    return { content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") };
  });
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = [WORK_KEY, "global", "repo:fixture-repo"].map(key => ({ key,
    parts: parts.filter(part => part.content.files.some(file => file.inventory?.storeKey === key)).map(part => part.sha256) }));
  const manifest = join(f.control, "bundle.json"), planFile = join(f.control, "plan.json");
  writeFileSync(manifest, canonicalScopedJson({ version: 1, cohort: "joined", parts, writers: refs, stores: refs, holders, resolutions: [] }), { mode: 0o600 });
  expect(inspectBundleFile(manifest).verdicts.filter(item => item.candidate)).toHaveLength(2);
  const run = (...args: string[]) => {
    let out = "", err = "";
    const code = runLedgerUpgradeCli(args, { out: text => { out += text; }, err: text => { err += text; } });
    return { code, out: out.trim(), err: err.trim() };
  };
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  const plan = run("plan", "--manifest", manifest, "--limit", "65536", "--out", planFile);
  expect(plan.code, plan.err).toBe(0);
  const global = confirmedFiles(confirmedManifest(manifest, planFile), "joined", plan.out, [])
    .find(file => file.inventory.file.path === join(f.sources[1].globalRoot, "spider.db"))!;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[1].globalRoot); upgradeLocal([global], HUB);
  return () => run("apply", "--manifest", manifest, "--plan", planFile, "--cohort", "joined", "--confirm", plan.out);
}

it.each(["new", "changed"] as const)("ignores a %s defective scratch copy during partial recovery", kind => {
  const f = roamingInput("first"), scratch = join(f.root, "box", ".spider", "scratch");
  mkdirSync(scratch, { recursive: true }); f.sources[1].transcriptRoots.push(scratch);
  const header = JSON.stringify({ type: "session", version: 3, id: "parent",
    cwd: f.sources[1].projects[0].project, timestamp: "2026-01-01T00:00:00.000Z" });
  if (kind === "changed") writeFileSync(join(scratch, "export.jsonl"), `${header}\n`);
  const apply = partialGlobal(f);
  writeFileSync(join(scratch, "export.jsonl"), `${header}\n{"type":"mess`);
  const result = apply();
  expect(result.code, result.err).toBe(0);
  const db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try { expect(db.pragma("user_version")).toBe(15); } finally { db.close(); }
});

it("rejects newly defective native evidence after a partial global commit", () => {
  const f = roamingInput("first"), sessions = join(f.root, "box", "sessions"), project = join(sessions, "project");
  mkdirSync(project, { recursive: true }); f.sources[1].transcriptRoots.push(sessions);
  const apply = partialGlobal(f);
  writeFileSync(join(project, "2026-01-01T00-00-00-000Z_parent.jsonl"), "");
  const result = apply();
  expect(result.code).not.toBe(0);
  expect(result.err).toMatch(/migration request refused/i);
  const db = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try { expect(db.pragma("user_version")).toBe(14); } finally { db.close(); }
});
