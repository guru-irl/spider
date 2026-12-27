import { contextRelocateFixture, destination } from "./fixtures/stopped-relocate";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pullArtifact, stageArtifact } from "../artifacts";
import { sweepOldMoveCopies } from "../relocate/move-copies";
import { acquireSweepLease } from "../staging";
import { sessionArtifactForMove } from "../relocate/journal";
import type { RelocateId } from "../relocate/types";

it("fails an old in-flight pull safely if box cleanup removes its copy", async () => {
  const f = await contextRelocateFixture(), boxRoot = join(f.box.root, "roam", "staging"), hubRoot = join(f.hub.root, "roam", "staging");
  const original = readFileSync(f.file), moveId = "v0-00000000-0000-4000-8000-000000000001" as RelocateId;
  const artifact = await stageArtifact(f.file, "session", f.config.limits, { root: boxRoot, artifactId: sessionArtifactForMove(moveId) });
  let entered!: () => void, resume!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { resume = resolve; });
  const transport = { ...f.runtime.options.transport, async resolve(peer: typeof f.config.peers[number]) { return peer; },
    async read(_peer: typeof f.config.peers[number], path: string) { entered(); await held; return readFileSync(path); } };
  const pull = pullArtifact(f.config.peers[0], artifact, { root: hubRoot, limits: f.config.limits, journal: f.runtime.options.journal,
    transport, operationId: `${moveId}-pull-session`, movePriority: true });
  await reached;
  const hubLease = acquireSweepLease(hubRoot, f.config.limits.peerConcurrency);
  const boxLease = acquireSweepLease(boxRoot, f.config.limits.peerConcurrency);
  expect(hubLease).toBeNull();
  expect(boxLease).not.toBeNull();
  boxLease?.();
  const box = { ...f.config, role: "box", machineId: destination, peers: [] } as const;
  try { await sweepOldMoveCopies(f.box.root, box, Date.now() + f.config.limits.retentionMs + 10_000); }
  finally { resume(); }
  const result = await pull;
  expect(existsSync(join(boxRoot, "outgoing", artifact.id))).toBe(false);
  expect(result).toMatchObject({ code: 3, reason: expect.stringMatching(/ENOENT|no such file/i) });
  expect(readFileSync(f.file)).toEqual(original);
});
