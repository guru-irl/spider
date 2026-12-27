import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sweepOldMoveCopies } from "../relocate/move-copies";
import * as artifacts from "../artifacts";
import * as staging from "../staging";
import { sessionArtifactForMove } from "../relocate/journal";
import type { RoamConfig } from "../contracts";

async function sweepBox(root: string, config: RoamConfig) {
  await sweepOldMoveCopies(root, { ...config, role: "box", machineId: destination, peers: [] }, Date.now() + config.limits.retentionMs + 10_000);
}

it("reports a missing box copy on retry and can undo without losing the source conversation", async () => {
  const f = await contextRelocateFixture();
  const departure = await f.relocate();
  if (!departure.ok) throw new Error(`Expected departure: ${JSON.stringify(departure)}`);
  expect(departure.value.home.machineId).toBe(destination);
  if (!departure.value.moveId) throw new Error("Expected a move ID");
  expect(f.target.options.journal.lookupOperation!(departure.value.moveId)?.state).toBe("pending");
  const original = readFileSync(f.boxTranscript);
  let captured = false;
  f.hooks(async (input, run) => {
    if (input.kind !== "capture") return run();
    const reply = await run();
    captured = true;
    throw new Error("Lost capture reply");
  });
  const failed = await f.relocate(mac);
  if (failed.ok || !failed.moveId) throw new Error(`Expected interrupted capture: ${JSON.stringify(failed)}`);
  expect(captured).toBe(true);
  const artifact = sessionArtifactForMove(failed.moveId);
  const root = join(f.box.root, "roam", "staging");
  expect(existsSync(join(root, "outgoing", artifact))).toBe(true);
  await sweepBox(f.box.root, f.config);
  expect(existsSync(join(root, "outgoing", artifact))).toBe(false);
  f.hooks(undefined);
  const retry = await f.relocate(mac);
  expect(retry).toMatchObject({ ok: false, refusal: { code: "transfer-failed" } });
  if (retry.ok) throw new Error("Expected a retry refusal");
  expect(retry.refusal.message).toMatch(/artifact.*(missing|unavailable)/i);
  expect(retry.refusal.message).not.toMatch(/ENOENT/i);
  expect(retry.refusal.nextStep).toMatch(/undo.*source machine/i);
  expect(retry.refusal.nextStep).not.toMatch(/retry after restoring/i);
  expect(readFileSync(f.boxTranscript)).toEqual(original);
  const undo = await f.relocate(destination);
  expect(undo).toMatchObject({ ok: true, value: { disposition: "undone", home: { state: "running", machineId: destination } } });
  expect(await f.runtime.homes.read(id)).toMatchObject({ state: "running", machineId: destination });
  expect(readFileSync(f.boxTranscript)).toEqual(original);
});

it.each(["spawn missing-helper ENOENT", "ENOENT: no such file or directory, open '/unrelated/config'"])(
  "does not misdiagnose an unrelated missing path as a missing staged copy: %s", async reason => {
  const f = await contextRelocateFixture();
  expect(await f.relocate()).toMatchObject({ ok: true });
  f.hooks(async (input, run) => {
    if (input.kind !== "capture") return run();
    await run(); throw new Error("Lost capture reply");
  });
  const failed = await f.relocate(mac);
  if (failed.ok || !failed.moveId) throw new Error("Expected interrupted capture");
  f.hooks(undefined);
  const originalPull = artifacts.pullArtifact;
  const pull = vi.spyOn(artifacts, "pullArtifact").mockImplementation((peer, manifest, ports) => manifest.kind === "session"
    ? Promise.resolve({ code: 3, reason, operationId: "fixture", home: null, epoch: null, repairCommand: null, value: null })
    : originalPull(peer, manifest, ports));
  const retry = await f.relocate(mac);
  if (retry.ok) throw new Error("Expected a transfer failure");
  expect(pull.mock.calls.some(([, manifest]) => manifest.kind === "session")).toBe(true);
  expect(retry).toMatchObject({ step: "pull-source" });
  expect(retry.refusal.message).not.toMatch(/staged artifact.*unavailable/i);
  expect(retry.refusal.nextStep).not.toMatch(/undo/i);
});

