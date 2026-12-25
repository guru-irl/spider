import { describe, expect, it } from "vitest";
import { parseBoxOrigin, sameOrigin } from "../relocate/box-origin";
import type { SessionId } from "../relocate/types";

const id = "ac14a867-7941-4717-8111-f8cfbf092ce0" as SessionId;
const machine = "22222222-2222-4222-8222-222222222222";
const repo = "56c43d2d-2f98-4a3e-905a-f04e652ec883";
const work = "85702f0f-bbf7-4e51-9a9f-a82e8becc690";
const proof = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
function origin() {
  return { placement: { version: 1, sessionId: id, machineId: machine, historyMachine: machine,
    logicalPath: ["workspaces", "fresh", "sub"], cwd: "/home/box/workspaces/fresh/sub", file: "/home/box/sessions/a.jsonl",
    stores: [`worktree:${repo}:${work}`, `repo:${repo}`], nativeOrigin: null },
    folder: { path: "/home/box/workspaces/fresh/sub", dev: "1", ino: "2" },
    file: { path: "/home/box/sessions/a.jsonl", dev: "1", ino: "3" }, stopped: false,
    owner: { pid: 123, startIdentity: "start" },
    birth: { project: ["workspaces", "fresh"], worktree: { ...proof }, repo: { ...proof } } };
}

describe("box-born origin wire proof", () => {
  it("accepts a project prefix and still accepts the old five-field origin", () => {
    const value = origin();
    expect(parseBoxOrigin(value, id, machine)).toEqual(value);
    const { birth: _, ...old } = value;
    expect(parseBoxOrigin(old, id, machine)).toEqual(old);
  });
  it("accepts a new worktree beside an already linked legacy repository", () => {
    const value = origin();
    value.placement.stores = [`worktree:fixture-repo:${work}`, "repo:fixture-repo"];
    delete (value.birth as { repo?: typeof proof }).repo;
    expect(parseBoxOrigin(value, id, machine)).toEqual(value);
  });
  it("rejects malformed, unrelated or extra birth evidence", () => {
    const values: unknown[] = [];
    for (const change of [
      (x: ReturnType<typeof origin>) => { x.birth.project = ["workspaces", "other"]; },
      (x: ReturnType<typeof origin>) => { x.birth.worktree.root = "another-session" as SessionId; },
      (x: ReturnType<typeof origin>) => { x.birth.repo.stream = "bad-stream"; },
      (x: ReturnType<typeof origin>) => { x.birth.worktree.instance = "short"; },
      (x: ReturnType<typeof origin>) => { x.birth.worktree.nonce = "bad-nonce"; },
      (x: ReturnType<typeof origin>) => { x.placement.stores[0] = "worktree:other:work"; },
      (x: ReturnType<typeof origin>) => { Object.assign(x.birth.worktree, { extra: true }); },
      (x: ReturnType<typeof origin>) => { Object.assign(x.birth, { extra: true }); },
    ]) { const value = origin(); change(value); values.push(value); }
    for (const value of values) expect(() => parseBoxOrigin(value, id, machine)).toThrow();
  });
  it("does not treat a changed birth proof as the same origin", () => {
    const a = origin(), b = origin(); b.birth.worktree.nonce = "b2122b59-faf7-4f4d-bb65-416827c25314";
    expect(sameOrigin(parseBoxOrigin(a, id, machine), parseBoxOrigin(b, id, machine))).toBe(false);
  });
});
