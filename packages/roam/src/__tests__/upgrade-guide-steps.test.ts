import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb, openDbReadOnly } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { readRoot, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY, roamingInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";

type Part = { machine: string; errors: unknown[]; files: { path: string; errors: unknown[]; inventory: { storeKey: string | null } | null }[] };
type Result = { status: number | null; stdout: string; stderr: string; error?: Error };
const root = process.cwd();
const guide = join(root, "docs/guide/roaming-upgrade.md");
const cli = join(root, "dist/roam/cli.mjs");

// Only the documented one-line migration forms are accepted. Markdown is never
// passed to a shell; unrecognized syntax is a failure, not an instruction.
function commands(): string[][] {
  const text = readFileSync(guide, "utf8");
  const blocks = [...text.matchAll(/^```(?:text|sh|bash)?\s*\n([\s\S]*?)^```\s*$/gm)];
  const lines = blocks.flatMap(block => block[1].split("\n").map(line => line.trim()))
    .filter(line => line.startsWith("spider control migrate "));
  const result = lines.map(line => {
    const words = line.split(/\s+/);
    expect(words.every(word => /^(?:[a-z][a-z0-9-]*|--[a-z0-9-]+|<[a-z0-9-]+>|2)$/.test(word)), line).toBe(true);
    return words.slice(1);
  });
  expect(result.map(words => words[2])).toEqual(["collect", "inspect", "plan", "preflight", "apply", "inspect", "apply"]);
  return result;
}

function run(words: string[], values: Record<string, string>, globalRoot: string): Result {
  const argv = words.map(word => {
    if (!word.startsWith("<")) return word;
    const value = values[word];
    if (value === undefined) throw new Error(`Unknown guide placeholder: ${word}`);
    return value;
  });
  const child = spawnSync(process.execPath, [cli, ...argv], {
    encoding: "utf8",
    env: { ...process.env, HOME: globalRoot, XDG_CONFIG_HOME: join(globalRoot, "xdg"),
      PI_CODING_AGENT_DIR: join(globalRoot, "pi-agent"), SPIDER_GLOBAL_ROOT: globalRoot },
  });
  if (child.error) throw child.error;
  return child;
}

function succeeded(result: Result): void {
  expect(result.status, result.stderr).toBe(0);
}

function fixture() {
  const f = roamingInput("first");
  for (const source of f.sources) {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try { repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1"); }
    finally { repo.close(); }
  }
  const hub = f.sources.find(source => source.machine === HUB)!;
  const box = f.sources.find(source => source.machine === BOX)!;
  expect(hub).toBeDefined(); expect(box).toBeDefined();
  const values: Record<string, string> = {
    "<name>": "joined", "<manifest>": join(f.control, "manifest.json"), "<plan>": join(f.control, "plan.json"),
    "<bytes>": "65536", "<proof>": join(f.control, "proof.json"), "<database>": f.workFiles[f.sources.indexOf(hub)],
  };
  return { f, hub, box, values };
}

function sourceFile(control: string, index: number, source: unknown): string {
  const path = join(control, `source-${index}.json`);
  writeFileSync(path, JSON.stringify(source), { mode: 0o600 });
  return path;
}

function bundle(parts: { sha256: string; content: Part }[], manifest: string): void {
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const keys = [...new Set(parts.flatMap(part => part.content.files.map(file => file.inventory?.storeKey).filter((key): key is string => !!key)))];
  const holders = keys.map(key => ({ key, parts: parts.filter(part => part.content.files.some(file => file.inventory?.storeKey === key)).map(part => part.sha256).sort() }));
  const compare = (a: unknown, b: unknown) => {
    const left = canonicalScopedJson(a), right = canonicalScopedJson(b);
    return left < right ? -1 : left > right ? 1 : 0;
  };
  parts.sort((a, b) => a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0);
  refs.sort(compare); holders.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "joined", parts, writers: refs, stores: refs, holders, resolutions: [] }), { mode: 0o600 });
}

function partFrom(path: string, stdout: string) {
  const bytes = readFileSync(path), sha256 = createHash("sha256").update(bytes).digest("hex");
  expect(stdout).toContain(sha256);
  return { sha256, content: JSON.parse(bytes.toString()) as Part };
}

