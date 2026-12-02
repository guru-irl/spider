import { afterEach, expect, it } from "vitest";
import { relocate } from "../relocate/relocate";
import type { RelocatePorts } from "../relocate/types";
import { assertSafeHistories, ok, ports, refusal, request, sessionId, source, state } from "./relocate-fakes";

const sameMachine = { ...request, destinationMachine: source };

afterEach(assertSafeHistories);

function fixture(existingLegacyRow = false) {
  const s = state();
  s.home = null;
  const p = ports(s), events: string[] = [];
  const tokens: string[] = [];
  let marker: string | null = null;
  let exactFailure = false;
  let legacyRow = existingLegacyRow;
  const { withSession } = p, { initialize } = p.homes;
  const fenced: Pick<RelocatePorts, "withSession" | "readExactHome" | "fenceResident" | "unfenceResident"> = {
    withSession: (id, run) => withSession(id, async () => {
      events.push("lock");
      try { return await run(); } finally { events.push("unlock"); }
    }),
    async readExactHome(id: string) {
      expect(s.locked && id === sessionId).toBe(true);
      events.push("read-exact-home");
      if (exactFailure) throw new Error("catalog unavailable");
      if (s.home || legacyRow) return { kind: "present", home: s.home };
      return { kind: "absent" };
    },
    async fenceResident(machine: string, id: string, token: string) {
      expect(s.locked && machine === source && id === sessionId).toBe(true);
      events.push("fence");
      tokens.push(token);
      marker = token;
      return ok(undefined);
    },
    async unfenceResident(machine: string, id: string, token: string) {
      expect(s.locked && machine === source && id === sessionId).toBe(true);
      events.push("unfence");
      expect(marker).toBe(token);
      marker = null;
      return ok(undefined);
    },
  };
  Object.assign(p, fenced);
  p.homes.initialize = async (...args) => {
    events.push("initialize");
    return initialize(...args);
  };
  return { s, p, events, tokens, marker: () => marker, loseCatalog: () => { exactFailure = true; },
    restoreCatalog: () => { exactFailure = false; }, recordLegacyRow: () => { legacyRow = true; } };
}

it.each(["refused", "lost"])("failed_or_ambiguous_fence_never_writes_first_home (%s)", async failure => {
  const f = fixture();
  const fence = f.p.fenceResident;
  f.p.fenceResident = async (...args) => {
    await fence(...args);
    if (failure === "lost") throw new Error("acknowledgement lost");
    return { ok: false, refusal: refusal("source-unreachable") };
  };
  expect(await relocate(request, f.p)).toMatchObject({ ok: false });
  expect(f.events).toContain("fence");
  expect(f.events).not.toContain("initialize");
  expect(f.s.home).toBeNull();
  expect(f.marker()).toBeNull();
});

it("commit_then_throw_keeps_fence and retry activates the exact initial home", async () => {
  const f = fixture();
  f.s.failAfter = "initialize";
  expect(await relocate(sameMachine, f.p)).toMatchObject({ ok: false });
  expect(f.events).toEqual(["lock", "read-exact-home", "fence", "initialize", "read-exact-home", "unlock"]);
  expect(f.marker()).toBe(f.tokens[0]);
  const initialHome = f.s.home;
  expect(initialHome).toMatchObject({ machineId: source, epoch: 1, state: "running", moveId: null });
  f.events.length = 0;
  expect(await relocate(sameMachine, f.p)).toMatchObject({ ok: true, value: { home: initialHome, disposition: "already-home" } });
  expect(f.s.effects).toContain(`activate-${source}`);
  expect(f.events).toEqual(["lock", "unlock"]);
  expect(f.marker()).toBe(f.tokens[0]);
});

it("clears a failed first write only after a fresh absence proof under the lock", async () => {
  const f = fixture();
  f.s.failBefore = "initialize";
  expect(await relocate(request, f.p)).toMatchObject({ ok: false });
  expect(f.events.slice(f.events.indexOf("fence"))).toEqual(["fence", "initialize", "read-exact-home", "unfence", "unlock"]);
  expect(f.marker()).toBeNull();
});

