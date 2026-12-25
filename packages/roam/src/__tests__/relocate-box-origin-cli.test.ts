import { expect, it, vi } from "vitest";
import { DEFAULT_LIMITS, disabledIntercom, type RoamConfig } from "../contracts";
import { runV0Control } from "../relocate/cli";

it("asks the hub about an unknown full UUID and leaves a prefix unresolved", async () => {
  const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const config: RoamConfig = { enabled: true, role: "hub", machineId: hub, hubMachineId: hub,
    peers: [{ machineId: box, alias: "box.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/root" }],
    discoveryRoots: [], coreUnit: "fixture", syncMs: 10_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  const relocate = vi.fn(async () => ({ ok: false as const, step: "check" as const, home: null, moveId: null, refusal: { code: "session-not-found" as const,
    message: "No box claimed the session (box.invalid).", nextStep: "Check the box." } }));
  const services = { relocate, setHome: vi.fn(async () => { throw new Error("Unexpected set-home"); }) };
  const errors: string[] = [], io = { out: (_text: string) => {}, err: (text: string) => errors.push(text), confirmation: async () => null };
  expect(await runV0Control({ kind: "relocate", session: id, machine: "box.invalid" }, config, [], services, io,
    { hasNativeSession: async () => false })).toBe(1);
  expect(relocate).toHaveBeenCalledExactlyOnceWith({ sessionId: id, destinationMachine: box });
  expect(errors.join("")).toContain("box.invalid");
  relocate.mockClear();
  expect(await runV0Control({ kind: "relocate", session: "aaaaaaaa", machine: "box.invalid" }, config, [], services, io)).toBe(1);
  expect(relocate).not.toHaveBeenCalled();
});
