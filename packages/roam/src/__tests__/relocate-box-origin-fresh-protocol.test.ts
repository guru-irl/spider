import { expect, it, vi } from "vitest";
import { handleRelocateAgent } from "../relocate/remote";
import type { RelocateAdapterOptions } from "../relocate/types";

const candidate = vi.hoisted(() => ({ birth: { project: ["workspaces", "fresh"] } }));
vi.mock("../relocate/box-origin", async load => ({ ...await load<typeof import("../relocate/box-origin")>(),
  inspectBoxOrigin: async () => candidate }));
vi.mock("../relocate/context-placement", async load => ({ ...await load<typeof import("../relocate/context-placement")>(),
  assertBoxHub: () => undefined }));
const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const id = "ac14a867-7941-4717-8111-f8cfbf092ce0";
const options = { config: { machineId: box, hubMachineId: hub, role: "box", enabled: true },
  globalDb: { prepare: () => ({ get: () => ({ machine_id: box, store_key: "global" }) }) },
  limits: { bulkMaxBytes: 1024 } } as unknown as RelocateAdapterOptions;

it.each(["origin-find", "check-origin"] as const)("refuses an old %s caller before sending a fresh birth", async kind => {
  const reply = await handleRelocateAgent({ version: 1, kind, hubMachineId: hub, sessionId: id }, options);
  expect(reply).toMatchObject({ ok: false, refusal: { message: "Update Spider on the Mac, then retry this move." } });
});
it.each(["origin-find", "check-origin"] as const)("rejects a malformed %s discovery capability", async kind => {
  const reply = await handleRelocateAgent({ version: 1, kind, hubMachineId: hub, sessionId: id, boxFoldersV1: 2 }, options);
  expect(reply).toMatchObject({ ok: false, refusal: { code: "invalid-arguments" } });
});
