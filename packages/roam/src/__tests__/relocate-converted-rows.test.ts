// The converted fixture is shared; each case converts independent physical stores.
import { OLD, convertedFixture } from "./relocate-converted-fixture";
import { join } from "node:path";
import { expect, it } from "vitest";
import { seedSession } from "@spider/db-core/roam/seed";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql } from "@spider/db-core/roam/ledger-descriptors";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";

it.each(["sessions", "runs", "run_events", "ledger_owners", "ledger_work", "ledger_steps", "ledger_events", "ledger_references", "ledger_operations"] as const)("refuses a receiver missing %s without launching it", async kind => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old-run',?,'worker','done',?)").run(OLD, HUB);
  source.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES ('old-event','old-run',?,1,'finished')").run(OLD);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  let damaged = false;
  f.onInstall(() => {
    if (damaged) return;
    target.pragma("foreign_keys=OFF");
    try {
      target.raw.transaction(() => {
        target.exec("UPDATE roam_meta SET importing=1");
        const ledger = kind.startsWith("ledger_");
        const descriptor = ledger ? LEDGER_DESCRIPTORS[kind as typeof LEDGER_ENTITIES[number]] : null;
        const predicate = kind === "sessions" ? "id='never-moved'" : kind === "runs" ? "id='old-run'" :
          kind === "run_events" ? "uuid='old-event'" : `${descriptor!.key} IN (SELECT source.${descriptor!.key} FROM ${kind} source WHERE ${ledgerOwnerSql(descriptor!.owner, "source", "session_id")}=? LIMIT 1)`;
        expect(target.prepare(`DELETE FROM ${kind} WHERE ${predicate}`).run(...(ledger ? [OLD] : [])).changes).toBe(1);
        target.exec("UPDATE roam_meta SET importing=0");
      }).immediate();
    } finally { target.pragma("foreign_keys=ON"); }
    damaged = true;
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(damaged, JSON.stringify({ result, journal: !result.ok && result.moveId ? f.hub.options.journal.read(result.moveId) : [] })).toBe(true);
  expect(result).toMatchObject({ ok: false, refusal: { message: kind === "sessions"
    ? "The receiving stores or exact transcript could not be proved before home commit." : expect.stringContaining(kind) } });
  expect(await f.hub.homes.read(OLD)).toMatchObject({ machineId: HUB, state: "running" });
  expect(f.launches.filter(item => item.id === OLD && item.machine === BOX)).toEqual([]);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toHaveLength(1);
}, 90_000);
