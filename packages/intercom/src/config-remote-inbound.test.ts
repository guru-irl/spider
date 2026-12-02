import test, { testTmpDir } from "./test-support.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getConfigPath, loadConfig, loadRemoteInboundPolicy } from "./config.js";

async function withAgentDir<T>(agentDir: string, fn: () => T | Promise<T>): Promise<T> {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await fn();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
}

test("remoteInbound defaults to all and is independent of inboundTrigger", async () => {
  const root = mkdtempSync(join(testTmpDir(), "i-"));
  const intercomDir = join(root, "intercom");
  try {
    await withAgentDir(root, () => {
      assert.equal(loadConfig().remoteInbound, "all");
      assert.equal(loadRemoteInboundPolicy(intercomDir), "all");
      mkdirSync(intercomDir);
      writeFileSync(getConfigPath(intercomDir), JSON.stringify({ inboundTrigger: "never", remoteInbound: "replies" }));
      assert.equal(loadConfig().inboundTrigger, "never");
      assert.equal(loadConfig().remoteInbound, "replies");
      assert.equal(loadRemoteInboundPolicy(intercomDir), "replies");
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("remoteInbound rejects invalid and unreadable policy instead of using the default", async () => {
  const root = mkdtempSync(join(testTmpDir(), "i-"));
  const intercomDir = join(root, "intercom");
  const config = getConfigPath(intercomDir);
  try {
    await withAgentDir(root, () => {
      mkdirSync(intercomDir);
      writeFileSync(config, JSON.stringify({ remoteInbound: null }));
      assert.throws(() => loadConfig(), /"remoteInbound" must be "all" or "replies"/);
      assert.throws(() => loadRemoteInboundPolicy(intercomDir), /"remoteInbound" must be "all" or "replies"/);
      rmSync(config);
      symlinkSync(join(root, "absent.json"), config);
      assert.throws(() => loadRemoteInboundPolicy(intercomDir), /Failed to load intercom config/);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
