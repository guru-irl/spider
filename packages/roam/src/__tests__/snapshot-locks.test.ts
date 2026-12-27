import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "@spider/db-core";
import { expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/snapshot-locks.mjs", import.meta.url));
// Load the real checkout sources, not a built bundle. Node needs a resolver for
// the extensionless relative TypeScript imports used by the workspace packages.
const sourceResolver = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !context.parentURL?.endsWith(".ts") ||
          !/^\\.\\.?\\//.test(specifier)) throw error;
      return next(specifier.replace(/\\.js$/, "") + ".ts", context);
    }
  } });
`)}`;

type Sidecar = { id: string; links: number } | null;
type Child = { child: ChildProcess; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> };

function launch(root: string, file: string, role: string): Child {
  const child = fork(fixture, [role, file], {
    execArgv: ["--import", sourceResolver],
    env: {
      HOME: root, TMPDIR: root, TMP: root, TEMP: root, VITEST: "true",
      SPIDER_TEST_FIXTURE_CHECKOUT: process.cwd(), SPIDER_GLOBAL_ROOT: join(root, "global"),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.on("error", error => { stderr += String(error); });
  const exited = new Promise<Awaited<Child["exited"]>>(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  return { child, exited };
}

async function report({ child, exited }: Child): Promise<Sidecar[]> {
  return Promise.race([
    once(child, "message").then(([message]) => message as Sidecar[]),
    exited.then(exit => { throw new Error(`Writer exited before reporting: ${JSON.stringify(exit)}`); }),
  ]);
}

it.for([
  ["control", "keeps the writer's sidecars when a second process closes normally"],
  ["snapshot", "keeps the writer's sidecars when a second process closes after diagnostics"],
  ["reuse", "keeps the reader's index lock when unchanged facts are reused"],
])("%s: %s", async ([role], { onTestFinished }) => {
  const root = mkdtempSync(join(paths.scratch("worktree", process.cwd()), "snapshot-locks-"));
  const children: Child[] = [];
  onTestFinished(async () => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(children.map(({ exited }) => exited));
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, "source.db");
  const writer = launch(root, file, role);
  children.push(writer);
  const before = await report(writer);
  expect(before).toEqual([
    { id: expect.any(String), links: 1 },
    { id: expect.any(String), links: 1 },
  ]);
  const closer = launch(root, file, role === "reuse" ? "checkpoint" : "closer");
  children.push(closer);
  const exit = await closer.exited;
  expect(exit, "the second process must read the row and close normally").toMatchObject({ code: 0, signal: null });
  const observed = report(writer);
  writer.child.send("observe");
  const held = await observed;
  const named = ["-wal", "-shm"].map(suffix => {
    const stat = statSync(file + suffix, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : null;
  });
  expect(held.map(sidecar => sidecar?.id), "the writer is still holding both original inodes").toEqual(before.map(sidecar => sidecar?.id));
  expect(named, JSON.stringify({ writer: writer.child.pid, closer: closer.child.pid, before, held })).toEqual(before.map(sidecar => sidecar?.id));
});
