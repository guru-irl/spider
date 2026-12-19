import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { collectOffline } from "../ledger-upgrade-inventory";

const MACHINE = "11111111-1111-4111-8111-111111111111";
const RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TIME = "2026-01-01T00:00:00.000Z";

function fixture() {
  const global = createReplica("global", MACHINE);
  global.db.close();
  renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const outside = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "collector-limits-"));
  onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
  const root = join(global.root, "agent-tmp");
  mkdirSync(root);
  const source = { version: 1 as const, machine: MACHINE, globalRoot: global.root,
    projects: [], repos: [], transcriptRoots: [root], additional: [] };
  const collect = () => collectOffline(source, { cohort: "fixture", scratchRoot: outside });
  const header = (id: string) => JSON.stringify({ type: "session", version: 3, id, cwd: global.root, timestamp: TIME });
  return { global, root, source, collect, header };
}

it("skips terminal capture JSONL while retaining a real child transcript", () => {
  const f = fixture();
  const dir = join(f.root, "subagent-sessions", RUN);
  mkdirSync(dir, { recursive: true });
  const child = join(dir, `${RUN}.jsonl`);
  writeFileSync(child, `${f.header("child")}\n`);
  writeFileSync(join(f.root, "integer.jsonl"), '{"t":726,"s":"out","line":"work","plain":"work"}\n');
  writeFileSync(join(f.root, "fraction.jsonl"), '{"t":1713.5,"s":"out","line":"work","plain":"work"}\n');
  const part = f.collect();
  expect(part.headers).toEqual([expect.objectContaining({ path: child, id: "child" })]);
  expect(part.errors.filter(error => error.code.startsWith("transcript"))).toEqual([]);
});

it("does not traverse unrelated worktrees or node_modules under an agent temp root", () => {
  const f = fixture(), other = join(f.root, "worktree");
  mkdirSync(join(other, "node_modules"), { recursive: true });
  writeFileSync(join(other, "node_modules", "output.jsonl"), '{"t":1.5}\n');
  const original = fs.readdirSync;
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((path: Parameters<typeof fs.readdirSync>[0], ...args: unknown[]) => {
    if (path === other) throw new Error("Unrelated worktree was traversed");
    return (original as (...values: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const part = f.collect();
  expect(part.errors.filter(error => error.code.startsWith("transcript"))).toEqual([]);
});

it("does not duplicate a transcript when listed roots overlap", () => {
  const f = fixture(), dir = join(f.root, "subagent-sessions", RUN);
  mkdirSync(dir, { recursive: true });
  const child = join(dir, `${RUN}.jsonl`);
  writeFileSync(child, `${f.header("child")}\n`);
  f.source.transcriptRoots.push(f.root);
  const part = f.collect();
  expect(part.headers).toEqual([expect.objectContaining({ path: child })]);
});

it("holds a session whose valid header is followed by corrupt JSONL", () => {
  const f = fixture(), file = join(f.root, "session.jsonl");
  writeFileSync(file, `${f.header("session")}\n{"type":"message"\n`);
  const part = f.collect();
  expect(part.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "transcript-unreadable", path: file })]));
});
