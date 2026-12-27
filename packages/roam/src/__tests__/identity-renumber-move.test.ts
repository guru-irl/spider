import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { convertedFixture, PARENT, sessionData } from "./relocate-converted-fixture";

const renamed = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statSync: ((path, options) => {
    const stat = fs.statSync(path, options as { bigint: true });
    if (typeof path !== "string" || !renamed.has(path)) return stat;
    return new Proxy(stat, { get(target, property, receiver) {
      if (property === "dev") {
        const dev = Reflect.get(target, property, receiver) as number | bigint;
        return typeof dev === "bigint" ? dev ^ 1n : dev ^ 1;
      }
      return Reflect.get(target, property, receiver);
    } });
  }) as typeof fs.statSync };
});

it("moves a converted session away from and back to a renumbered hub", async () => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const expected = sessionData(source.raw.name, PARENT), saved = readScopedStoreIdentity(source);
  const hub = f.f.sources.find(item => item.machine === HUB)!;
  [join(hub.globalRoot, "spider.db"), ...hub.projects.map(item => item.path), ...hub.repos.map(item => item.path)]
    .forEach(path => renamed.add(path));
  try {
    expect(readScopedStoreIdentity(source)).toEqual(saved);
    const out = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
    expect(sessionData(target.raw.name, PARENT)).toEqual(expected);
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const back = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
    expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
    expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(sessionData(source.raw.name, PARENT)).toEqual(expected);
  } finally { renamed.clear(); }
}, 90_000);
