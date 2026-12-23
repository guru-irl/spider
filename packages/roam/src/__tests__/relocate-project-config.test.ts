import { afterEach, expect, it } from "vitest";
import { type WorkspaceConfigHold } from "../relocate/project-config";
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