it("does not give missing-copy advice for an unrelated destination ENOENT", async () => {
  const f = await contextRelocateFixture();
  f.hooks(async (input, run) => input.kind === "stage-transcript"
    ? { ok: false, refusal: { code: "transfer-failed", message: "Fixture refusal.", nextStep: "Retry." } } : run());
  const failed = await f.relocate(destination);
  if (failed.ok || !failed.moveId) throw new Error("Expected interrupted installation");
  await sweepBox(f.box.root, f.config);
  let injected = false;
  f.hooks(async (input, run) => {
    if (input.kind !== "stage-transcript") return run();
    const original = staging.openOutgoingStaging;
    const fault = vi.spyOn(staging, "openOutgoingStaging").mockImplementation((root, ...args) => {
      if (root === join(f.box.root, "roam", "staging")) {
        injected = true;
        throw Object.assign(new Error("ENOENT: unrelated config"), { code: "ENOENT" });
      }
      return original(root, ...args);
    });
    try { return await run(); } finally { fault.mockRestore(); }
  });
  const retry = await f.relocate(destination);
  if (retry.ok) throw new Error("Expected an installation failure");
  expect(injected).toBe(true);
  expect(retry.refusal.message).not.toMatch(/staged artifact.*unavailable/i);
  expect(retry.refusal.nextStep).not.toMatch(/undo/i);
});

it("leaves the box's move operations pending after successful moves in both directions", async () => {
  const f = await contextRelocateFixture(), root = join(f.box.root, "roam", "staging");
  const departure = await f.relocate(destination);
  if (!departure.ok || !departure.value.moveId) throw new Error(`Expected departure: ${JSON.stringify(departure)}`);
  expect(f.target.options.journal.lookupOperation!(departure.value.moveId)?.state).toBe("pending");
  expect(existsSync(join(root, "incoming", mac, "artifacts", sessionArtifactForMove(departure.value.moveId)))).toBe(true);
  expect(existsSync(join(root, "outgoing", departure.value.moveId))).toBe(true);
  const arrival = await f.relocate(mac);
  if (!arrival.ok || !arrival.value.moveId) throw new Error(`Expected return: ${JSON.stringify(arrival)}`);
  expect(f.target.options.journal.lookupOperation!(arrival.value.moveId)?.state).toBe("pending");
  expect(existsSync(join(root, "outgoing", sessionArtifactForMove(arrival.value.moveId)))).toBe(true);
});

it("reports a missing destination copy and can undo on the intact source", async () => {
  const f = await contextRelocateFixture();
  const original = readFileSync(f.file);
  f.hooks(async (input, run) => input.kind === "stage-transcript"
    ? { ok: false, refusal: { code: "transfer-failed", message: "Fixture refusal.", nextStep: "Retry." } }
    : run());
  const failed = await f.relocate(destination);
  if (failed.ok || !failed.moveId) throw new Error(`Expected interrupted installation: ${JSON.stringify(failed)}`);
  const root = join(f.box.root, "roam", "staging");
  const artifact = sessionArtifactForMove(failed.moveId);
  await sweepBox(f.box.root, f.config);
  expect(existsSync(join(root, "incoming", mac, "artifacts", artifact))).toBe(false);
  f.hooks(undefined);
  const retry = await f.relocate(destination);
  expect(retry).toMatchObject({ ok: false });
  if (retry.ok) throw new Error("Expected a retry refusal");
  expect(retry.refusal.message).toMatch(/artifact.*(missing|unavailable)/i);
  expect(retry.refusal.nextStep).toMatch(/undo.*source machine/i);
  expect(retry.refusal.nextStep).not.toMatch(/retry.*same.*target/i);
  expect(readFileSync(f.file)).toEqual(original);
  const undo = await f.relocate(mac);
  expect(undo).toMatchObject({ ok: true, value: { disposition: "undone", home: { state: "running", machineId: mac } } });
  expect(await f.runtime.homes.read(id)).toMatchObject({ state: "running", machineId: mac });
  expect(readFileSync(f.file)).toEqual(original);
});
