import { boxBorn, BOX } from "./relocate-box-origin-linked-fixture";
import { existsSync, lstatSync, mkdirSync, renameSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readLocal } from "@spider/db-core/roam/local-state";
import { parseBoxOrigin, previewBoxOriginLanding } from "../relocate/box-origin";
import { planBoxLanding, reserveBoxLanding } from "../relocate/box-landing";

vi.mock("@spider/db-core/roam/repo-map", async load => ({ ...await load<typeof import("@spider/db-core/roam/repo-map")>(),
  publishFreshLink: () => { throw new Error("injected publication interruption"); } }));

it.each(["root", "state"] as const)("retains the claimed folder and rejects a replaced %s inode", async replacement => {
  const { f, id, project, file, pid, startIdentity } = await boxBorn();
  const folder = lstatSync(project, { bigint: true }), transcript = lstatSync(file, { bigint: true });
  const stores = ["worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690", "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
  const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
  const candidate = parseBoxOrigin({ placement: { version: 1, sessionId: id, machineId: BOX, historyMachine: BOX,
    logicalPath: ["workspaces", "project"], cwd: project, file, stores, nativeOrigin: null },
    folder: { path: project, dev: String(folder.dev), ino: String(folder.ino) },
    file: { path: file, dev: String(transcript.dev), ino: String(transcript.ino) }, stopped: false, owner: { pid, startIdentity },
    birth: { project: ["workspaces", "project"], worktree: grant, repo: grant } }, id, BOX);
  const options = f.hub.options, chosen = planBoxLanding(candidate, options);
  expect(() => reserveBoxLanding(candidate, options)).toThrow("injected publication interruption");
  expect(existsSync(join(chosen.root, ".spider"))).toBe(true);
  const reservation = readLocal(options.globalDb, "box-landing", stores[0]);
  expect(reservation).toBeDefined();
  expect(planBoxLanding(candidate, options).root).toBe(chosen.root);
  expect(previewBoxOriginLanding(candidate, options)).toBe(chosen.cwd);
  expect(readLocal(options.globalDb, "box-landing", stores[0])).toEqual(reservation);
  const victim = replacement === "root" ? chosen.root : join(chosen.root, ".spider");
  renameSync(victim, `${victim}-displaced`);
  mkdirSync(victim); writeFileSync(join(victim, "mine"), "preserve me");
  expect(() => reserveBoxLanding(candidate, options)).toThrow(/changed|replaced|reservation/i);
  expect(readFileSync(join(victim, "mine"), "utf8")).toBe("preserve me");
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("does not adopt an unproved folder after a crash before its inode was recorded", async () => {
  const { f, id, project, file, pid, startIdentity } = await boxBorn();
  const folder = lstatSync(project, { bigint: true }), transcript = lstatSync(file, { bigint: true });
  const stores = ["worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690", "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
  const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
  const candidate = parseBoxOrigin({ placement: { version: 1, sessionId: id, machineId: BOX, historyMachine: BOX,
    logicalPath: ["workspaces", "new"], cwd: project, file, stores, nativeOrigin: null },
    folder: { path: project, dev: String(folder.dev), ino: String(folder.ino) },
    file: { path: file, dev: String(transcript.dev), ino: String(transcript.ino) }, stopped: false, owner: { pid, startIdentity },
    birth: { project: ["workspaces", "new"], worktree: grant, repo: grant } }, id, BOX);
  const options = f.hub.options, first = planBoxLanding(candidate, options);
  options.globalDb.exec(`CREATE TRIGGER interrupt_landing BEFORE INSERT ON roam_cursors
    WHEN NEW.peer_stream LIKE 'spider-local:box-landing:%' BEGIN SELECT RAISE(FAIL, 'injected catalog failure'); END`);
  expect(() => reserveBoxLanding(candidate, options)).toThrow("injected catalog failure");
  options.globalDb.exec("DROP TRIGGER interrupt_landing");
  expect(existsSync(first.root)).toBe(true);
  const next = planBoxLanding(candidate, options);
  expect(next.root).toBe(`${first.root}-roam-2543beea`);
  expect(() => reserveBoxLanding(candidate, options)).toThrow("injected publication interruption");
  expect(existsSync(join(next.root, ".spider"))).toBe(true);
  expect(existsSync(join(first.root, ".spider"))).toBe(false);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