it.skip("stops collect on a held source (requires task 23 fail-on-hold provider)", () => {
  const steps = commands(), { f, hub, values } = fixture();
  const source = { ...hub, additional: [{ path: join(f.root, "missing.db"), scope: "worktree" }] };
  const part = join(f.control, "held.json"), before = readFileSync(f.workFiles[0]);
  const result = run(steps[0], { ...values, "<source-list>": sourceFile(f.control, 0, source), "<part>": part }, hub.globalRoot);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toBe("migration-holds\n");
  expect(existsSync(part)).toBe(true);
  expect(partFrom(part, result.stdout).content.files.flatMap(file => file.errors).length).toBeGreaterThan(0);
  expect(readFileSync(f.workFiles[0])).toEqual(before);
  expect(existsSync(values["<plan>"])).toBe(false);
});

it.skip("stops inspect on held evidence (requires task 23 fail-on-hold provider)", () => {
  const steps = commands(), { f, hub, values } = fixture();
  const source = { ...hub, additional: [{ path: join(f.root, "missing.db"), scope: "worktree" }] };
  const part = join(f.control, "held.json"), before = readFileSync(f.workFiles[0]);
  // The documented non-strict mode preserves held evidence for inspection.
  const unflagged = steps[0].filter(word => word !== "--fail-on-hold");
  const collected = run(unflagged, { ...values, "<source-list>": sourceFile(f.control, 0, source), "<part>": part }, hub.globalRoot);
  succeeded(collected);
  bundle([partFrom(part, collected.stdout)], values["<manifest>"]);
  const inspected = run(steps[1], values, hub.globalRoot);
  expect(inspected.status, inspected.stderr).toBe(1);
  expect(inspected.stderr).toBe("migration-holds\n");
  expect(JSON.parse(inspected.stdout).impacts.some((impact: { status: string }) => impact.status === "hold")).toBe(true);
  expect(existsSync(values["<plan>"])).toBe(false);
  expect(readFileSync(f.workFiles[0])).toEqual(before);
});

// The existing mixed-home fixture is a private helper in another test suite.
// A shared fixture is needed before this case can execute without registering
// that entire suite or duplicating its move-journal construction.
it.todo("executes both home conversions and proofs using the mixed-home fixture");

it("executes the published two-machine sequence with the confirmed plan and home proof", () => {
  const steps = commands(), { f, hub, box, values } = fixture();
  const parts = f.sources.map((source, index) => {
    const part = join(f.control, `part-${index}.json`);
    const result = run(steps[0], { ...values, "<source-list>": sourceFile(f.control, index, source), "<part>": part }, source.globalRoot);
    succeeded(result);
    const evidence = partFrom(part, result.stdout);
    expect(evidence.content.errors).toEqual([]);
    expect(evidence.content.files.flatMap(file => file.errors)).toEqual([]);
    return evidence;
  });
  bundle(parts, values["<manifest>"]);
  const inspection = run(steps[1], values, hub.globalRoot); succeeded(inspection);
  const inspected = JSON.parse(inspection.stdout) as { sha256: string; impacts: { status: string }[] };
  expect(inspected.impacts.every(impact => impact.status === "candidate" || impact.status === "context")).toBe(true);
  const planned = run(steps[2], values, hub.globalRoot); succeeded(planned);
  const digest = planned.stdout.trim();
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  const planBytes = readFileSync(values["<plan>"]);
  expect(createHash("sha256").update(planBytes.toString().replace(/\n$/, "")).digest("hex")).toBe(digest);
  expect(JSON.parse(planBytes.toString()).bundleSha256).toBe(inspected.sha256);
  const before = readFileSync(f.workFiles[0]);
  const stale = run(steps[4], { ...values, "<plan-sha256>": "0".repeat(64) }, hub.globalRoot);
  expect(stale.status).not.toBe(0); expect(readFileSync(f.workFiles[0])).toEqual(before);
  const confirmed = { ...values, "<plan-sha256>": digest };
  for (const source of [hub, box]) succeeded(run(steps[3], confirmed, source.globalRoot));
  expect(readFileSync(f.workFiles[0])).toEqual(before);
  succeeded(run(steps[4], confirmed, hub.globalRoot));
  const exported = run(steps[5], confirmed, hub.globalRoot); succeeded(exported);
  const proofs = JSON.parse(readFileSync(values["<proof>"], "utf8"));
  expect(proofs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "roaming", manifest: digest,
    pin: expect.objectContaining({ machine: HUB, key: WORK_KEY }) })]));
  succeeded(run(steps[6], confirmed, box.globalRoot));
  for (const [index, file] of f.workFiles.entries()) {
    const db = openDbReadOnly(file)!;
    try {
      expect(db.pragma("user_version")).toBe(15);
      expect(readUpgrade(db)).toMatchObject({ kind: "upgrade", manifest: digest });
      expect(readRoot(db, WORK_KEY, "parent").kind).toBe(f.sources[index].machine === HUB ? "home" : "waiting");
    } finally { db.close(); }
  }
});
