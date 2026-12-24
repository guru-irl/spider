import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { paths } from "@spider/db-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import spiderExtension from "../extension.js";
import { clearActions } from "../dispatch.js";
import { createHostSessionFixture, hostUnitPorts, withPiEvents } from "./fixtures/pi-events.js";

it("registers one turn_end handler for the host extension", async () => {
  const root = mkdtempSync(join(tmpdir(), "turn-end-host-"));
  const previous = paths.globalRoot;
  onTestFinished(() => { clearActions(); paths.globalRoot = previous; vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  paths.globalRoot = root;
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
  const pi = withPiEvents({
    registerTool() {},
    on(name: string, handler: (...args: any[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      return () => { hooks.set(name, (hooks.get(name) ?? []).filter(current => current !== handler)); };
    },
  });
  await spiderExtension(pi as never, hostUnitPorts);
  expect(hooks.get("turn_end")).toHaveLength(1);
});

it("keeps one handler after intercom starts", async () => {
  const root = mkdtempSync(join(tmpdir(), "turn-end-intercom-"));
  const previous = paths.globalRoot;
  paths.globalRoot = root;
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const host = createHostSessionFixture({ cwd: root, sessionId: "turn-end" });
  onTestFinished(async () => {
    try { for (const stop of host.hooks.get("session_shutdown") ?? []) await stop({ reason: "quit" }, host.ctx); }
    finally { clearActions(); paths.globalRoot = previous; vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
  });
  await spiderExtension(host.pi as never, hostUnitPorts);
  const pi = host.pi as unknown as ExtensionAPI;
  for (const start of [...host.hooks.get("session_start") ?? []]) {
    await start({ reason: "startup" }, host.ctx);
    if (pi.getAllTools().some(tool => tool.name === "intercom")) break;
  }
  expect(pi.getAllTools().some(tool => tool.name === "intercom")).toBe(true);
  expect(host.hooks.get("turn_end")).toHaveLength(1);
});