it("replaces a stale fence on retry without reopening resident admission", async () => {
  const f = fixture();
  const initialize = f.p.homes.initialize;
  f.p.homes.initialize = async (...args) => {
    f.loseCatalog();
    return initialize(...args);
  };
  f.s.failBefore = "initialize";
  expect(await relocate(request, f.p)).toMatchObject({ ok: false });
  const previous = f.marker();
  expect(previous).toEqual(expect.any(String));
  f.restoreCatalog();
  f.events.length = 0;
  f.s.failBefore = "initialize";
  f.p.homes.initialize = initialize;
  expect(await relocate(request, f.p)).toMatchObject({ ok: false });
  expect(f.tokens[1]).not.toBe(previous);
  expect(f.events.slice(f.events.indexOf("fence"))).toEqual(["fence", "initialize", "read-exact-home", "unfence", "unlock"]);
  expect(f.marker()).toBeNull();
});

it("a legacy row does not prove absence when the initial write fails", async () => {
  const f = fixture();
  f.p.homes.initialize = async () => { f.recordLegacyRow(); throw new Error("another row exists"); };
  expect(await relocate(request, f.p)).toMatchObject({ ok: false });
  expect(f.events).not.toContain("unfence");
  expect(f.marker()).toBe(f.tokens[0]);
});

it("clears a replacement token on retry after the first clear was not acknowledged", async () => {
  const f = fixture();
  const unfence = f.p.unfenceResident;
  f.p.unfenceResident = async () => ({ ok: false, refusal: refusal("source-unreachable") });
  f.s.failBefore = "initialize";
  expect(await relocate(request, f.p)).toMatchObject({ ok: false });
  expect(f.marker()).toBe(f.tokens[0]);
  f.p.unfenceResident = unfence;
  f.s.failBefore = "initialize";
  expect(await relocate(request, f.p)).toMatchObject({ ok: false });
  expect(f.marker()).toBeNull();
  expect(f.tokens[1]).not.toBe(f.tokens[0]);
});

it.each([false, true])("fences an already resolved resident even with a stale source catalog (same machine=%s)", async same => {
  const f = fixture();
  const oldPinAccepted = () => !f.s.replicaHomes.has(source) && !f.marker();
  f.s.replicaHomes.delete(source);
  expect(oldPinAccepted()).toBe(true);
  const initialize = f.p.homes.initialize;
  let acceptedDuringWrite: boolean | undefined;
  f.p.homes.initialize = async (...args) => {
    const home = await initialize(...args);
    acceptedDuringWrite = oldPinAccepted();
    return home;
  };
  expect(await relocate(same ? sameMachine : request, f.p)).toMatchObject({ ok: true });
  expect(acceptedDuringWrite).toBe(false);
  expect(f.events.indexOf("fence")).toBeLessThan(f.events.indexOf("initialize"));
});

it("marks only a same-machine first-home result as newly assigned", async () => {
  const f = fixture();
  const first = await relocate(sameMachine, f.p);
  expect(first).toMatchObject({ ok: true, value: { disposition: "already-home", firstHomeAssigned: true } });
  const again = await relocate(sameMachine, f.p);
  expect(again).toMatchObject({ ok: true, value: { disposition: "already-home" } });
  expect(again.ok && again.value).not.toHaveProperty("firstHomeAssigned");

  const moving = fixture();
  const moved = await relocate(request, moving.p);
  expect(moved).toMatchObject({ ok: true, value: { disposition: "relocated" } });
  expect(moved.ok && moved.value).not.toHaveProperty("firstHomeAssigned");
});

it("moves an already-homed session even when the source broker cannot fence", async () => {
  const s = state(), p = ports(s);
  p.fenceResident = async () => { throw new Error("source runs an old release"); };
  expect(await relocate(request, p)).toMatchObject({ ok: true, value: { disposition: "relocated" } });
});

it("fences the source before converting an existing legacy row", async () => {
  const f = fixture(true);
  expect(await relocate(sameMachine, f.p)).toMatchObject({ ok: true });
  expect(f.events).toEqual(["lock", "read-exact-home", "fence", "initialize", "unlock"]);
  expect(f.marker()).toBe(f.tokens[0]);
});

it("keeps the fence when legacy conversion fails and the legacy row remains", async () => {
  const f = fixture(true);
  f.s.failBefore = "initialize";
  expect(await relocate(sameMachine, f.p)).toMatchObject({ ok: false });
  expect(f.events).toEqual(["lock", "read-exact-home", "fence", "initialize", "read-exact-home", "unlock"]);
  expect(f.marker()).toBe(f.tokens[0]);
});
