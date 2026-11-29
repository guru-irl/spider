import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { testTmpDir } from "@spider/intercom/test-support";
import { afterEach, expect, it } from "vitest";
import { changedProjectConfig, inspectProjectConfig, type WorkspaceConfigHold } from "../relocate/project-config";
import { relocate } from "../relocate/relocate";
import { projectSessionStatus } from "../relocate/session-stop-store";
import type { RelocateHome, StoppedHome } from "../relocate/types";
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
      commitStopped(expected: RelocateHome, home: StoppedHome, reason?: typeof hold) {
        hold = reason;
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

it("compares materialized config in the checkout, launch directory, and skill ancestors", async () => {
  const root = mkdtempSync(join(testTmpDir(), "project-config-"));
  const cwd = join(root, "packages", "app");
  const write = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  try {
    write(".spider/config.json", "{}\n");
    write(".spider/skills/notes/SKILL.md", "Before.\n");
    write("packages/app/.pi/APPEND_SYSTEM.md", "Same before and after.\n");
    write("notes.txt", "Before.\n");
    mkdirSync(join(root, ".pi"));
    symlinkSync("../notes.txt", join(root, ".pi/notes.txt"));
    const before = await inspectProjectConfig(root, cwd);
    write(".spider/config.json", '{"ui.footer":false}\n');
    write(".spider/skills/notes/SKILL.md", "After.\n");
    write("packages/.agents/skills/demo/SKILL.md", "New skill.\n");
    write("notes.txt", "After.\n");
    write("ordinary.txt", "New source file.\n");
    const after = await inspectProjectConfig(root, cwd);
    expect(changedProjectConfig(before, after)).toEqual([
      ".pi/notes.txt", ".spider/config.json", ".spider/skills/notes/SKILL.md", "packages/.agents/skills/demo/SKILL.md",
    ]);
    expect(changedProjectConfig(after, await inspectProjectConfig(root, cwd))).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
