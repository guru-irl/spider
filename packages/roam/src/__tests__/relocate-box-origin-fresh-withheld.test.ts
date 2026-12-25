import { freshBoxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { commitChange } from "@spider/ledger";
import { seedNewParticipant } from "../session-control";

it("keeps another session and its work on the source box", async () => {
  const { f, id, box, project, work, keys, file } = await freshBoxBorn();
  const other = "17aa4cc7-3131-4da9-98ae-ab07f54e94f3";
  const otherFile = join(dirname(file), `2026-01-02T00-00-00-000Z_${other}.jsonl`);
  writeFileSync(otherFile, JSON.stringify({ type: "session", version: 3, id: other, timestamp: "2026-01-02T00:00:00.000Z", cwd: project }) + "\n", { mode: 0o600 });
  seedNewParticipant({ globalDb: box.options.globalDb, machineId: BOX, sessionId: other, file: otherFile, cwd: project,
    stores: [{ key: keys.worktree, db: work }], limit: 65_536 });
  const hidden = commitChange(work, { project: keys.worktree, sessionId: other }, { op: "add", operationId: "withheld-work",
    goal: "Only on the source", doneWhen: "Private", next: "Stay" });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const hubWork = f.hub.options.ledger!.open(keys.worktree);
  expect(work.prepare("SELECT id FROM sessions WHERE id=?").get(other)).toBeDefined();
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id=?").get(other)).toBeUndefined();
  expect(hubWork.prepare("SELECT id FROM ledger_work WHERE id=?").get(hidden.id)).toBeUndefined();
}, 90_000);
