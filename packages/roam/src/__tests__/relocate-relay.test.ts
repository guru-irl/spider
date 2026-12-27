import { expect, it, vi } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { readPlan, readRelease } from "@spider/db-core/roam/upgrade-state";
import { homeHistory } from "@spider/db-core/roam/upgrade-history";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OTHER, PARENT, convertedFixture } from "./relocate-converted-fixture";

it("relays a released agent between original holders without starting it on the hub", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  const pins = readPlan(f.hub.options.globalDb).holders.filter(pin => pin.key === WORK_KEY).map(pin => pin.machine).sort();
  expect(pins).toEqual([HUB, BOX, OTHER].sort());
  const release = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT);
  expect(release).toBeDefined();
  const proofs: unknown[] = [];
  f.onCall((kind, operation) => {
    if (kind === "data" && operation?.kind === "ledger-proof") {
      const step = operation.args.step as { kind: string; receiver: { machine: string }; cuts?: { through: number }[] };
      proofs.push({ kind: step.kind, machine: step.receiver.machine, through: step.cuts?.[0]?.through });
    }
  });
  f.onReply((kind, reply) => {
    if (kind === "data" && proofs.length && !Object.hasOwn(proofs.at(-1) as object, "reply")) {
      const result = reply as { value?: { outcome?: { code: number; reason: string } }; refusal?: { message: string } };
      Object.assign(proofs.at(-1) as object, { reply: result.value?.outcome && { code: result.value.outcome.code, reason: result.value.outcome.reason } || result.refusal });
    }
  });
  const first = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(first, JSON.stringify({ first, proofs })).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  // Conversation files the hub holds for a move, in either direction.
  const staged = () => {
    const root = join(f.hub.options.root, "roam", "staging");
    return [join(root, "outgoing"), ...[HUB, BOX, OTHER].map(machine => join(root, "incoming", machine, "artifacts"))]
      .flatMap(folder => existsSync(folder) ? readdirSync(folder).map(name => join(folder, name)) : [])
      .filter(path => /^(tail-)?session-|^v0-/.test(basename(path)));
  };
  expect(staged()).toEqual([]);
  const journal = f.hub.options.journal, record = journal.record.bind(journal), held: number[] = [];
  vi.spyOn(journal, "record").mockImplementation((moveId, action, data) => {
    if (action === "done" && (data.result as { disposition?: string } | undefined)?.disposition) held.push(staged().length);
    return record(moveId, action, data);
  });
  const before = f.launches.length;
  f.onStop(id => { if (id === PARENT) expect((f.owners.get(id) ?? []).length).toBeLessThanOrEqual(1); });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.launches.slice(before).filter(item => item.id === PARENT).map(item => item.machine)).toEqual([OTHER]);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([OTHER]);
  // The stop on the hub keeps its files for the second leg; both legs' files go at the end.
  expect(held).toHaveLength(2);
  expect(held[0]).toBeGreaterThan(0);
  expect(held[1]).toBeGreaterThan(held[0]);
  expect(staged()).toEqual([]);
  const finalRelease = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT);
  expect(finalRelease).toEqual({ ...release, tip: expect.objectContaining({ count: release!.tip.count + 6 }) });
  // Each leg appends home changes; the full chain must extend the old release.
  expect(homeHistory(f.hub.options.globalDb, HUB, PARENT, release!.tip)).toEqual(finalRelease!.tip);
}, 90_000);
