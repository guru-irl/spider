import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { DEFAULT_LIMITS, type WorkspaceImportPorts, type WorkspaceSnapshot } from "../contracts";
import { openJournal } from "../journal";
import { snapshotWorkspace } from "../workspace";
import { prepareWorkspace } from "../workspace-import";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
function measure(label: string) {
  const timingEnabled = process.env.SPARSE_INSPECTION_TIMING === "1";
  const started = timingEnabled ? performance.now() : 0;
  const timings: Array<[string, string, number]> = [];
  const spans: Array<[string, string, number]> = [];
  const phases: Array<[string, number]> = [];
  let count = 0;
  let phase = "fixture";
  let phaseStarted = started;
  const elapsed = (start: number) => Math.round((performance.now() - start) * 100) / 100;
  const time = <T>(name: string, operation: () => T): T => {
    if (!timingEnabled) return operation();
    const start = performance.now();
    try { return operation(); } finally { spans.push([phase, name, elapsed(start)]); }
  };
  const run = (cwd: string, argv: readonly string[], options?: { env?: Readonly<NodeJS.ProcessEnv>; stdin?: Buffer }) => {
    const start = timingEnabled ? performance.now() : 0;
    count++;
    try { return execFileSync(argv[0], argv.slice(1), { cwd, env: { ...env, ...options?.env }, input: options?.stdin, stdio: ["pipe", "pipe", "pipe"] }); }
    finally {
      if (timingEnabled) {
        let index = 1;
        while (argv[index] === "-c") index += 2;
        const command = argv[index] + (["sparse-checkout", "bundle", "worktree"].includes(argv[index]) ? ` ${argv[index + 1]}` : "");
        timings.push([phase, command, elapsed(start)]);
      }
    }
  };
  return {
    run,
    git: (cwd: string, ...args: string[]) => run(cwd, ["git", ...args]).toString().trim(),
    time,
    phase: (value: string) => {
      if (timingEnabled) { phases.push([phase, elapsed(phaseStarted)]); phaseStarted = performance.now(); }
      phase = value;
    },
    report: () => {
      if (timingEnabled) {
        phases.push([phase, elapsed(phaseStarted)]);
        console.log(`SPARSE_TIMING ${JSON.stringify({ version: label, caseMs: Math.round(performance.now() - started), timings })}`);
        console.log(`SPARSE_AUX ${JSON.stringify({ version: label, phases, spans })}`);
      }
    },
    count: () => count,
  };
}

let fixtureRoot: string;
let fixture: { destination: string; previous: WorkspaceSnapshot; incoming: WorkspaceSnapshot; full: WorkspaceSnapshot; artifact: string; fullArtifact: string };
beforeAll(async () => {
  const measured = measure("shared fixture");
  const { run, git } = measured;
  fixtureRoot = mkdtempSync(join(dirname(scratchDbPath("sparse-inspection")), "si-fixture-"));
  const source = join(fixtureRoot, "source"), destination = join(fixtureRoot, "destination"), scratch = join(fixtureRoot, "scratch");
  mkdirSync(source); mkdirSync(join(source, "keep")); mkdirSync(join(source, "skip"));
  git(source, "init", "-q", "--initial-branch=main");
  for (let i = 0; i < 512; i++) writeFileSync(join(source, "keep", `${i}.txt`), "fixture blob\n".repeat(128));
  writeFileSync(join(source, "skip", "hidden.txt"), "not included\n"); writeFileSync(join(source, "root.txt"), "root file\n");
  mkdirSync(join(source, "parent", "a[1]", "leaf"), { recursive: true }); mkdirSync(join(source, "parent", "sibling"));
  writeFileSync(join(source, "parent", "parent.txt"), "ancestor file\n");
  writeFileSync(join(source, "parent", "a[1]", "leaf", "selected.txt"), "nested file\n");
  writeFileSync(join(source, "parent", "sibling", "hidden.txt"), "excluded sibling\n");
  git(source, "add", "."); git(source, "commit", "-q", "-m", "fixture"); git(fixtureRoot, "clone", "-q", source, destination);
  git(source, "config", "core.ignoreCase", "false"); git(destination, "config", "core.ignoreCase", "false");
  const journal = openJournal(join(fixtureRoot, "journal.db"));
  for (const id of ["before", "incoming"]) journal.begin({ id, kind: "workspace-snapshot", machineId: "00000000-0000-4000-8000-000000000001", expectedEpoch: null, args: {} });
  const base = { run: async (cwd: string, argv: readonly string[], options?: { env?: Readonly<NodeJS.ProcessEnv>; stdin?: Buffer }) => run(cwd, argv[0] === "git" ? argv : ["git", ...argv], options), journal, scratch, limits: DEFAULT_LIMITS, worktreeCommand: null };
  measured.phase("previous snapshot");
  const previous = await snapshotWorkspace({ root: destination, cwd: destination, repoKey: "fixture-repo", workspaceId: "fixture-workspace", moveId: "before", stage: "final", writers: [] }, base);
  measured.phase("sparse setup");
  git(source, "sparse-checkout", "init", "--cone"); git(source, "sparse-checkout", "set", "--skip-checks", "keep", "parent/a[1]/leaf");
  measured.phase("sparse snapshot");
  const incoming = await snapshotWorkspace({ root: source, cwd: source, repoKey: "fixture-repo", workspaceId: "fixture-workspace", moveId: "incoming", stage: "pre", writers: [] }, base);
  measured.phase("sparse bundle");
  const artifact = join(fixtureRoot, "incoming.bundle"); git(source, "bundle", "create", artifact, ...incoming.refs, `^${incoming.head}`); chmodSync(artifact, 0o600);
  measured.phase("full setup");
  git(source, "sparse-checkout", "disable");
  measured.phase("full snapshot");
  const full = await snapshotWorkspace({ root: source, cwd: source, repoKey: "fixture-repo", workspaceId: "fixture-workspace", moveId: "incoming", stage: "final", writers: [] }, base);
  measured.phase("full bundle");
  const fullArtifact = join(fixtureRoot, "full.bundle"); git(source, "bundle", "create", fullArtifact, ...full.refs, `^${full.head}`); chmodSync(fullArtifact, 0o600);
  expect(incoming.sparsePatterns).toContain("/keep/");
  expect(full.sparsePatterns).toContain("/keep/");
  fixture = { destination, previous, incoming, full, artifact, fullArtifact };
  measured.report();
  expect(measured.count()).toBeLessThanOrEqual(130);
});
afterAll(() => { if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true }); });

