import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { parseBoxOrigin } from "../relocate/box-origin";
import { planBoxLanding } from "../relocate/box-landing";
import type { RelocateAdapterOptions, SessionId } from "../relocate/types";

const machine = "22222222-2222-4222-8222-222222222222", hub = "11111111-1111-4111-8111-111111111111";
const id = "ac14a867-7941-4717-8111-f8cfbf092ce0" as SessionId;
const stores = ["worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690", "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
const candidate = parseBoxOrigin({ placement: { version: 1, sessionId: id, machineId: machine, historyMachine: machine,
  logicalPath: ["workspaces", "fresh", "sub"], cwd: "/home/box/workspaces/fresh/sub", file: "/home/box/sessions/a.jsonl", stores, nativeOrigin: null },
  folder: { path: "/home/box/workspaces/fresh/sub", dev: "1", ino: "2" }, file: { path: "/home/box/sessions/a.jsonl", dev: "1", ino: "3" },
  owner: { pid: 123, startIdentity: "start" }, stopped: false, birth: { project: ["workspaces", "fresh"], worktree: grant, repo: grant } }, id, machine);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); vi.unstubAllEnvs(); });
function fixture() {
  const global = createReplica("global", hub); cleanups.push(global.close);
  const home = join(global.root, "home"), parent = join(home, "workspaces"); mkdirSync(parent, { recursive: true, mode: 0o700 });
  vi.stubEnv("HOME", home);
  const options = { root: global.root, globalDb: global.db, config: { machineId: hub } } as RelocateAdapterOptions;
  return { global, home, parent, options };
}

it("predicts the project and cwd without making directories or catalog writes", () => {
  const f = fixture(), before = f.global.db.prepare("SELECT * FROM roam_cursors ORDER BY peer_machine,peer_stream").all();
  expect(planBoxLanding(candidate, f.options)).toEqual({ root: join(f.parent, "fresh"), cwd: join(f.parent, "fresh", "sub"), create: true });
  expect(readdirSync(f.parent)).toEqual([]);
  expect(f.global.db.prepare("SELECT * FROM roam_cursors ORDER BY peer_machine,peer_stream").all()).toEqual(before);
});
it("selects a separate folder if the original exists, and refuses an occupied alternate", () => {
  const f = fixture(); mkdirSync(join(f.parent, "fresh")); writeFileSync(join(f.parent, "fresh", "mine"), "keep");
  const alternate = join(f.parent, "fresh-roam-2543beea");
  expect(planBoxLanding(candidate, f.options)).toEqual({ root: alternate, cwd: join(alternate, "sub"), create: true });
  symlinkSync(join(f.parent, "fresh"), alternate);
  expect(() => planBoxLanding(candidate, f.options)).toThrow(/fresh-roam-2543beea/);
  expect(readdirSync(join(f.parent, "fresh"))).toEqual(["mine"]);
});
it("names a missing parent and does not create it", () => {
  const f = fixture();
  const other = { ...candidate, birth: { ...candidate.birth!, project: ["missing", "fresh"] as [string, ...string[]] },
    placement: { ...candidate.placement, logicalPath: ["missing", "fresh", "sub"] as [string, ...string[]] } };
  expect(() => planBoxLanding(other, f.options)).toThrow(join(f.home, "missing"));
  expect(readdirSync(f.home)).toEqual(["workspaces"]);
});
it("refuses to create inside an existing Git root", () => {
  const f = fixture(); mkdirSync(join(f.home, ".git"));
  expect(() => planBoxLanding(candidate, f.options)).toThrow(/project/i);
  expect(readdirSync(f.parent)).toEqual([]);
});
it("refuses a folded lookalike instead of silently choosing a different name", () => {
  const f = fixture(); mkdirSync(join(f.parent, "Fresh"));
  expect(() => planBoxLanding(candidate, f.options)).toThrow(/similar/i);
  expect(readdirSync(f.parent)).toEqual(["Fresh"]);
});
