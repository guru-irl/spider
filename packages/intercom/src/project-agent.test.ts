import test, { testTmpDir } from "./test-support.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";

import {
  openProjectPane,
  resolveTargetInCwd,
  waitForProjectSession,
  type HerdrClient,
} from "./project-agent.js";
import type { SessionInfo } from "./types.js";

function session(id: string, name: string | undefined, cwd: string): SessionInfo {
  return {
    id,
    ...(name ? { name } : {}),
    cwd,
    model: "test-model",
    pid: process.pid,
    startedAt: 1,
    lastActivity: 1,
  };
}

test("resolveTargetInCwd selects the sole peer in the requested cwd", () => {
  const resolved = resolveTargetInCwd({
    sessions: [
      session("self", "self", "/repo-a"),
      session("worker-a", "worker", "/repo-b"),
      session("worker-other", "worker", "/repo-c"),
    ],
    currentSessionId: "self",
    targetCwd: "/repo-b",
  });

  assert.equal(resolved.kind, "found");
  assert.equal(resolved.session?.id, "worker-a");
});

test("resolveTargetInCwd fails when a cwd has multiple possible peers and no target", () => {
  assert.throws(
    () => resolveTargetInCwd({
      sessions: [
        session("self", "self", "/repo-a"),
        session("worker-a", "worker-a", "/repo-b"),
        session("worker-b", "worker-b", "/repo-b"),
      ],
      currentSessionId: "self",
      targetCwd: "/repo-b",
    }),
    /Multiple intercom sessions are connected in \/repo-b/,
  );
});

test("resolveTargetInCwd scopes names to the requested cwd", () => {
  const resolved = resolveTargetInCwd({
    sessions: [
      session("self", "self", "/repo-a"),
      session("worker-a", "worker", "/repo-b"),
      session("worker-other", "worker", "/repo-c"),
    ],
    currentSessionId: "self",
    targetCwd: "/repo-b",
    to: "worker",
  });

  assert.equal(resolved.kind, "found");
  assert.equal(resolved.session?.id, "worker-a");
});

test("openProjectPane opens a Herdr pane and runs pi in the project", async () => {
  const root = mkdtempSync(join(testTmpDir(), "i-"));
  const project = join(root, "project");
  mkdirSync(project);
  const calls: string[][] = [];
  const client = {
    async run(args: string[]) {
      calls.push(args);
      if (args[0] === "--version") return { ok: true, data: "herdr 0.7.5" };
      if (args[0] === "pane" && args[1] === "split") return { ok: true, data: { pane: { id: "pane-1" } } };
      if (args[0] === "pane" && args[1] === "run") return { ok: true, data: {} };
      return { ok: false, error: { code: "VALIDATION_ERROR", message: `unexpected ${args.join(" ")}` } };
    },
  } as HerdrClient;

  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", undefined);
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  vi.stubEnv("PI_INTERCOM_PI_BIN", undefined);
  vi.stubEnv("PI_BIN", undefined);
  const launched = await openProjectPane({ cwd: project, focus: false, client });

  assert.equal(launched.paneId, "pane-1");
  assert.equal(launched.herdrVersion, "herdr 0.7.5");
  assert.deepEqual(calls[1], ["pane", "split", "--current", "--direction", "right", "--cwd", launched.projectRoot]);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const agent = join(homedir(), ".pi", "agent");
  const command = process.platform === "win32" ? '"pi"' : [
    "/usr/bin/env", `PI_CODING_AGENT_DIR=${agent}`, `SPIDER_GLOBAL_ROOT=${join(agent, "spider")}`, "pi",
  ].map(quote).join(" ");
  expect(calls[2]).toEqual(["pane", "run", "pane-1", command]);
  // Keep the upstream program assertion after checking the new environment prefix.
  calls[2][3] = process.platform === "win32" ? "'pi'" : calls[2][3].slice(command.length - "'pi'".length);
  assert.deepEqual(calls[2], ["pane", "run", "pane-1", "'pi'"]);
});