it.each([{ version: "2.54.0.vfs.0.4", ignoreCase: false }, { version: "2.56.1", ignoreCase: true }])("broad cone inspection with Git $version needs no check-rules or scratch blobs", async ({ version, ignoreCase }) => {
  const measured = measure(version);
  const { run, git } = measured;
  const root = mkdtempSync(join(dirname(scratchDbPath("sparse-inspection")), "si-")); roots.push(root);
  const destination = join(root, "destination"), scratch = join(root, "scratch");
  measured.time("copy destination", () => cpSync(fixture.destination, destination, { recursive: true }));
  git(destination, "config", "core.ignoreCase", String(ignoreCase));
  // The two source snapshots differ only in the case of this cone pattern.
  const patterns = (snapshot: WorkspaceSnapshot) => ignoreCase ? snapshot.sparsePatterns!.replace("/keep/", "/KEEP/") : snapshot.sparsePatterns;
  const incoming = { ...fixture.incoming, sparsePatterns: patterns(fixture.incoming) };
  const full = { ...fixture.full, sparsePatterns: patterns(fixture.full) };
  const previous = { ...fixture.previous, root: destination };
  const journal = openJournal(join(root, "journal.db"));
  for (const id of ["before", "incoming"]) journal.begin({ id, kind: "workspace-snapshot", machineId: "00000000-0000-4000-8000-000000000001", expectedEpoch: null, args: {} });
  const base = { run: async (cwd: string, argv: readonly string[], options?: { env?: Readonly<NodeJS.ProcessEnv>; stdin?: Buffer }) => run(cwd, argv[0] === "git" ? argv : ["git", ...argv], options), journal, scratch, limits: DEFAULT_LIMITS, worktreeCommand: null };
  let copiedBlobs = 0;
  let importGitCalls = 0;
  const ports: WorkspaceImportPorts = { ...base, async run(cwd, argv, options) {
    if (argv.includes("--version")) return Buffer.from(`git version ${version}\n`);
    if (argv.includes("check-rules")) throw new Error("unsupported git command");
    importGitCalls++;
    const result = run(cwd, argv, options);
    copiedBlobs = Math.max(copiedBlobs, measured.time("scan scratch", () => readdirSync(scratch, { recursive: true, withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith(".txt")).length));
    return result;
  }, resolveCommonRepository: async () => destination, lastExportedSnapshot: async () => previous, verifiedArtifactPath: async () => fixture.artifact };
  measured.phase("sparse import");
  const prepared = await prepareWorkspace({ ...incoming, prerequisites: [incoming.head], bundle: { kind: "ready", artifactId: "incoming-bundle", byteLength: statSync(fixture.artifact).size } }, destination, ports);
  expect(copiedBlobs).toBe(0);
  expect(importGitCalls).toBeLessThanOrEqual(100);
  expect(readdirSync(join(destination, "keep"))).toHaveLength(512);
  expect(git(destination, "ls-files", "-t", "keep/0.txt")).toBe("H keep/0.txt");
  expect(git(destination, "ls-files", "-t", "skip/hidden.txt")).toBe("S skip/hidden.txt");
  expect(existsSync(join(destination, "root.txt"))).toBe(true);
  expect(existsSync(join(destination, "parent", "parent.txt"))).toBe(true);
  expect(existsSync(join(destination, "parent", "a[1]", "leaf", "selected.txt"))).toBe(true);
  expect(git(destination, "ls-files", "-t", "parent/sibling/hidden.txt")).toBe("S parent/sibling/hidden.txt");
  ports.lastExportedSnapshot = async () => prepared.snapshot; ports.verifiedArtifactPath = async () => fixture.fullArtifact;
  importGitCalls = 0;
  measured.phase("full import");
  await prepareWorkspace({ ...full, prerequisites: [full.head], bundle: { kind: "ready", artifactId: "full-bundle", byteLength: statSync(fixture.fullArtifact).size } }, destination, ports);
  expect(git(destination, "ls-files", "-t", "skip/hidden.txt")).toBe("H skip/hidden.txt");
  expect(copiedBlobs).toBe(0);
  expect(importGitCalls).toBeLessThanOrEqual(100);
  measured.report();
  expect(measured.count()).toBeLessThanOrEqual(210);
}, 5000);
