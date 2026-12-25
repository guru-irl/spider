import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { commitChange } from "@spider/ledger";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OTHER, PARENT, convertedFixture } from "./relocate-converted-fixture";

it("returns unsent box work with a third original holder", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  // Model the missing ordinary catch-up without weakening the holder proof.
  const access = f.hub.options.ledger!, exchange = access.exchange;
  vi.spyOn(access, "exchange").mockImplementation(async (peer, key, step) => {
    if (step.kind === "verify") {
      const cut = step.cuts[0];
      await f.hub.sync.syncMoveCuts(peer, "push", [{ key, sender: cut.machine, streamId: cut.stream, through: cut.through }]);
    }
    return exchange(peer, key, step);
  });
  const out = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX } } });
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  commitChange(box, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "relay-box-work",
    goal: "Work saved before return", doneWhen: "Recorded", next: "Move" });
  expect((await f.hub.sync.sync()).filter(result => result.code !== 0)).toEqual([]);
  let savedTail = false;
  f.onStop(id => {
    if (id !== PARENT || savedTail) return;
    commitChange(box, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "relay-stop-tail",
      goal: "Work saved at Stop", doneWhen: "Recorded", next: "Move" });
    savedTail = true;
  });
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
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  const rows = [HUB, BOX, OTHER].map(machine => ({ machine, goals: f.runtimes.get(machine)!.options.ledger!.open(WORK_KEY)
    .prepare("SELECT goal FROM ledger_work WHERE session_id=? ORDER BY goal").pluck().all(PARENT) }));
  expect(back, JSON.stringify({ back, proofs, rows })).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(savedTail).toBe(true);
  for (const goal of ["Work saved before return", "Work saved at Stop"]) {
    expect(f.hub.options.ledger!.open(WORK_KEY).prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal=?")
      .get(PARENT, goal)).toBeDefined();
  }
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);