it.each(["private root", "private agent"])("openProjectPane starts Pi with the %s environment", async (setting) => {
  const root = mkdtempSync(join(testTmpDir(), "i-"));
  const savedEntry = process.argv[1], savedTitle = process.title;
  onTestFinished(() => {
    process.title = savedTitle;
    process.argv[1] = savedEntry;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const project = join(root, "project");
  mkdirSync(project);
  const calls: string[][] = [];
  const client = {
    async run(args: string[]) {
      calls.push(args);
      if (args[0] === "--version") return { ok: true, data: "herdr 0.7.5" };
      if (args[0] === "pane" && args[1] === "split") return { ok: true, data: { pane: { id: "pane-1" } } };
      if (args[0] === "pane" && args[1] === "run") return { ok: true, data: {} };
      return { ok: false, error: { code: "VALIDATION_ERROR", message: `unexpected ${args.join(" ")}` } };
    },
  } as HerdrClient;

  const privateRoot = join(root, "roaming state");
  const privateAgent = join(privateRoot, "agent");
  const defaultRoot = join(homedir(), ".pi", "agent", "spider");
  const defaultAgent = join(homedir(), ".pi", "agent");
  const globalRoot = setting === "private root" ? privateRoot : defaultRoot;
  const agentDir = setting === "private agent" ? privateAgent : defaultAgent;
  vi.stubEnv("SPIDER_GLOBAL_ROOT", globalRoot);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_INTERCOM_PI_BIN", undefined);
  vi.stubEnv("PI_BIN", undefined);
  const entry = join(root, "pi-cli.mjs");
  writeFileSync(entry, "// fixture Pi entry point\n");
  vi.stubEnv("SPIDER_ROAM_PI", setting === "private root" ? process.execPath : undefined);
  vi.stubEnv("SSH_AUTH_SOCK", undefined);
  vi.stubEnv("PATH", "/usr/bin:relative-bin");
  if (setting === "private agent") {
    process.title = "pi";
    process.argv[1] = entry;
  }
  const launched = await openProjectPane({ cwd: project, focus: false, client });

  expect(calls[1]).toEqual(["pane", "split", "--current", "--direction", "right", "--cwd", launched.projectRoot]);
  const path = [...new Set([dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(delimiter);
  const command = [
    "'/usr/bin/env'", `'PATH=${path}'`, `'PI_CODING_AGENT_DIR=${agentDir}'`,
    `'SPIDER_GLOBAL_ROOT=${globalRoot}'`, "'PI_SUBAGENT_CHILD=0'", `'${process.execPath}'`,
    ...(setting === "private agent" ? [`'${entry}'`] : []),
  ].join(" ");
  expect(calls[2]).toEqual(["pane", "run", "pane-1", command]);
});

it.each(["SPIDER_GLOBAL_ROOT", "PI_CODING_AGENT_DIR", "SPIDER_ROAM_PI"])(
  "openProjectPane refuses an unresolved %s before creating a pane", async (key) => {
    const root = mkdtempSync(join(testTmpDir(), "i-"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });
    vi.stubEnv("SPIDER_GLOBAL_ROOT", join(root, "not-the-default-root"));
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "private-agent"));
    vi.stubEnv("PI_INTERCOM_PI_BIN", undefined);
    vi.stubEnv("PI_BIN", undefined);
    vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
    vi.stubEnv(key, "relative-path");
    const calls: string[][] = [];
    const client: HerdrClient = { async run(args) {
      calls.push(args);
      throw new Error("must not call Herdr");
    } };
    await expect(openProjectPane({ cwd: root, client })).rejects.toThrow(/Cannot determine.*for the project pane/);
    expect(calls).toEqual([]);
  },
);

test("waitForProjectSession returns the new project-pane session when no target is named", async () => {
  const before = [session("self", "self", "/repo-a")];
  const after = [...before, session("pane-peer", "subagent-chat-pane", "/repo-b")];
  let calls = 0;
  const client = {
    async listSessions() {
      calls += 1;
      return calls === 1 ? before : after;
    },
  };

  const resolved = await waitForProjectSession(client, {
    projectRoot: "/repo-b",
    currentSessionId: "self",
    beforeSessionIds: new Set(before.map((item) => item.id)),
    pollMs: 1,
    timeoutMs: 100,
  });

  assert.equal(resolved.id, "pane-peer");
});

test("waitForProjectSession honors the target guard after opening a project pane", async () => {
  const before = [session("self", "self", "/repo-a")];
  const afterUnnamed = [...before, session("pane-peer", "subagent-chat-pane", "/repo-b")];
  const afterNamed = [...afterUnnamed, session("worker-id", "worker", "/repo-b")];
  let calls = 0;
  const client = {
    async listSessions() {
      calls += 1;
      if (calls === 1) return before;
      if (calls === 2) return afterUnnamed;
      return afterNamed;
    },
  };

  const resolved = await waitForProjectSession(client, {
    projectRoot: "/repo-b",
    currentSessionId: "self",
    beforeSessionIds: new Set(before.map((item) => item.id)),
    to: "worker",
    pollMs: 1,
    timeoutMs: 100,
  });

  assert.equal(resolved.id, "worker-id");
});
