import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { buildFixture } from "../../../../scripts/test-bundle";
import { admittedSessions, recordJoinedPair } from "../unplanned-join";

it("retains admission when the process dies before sync", async () => {
  const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
  const stream = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", key = "worktree:fixture-repo:fixture-workspace" as const;
  const f = createReplica("global", hub);
  onTestFinished(() => f.close());
  recordJoinedPair(f.db, box, key, stream, 2);
  const output = join(f.root, "admission-crash.mjs");
  await buildFixture({ entryPoints: [resolve("packages/roam/src/__tests__/fixtures/session-admission-crash.ts")], outfile: output,
    external: ["better-sqlite3"] });
  const child = spawnSync(process.execPath, [output, JSON.stringify({ file: f.db.raw.name, machine: box, key, stream })],
    { encoding: "utf8", env: process.env, timeout: 30000 });
  expect(child.signal, child.stderr).toBe("SIGKILL");
  const reopened = openDb(f.db.raw.name, { fileMustExist: true });
  try { expect(admittedSessions(reopened, box, key, stream)).toEqual({ root: { rows: 4, ledger: 5 } }); }
  finally { reopened.close(); }
}, 60_000);
