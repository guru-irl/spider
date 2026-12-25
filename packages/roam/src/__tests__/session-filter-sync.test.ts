import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";
import { lstatSync } from "node:fs";
import { expect, it } from "vitest";
import { openDb } from "@spider/db-core";
import { readLocal } from "@spider/db-core/roam/local-state";
import { seedSession } from "@spider/db-core/roam/seed";
import { linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createV0SyncTransport } from "../relocate/remote";
import { admitSession, admittedSessions, joinUnplannedStore } from "../unplanned-join";

it("syncs an admitted session past a sibling assignment after a joined store is reopened", async () => {
  const f = await convertedFixture();
  const global = f.hub.options.globalDb, source = f.hub.options.ledger!.open(WORK_KEY);
  const sourceStream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  if (!readStoreLink(global, WORK_KEY)) {
    const stat = lstatSync(source.raw.name, { bigint: true });
    linkVerifiedStore(global, { key: WORK_KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId: sourceStream, dev: String(stat.dev), ino: String(stat.ino) });
  }
  const peer = f.hub.options.config.peers.find(p => p.machineId === OTHER)!;
  const join = { config: f.hub.options.config, globalDb: global, peer, key: WORK_KEY,
    transport: createV0SyncTransport(f.hub.options.transport), operationId: "join-filter-fixture" } as const;
  await joinUnplannedStore(join);
  expect(admittedSessions(global, OTHER, WORK_KEY, sourceStream)).toEqual({});
  source.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('sibling-filter',1,?)").run(HUB);
  source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('sibling-run','sibling-filter','worker','done',?)").run(HUB);
  let seeded;
  do { seeded = seedSession(source, "sibling-filter", 1, WORK_KEY, 65536, global); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  source.prepare("INSERT INTO ledger_owners VALUES (?,'sibling-filter',2,2)").run(WORK_KEY);
  source.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
    revision,owner_revision,created_at,updated_at) VALUES ('sibling-work',?,'sibling-filter',1,'Ship','ship','Done','next',1,1,'t','t')`).run(WORK_KEY);
  source.exec("INSERT INTO ledger_steps VALUES ('sibling-step','sibling-work',1,'verify','pending',NULL,NULL)");
  f.addOldWork();
  const start = source.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65536, global); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  source.exec("INSERT INTO ledger_assignments VALUES ('sibling-assignment','sibling-work','sibling-step','sibling-run','stage',1,'worker','t',NULL)");
  source.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES ('admitted-event',?,1,'note','arrived')").run(OLD);
  admitSession(global, OTHER, WORK_KEY, sourceStream, OLD, { rows: start, ledger: start });
  const reopened = openDb(global.raw.name, { fileMustExist: true });
  try { expect(admittedSessions(reopened, OTHER, WORK_KEY, sourceStream)).toEqual({ [OLD]: { rows: start, ledger: start } }); }
  finally { reopened.close(); }
  await joinUnplannedStore(join);
  expect(admittedSessions(global, OTHER, WORK_KEY, sourceStream)).toEqual({ [OLD]: { rows: start, ledger: start } });
  expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  const dest = f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY);
  expect(dest.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(OLD)).toBe(OLD);
  expect(dest.prepare("SELECT summary FROM run_events WHERE uuid='admitted-event'").pluck().get()).toBe("arrived");
  expect(dest.prepare("SELECT count(*) FROM ledger_assignments WHERE id='sibling-assignment'").pluck().get()).toBe(0);
  expect(dest.prepare("SELECT count(*) FROM runs WHERE id='sibling-run'").pluck().get()).toBe(0);
  const head = source.prepare("SELECT max(seq) FROM roam_changes").pluck().get();
  expect(dest.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, sourceStream)).toBe(head);
  expect(readLocal(global, "unplanned-pair", JSON.stringify([OTHER, WORK_KEY]))).toMatchObject({ cursor: head });
}, 90_000);
