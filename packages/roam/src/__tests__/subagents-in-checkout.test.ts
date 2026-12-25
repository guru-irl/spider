import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as handoff from "@spider/herdr/jobs/handoff";

const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("node:child_process", async original => {
  const child = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...child, execFile: Object.assign(child.execFile.bind(null), { [promisify.custom]: list }) };
});
import { locklessPiInCheckout } from "../relocate/local-process";

const uid = process.getuid!(), pi = 83009, supervisor = 83010, exited = 83020;
let checkout: string;
beforeEach(() => { checkout = mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), "beside-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(checkout, { recursive: true, force: true }); });

/** One Pi of another session, below its supervisor, in the checkout of the moving session. */
async function scan(platform: "linux" | "darwin", supervisorName: string, change?: "exits-during-check" | "other-pi-exits") {
  const directory = join(checkout, "run");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, "state.json"), JSON.stringify({ version: 1, directory, sessionId: "other",
    supervisorPid: supervisor, supervisorStartTime: "s", childPid: pi, childStartTime: "c" }), { mode: 0o600 });
  let gone = false;
  vi.spyOn(handoff, "processStartIdentity").mockImplementation(pid => pid === pi ? gone ? null : "c" : pid === supervisor ? "s" : null);
  list.mockImplementation(async (binary: string, argv: string[]) => {
    if (binary === "/bin/ps" && argv.includes("-A")) return { stderr: "", stdout: ` ${pi} ${supervisor} ${pi} ${uid} S pi\n` +
      ` ${supervisor} 1 ${supervisor} ${uid} S ${supervisorName}\n` + (change === "other-pi-exits" ? ` ${exited} 1 ${exited} ${uid} S pi\n` : "") };
    if (binary === "/bin/ps") {
      gone = change === "exits-during-check";
      return { stderr: "", stdout: `/fixture/node /fixture/subagent-supervisor.mjs ${directory}/request.json\n` };
    }
    const stdout = `p${pi}\0fcwd\0n${checkout}\0\n`;
    // lsof exits with 1 when any listed process is gone, but still reports the others.
    if (change === "other-pi-exits") throw Object.assign(new Error("lsof"), { code: 1, stdout, stderr: "" });
    return { stdout, stderr: "" };
  });
  return locklessPiInCheckout(checkout, { lockRoot: join(checkout, "herdr"), sessionId: "moving" }, { platform, readCwd: async () => checkout });
}

it.each(["node", "MainThread", "node-MainThread"])("recognizes a supervisor that Linux lists as %s", async name => {
  expect(await scan("linux", name)).toEqual([]);
});
it.each(["linux", "darwin"] as const)("ignores a subagent that exits during the check on %s", async platform => {
  expect(await scan(platform, "/fixture/node", "exits-during-check")).toEqual([]);
});
it("still reads the other working folders when a Pi exits before lsof runs", async () => {
  expect(await scan("darwin", "/fixture/node", "other-pi-exits")).toEqual([]);
});
