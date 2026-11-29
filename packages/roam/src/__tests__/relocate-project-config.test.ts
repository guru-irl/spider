import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { testTmpDir } from "@spider/intercom/test-support";
import { afterEach, expect, it } from "vitest";
import { changedSnapshotProjectConfig, type WorkspaceConfigHold } from "../relocate/project-config";
import { relocate } from "../relocate/relocate";
import { projectSessionStatus } from "../relocate/session-stop-store";
import type { RelocateHome, SessionPlacement, StoppedHome } from "../relocate/types";
import { assertSafeHistories, destination, ok, ports, request, sessionId, state } from "./relocate-fakes";

afterEach(assertSafeHistories);

it.each([{ changes: [] }, { changes: [".pi/settings.json"] }])("commits the right home for a checked install $changes", async ({ changes }) => {
  const saved = state(), base = ports(saved);
  let hold: WorkspaceConfigHold | undefined;
  const input = {
    ...base,
    requireWorkspaceConfigCheck: true as const,
    async installDestination(...args: Parameters<typeof base.installDestination>) {
      const installed = await base.installDestination(...args);
      return installed.ok ? ok({ ...installed.value, workspaceConfigChanges: changes }) : installed;
    },
    stoppedPlacements: {
      verifyStoppedSource: async () => ok(undefined),
      installDestination: async () => { throw new Error("This fixture starts with a running home"); },
      commitStopped(expected: RelocateHome, home: StoppedHome, review?: { hold: WorkspaceConfigHold; placement: SessionPlacement }) {
        hold = review?.hold;
        return base.homes.compareAndSwap(expected, home);
      },
    },
    stoppedStatus(home: StoppedHome) {
      return { ...projectSessionStatus(home, null, sessionId, 0), ...(hold ? { workspaceConfigHold: hold } : {}) };
    },
  };
  const result = await relocate(request, input);
  if (changes.length) {
    expect(saved.home).toMatchObject({ machineId: destination, state: "stopped" });
    expect(saved.processes.size).toBe(0);
    expect(result).toMatchObject({ ok: true, value: { disposition: "relocated", stop: {
      workspaceConfigHold: { reason: "workspace-config-changed", paths: changes },
    } } });
    expect(result.ok && result.value).not.toHaveProperty("terminal");
    expect(await relocate(request, input)).toMatchObject({ ok: true, value: { disposition: "already-home", stop: {
      workspaceConfigHold: { reason: "workspace-config-changed", paths: changes },
    } } });
    expect(saved.processes.size).toBe(0);
  } else {
    expect(result).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running" }, terminal: "terminal-destination" } });
    expect([...saved.processes]).toEqual([destination]);
  }
});

it("does not grant a running home when the install receipt has no config check", async () => {
  const saved = state();
  const result = await relocate(request, { ...ports(saved), requireWorkspaceConfigCheck: true });
  expect(result).toMatchObject({ ok: false, step: "install-destination", home: { state: "moving" }, refusal: { code: "install-failed" } });
  expect(saved.processes.size).toBe(0);
  expect(saved.homesWritten).toHaveLength(1);
});

it("directs a running checkpoint without a config check to Stop before Start", async () => {
  const saved = state();
  saved.failBefore = "publish-destination-running";
  expect(await relocate(request, ports(saved))).toMatchObject({ ok: false, home: { machineId: destination, state: "running" } });
  const result = await relocate(request, { ...ports(saved), requireWorkspaceConfigCheck: true });
  expect(result).toMatchObject({ ok: false, refusal: { code: "install-failed",
    nextStep: expect.stringMatching(/spider roam stop session-1.*spider roam start session-1/) } });
  expect(saved.processes.size).toBe(0);
});

it("lists config changes across HEAD, index and working trees, including sparse paths and symlinks", async () => {
  const root = mkdtempSync(join(testTmpDir(), "project-config-"));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const run = async (cwd: string, argv: readonly string[]) => execFileSync(argv[0], argv.slice(1), { cwd, env });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env }).toString().trim();
  const write = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  try {
    git("init", "-b", "main");
    write("notes.txt", "Before.\n");
    write(".pi/notes.txt", "Same before and after.\n");
    symlinkSync("../notes.txt", join(root, ".pi/alias.txt"));
    git("add", ".");
    git("commit", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    const sparsePath = ".pi/extensions/x.ts";
    write(sparsePath, "// fixture only\n");
    git("add", "--", sparsePath);
    git("commit", "-m", "Add fixture notes");
    const head = git("rev-parse", "HEAD");
    write(".spider/config.json", '{}\n');
    git("add", "--", ".spider/config.json");
    const indexTree = git("write-tree");
    git("rm", "--cached", ".spider/config.json");
    rmSync(join(root, ".spider/config.json"));
    write("packages/.agents/skills/demo/SKILL.md", "New skill.\n");
    write("notes.txt", "After.\n");
    symlinkSync("notes.txt", join(root, ".pi/new-link.txt"));
    write("ordinary.txt", "New source file.\n");
    git("add", ".");
    const workingTree = git("write-tree");
    git("commit", "-m", "Save fixture files");
    git("sparse-checkout", "set", "--no-cone", "/*", "!/.pi/");
    expect(existsSync(join(root, sparsePath))).toBe(false);
    const incoming = { head, indexTree, workingTree };
    const baseline = { head: base, indexTree: base, workingTree: base };
    expect(await changedSnapshotProjectConfig(root, baseline, incoming, run)).toEqual([
      ".pi/alias.txt", sparsePath, ".pi/new-link.txt", ".pi/notes.txt", ".spider/config.json", "packages/.agents/skills/demo/SKILL.md",
    ]);
    expect(await changedSnapshotProjectConfig(root, incoming, incoming, run)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
