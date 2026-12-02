import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveProject, setGlobalDbPathForTests } from "@spider/db-core";
import { cleanupScratch, scratchDbPath } from "@spider/db-core/testutil";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveTarget } from "../conversations/target.js";

let cwd: string;
beforeEach(() => {
  const global = scratchDbPath("conversation-target");
  setGlobalDbPathForTests(global);
  const scratch = realpathSync(dirname(global));
  vi.stubEnv("GIT_CEILING_DIRECTORIES", scratch);
  cwd = realpathSync(mkdtempSync(join(scratch, "checkout-")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  setGlobalDbPathForTests(null);
  cleanupScratch();
});

it("keeps a folder outside Git in its own repo store", () => {
  const target = resolveTarget(cwd);
  expect(target?.directories).toEqual([cwd]);
  const db = target!.open();
  try {
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'conversation_messages'").all()).toEqual([{ name: "conversation_messages" }]);
  } finally { db.close(); }
  expect(existsSync(join(cwd, ".spider", "repo.db"))).toBe(true);
});

it("opens the conversation tables and includes the registered checkout in its session sweep", () => {
  execFileSync("git", ["init", "-q", cwd]);
  resolveProject(cwd);

  const target = resolveTarget(cwd);
  expect(target?.directories).toContain(cwd);
  const db = target!.open();
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('conversation_messages', 'conversation_fts')").all();
    expect(tables).toEqual(expect.arrayContaining([{ name: "conversation_messages" }, { name: "conversation_fts" }]));
  } finally { db.close(); }
});

it("lets unrelated project resolution errors reach the worker", () => {
  expect(() => resolveTarget(join(cwd, "missing"))).toThrow(expect.objectContaining({ code: "ENOENT" }));
});
