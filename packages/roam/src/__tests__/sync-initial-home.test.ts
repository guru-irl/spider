import { afterEach, expect, it, vi } from "vitest";
import { assignInitialHome, sessionHome } from "../homes";
import * as staging from "../staging";
import { createSync } from "../sync";
import { createV0Runtime } from "../relocate/runtime";
import { BOX, BOX2, HUB, network } from "./sync-fixture";

const fixtures: ReturnType<typeof network>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.close();
});
function fixture(machines?: string[]) {
  const result = network(machines);
  fixtures.push(result);
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(result.root);
  return result;
}
function sync(f: ReturnType<typeof network>, assignLegacyFirstHomes?: boolean) {
  return createSync({ config: f.config, globalDb: f.global.db, transport: f.transport,
    journal: f.journal, clock: f.clock, stores: f.stores, assignLegacyFirstHomes });
}
const moveId = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

it.each(["running", "moving", "stopped"] as const)("sync preserves a v0 %s home and pushes it to the peer", async state => {
  const f = fixture();
  f.seed();
  const expected = { session_id: "session-a", machine_id: HUB, epoch: 7, move_id: moveId,
    updated_at: 1234, state, destination: state === "moving" ? BOX : null };
  f.global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,?,?,?,?)")
    .run(expected.session_id, expected.machine_id, expected.epoch, expected.move_id, expected.updated_at, expected.state, expected.destination);

  // Discovery must not bypass the legacy API's refusal to interpret this row.
  expect(sessionHome(f.global.db, "session-a")).toBe("unknown");
  expect(() => assignInitialHome(f.global.db, "session-a", BOX, HUB)).toThrow("Home lookup failed");
  const results = await sync(f, false).sync(BOX);
  expect(results.filter(result => result.code !== 0)).toEqual([]);
  expect(results).toContainEqual(expect.objectContaining({ code: 0, reason: "pushed" }));
  expect(f.global.db.prepare("SELECT * FROM session_homes WHERE session_id=?").get("session-a")).toEqual(expected);
  expect(f.remotes.get(BOX)!.global.db.prepare("SELECT * FROM session_homes WHERE session_id=?").get("session-a")).toEqual(expected);
});

it.each(["unique", "conflict"])("upgraded sync does not assign a home for %s origins", async id => {
  const f = fixture([BOX, BOX2]);
  f.seed(BOX, "unique");
  f.seed(BOX, "conflict");
  f.seed(BOX2, "conflict");
  const results = await sync(f, false).sync();
  expect(results.filter(result => result.code !== 0)).toEqual([]);
  expect(f.stores.origins().get("unique")).toEqual(new Set([BOX]));
  expect(f.stores.origins().get("conflict")).toEqual(new Set([BOX, BOX2]));
  const rawHomeRow = f.global.db.prepare("SELECT * FROM session_homes WHERE session_id=?");
  expect(rawHomeRow.get(id)).toBeUndefined();
});

it("the v0 runtime pulls rows without granting a legacy first home", async () => {
  const f = fixture();
  f.seed(BOX, "runtime-resident");
  const root = f.global.root;
  const runtime = createV0Runtime(root, {
    openCore: () => ({ config: f.config, db: f.global.db, root, close() {} }),
    clock: f.clock,
    transport: { ...f.transport, async exec(peer, argv, options) {
      if (argv[2] !== "--v0") return f.transport.exec(peer, argv, options);
      const frame = JSON.parse(options.stdin!.toString());
      const value = frame.kind === "data"
        ? { outcome: JSON.parse((await f.transport.exec(peer, ["roam", "agent", JSON.stringify(frame.operation)], options)).toString()) }
        : { wire: JSON.parse((await f.transport.exec(peer, ["roam", "artifact", "receive", JSON.stringify(frame.input)],
            { ...options, stdin: frame.bytes === null ? undefined : Buffer.from(frame.bytes, "base64") })).toString()) };
      return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, ...value } }));
    } },
  });
  try {
    const results = await runtime.sync.sync(BOX);
    expect(results.filter(result => result.code !== 0)).toEqual([]);
    expect(results).toContainEqual(expect.objectContaining({ reason: "pulled" }));
    expect(runtime.options.globalDb.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get("runtime-resident")).toBeUndefined();
  } finally { await runtime.close(); }
});

it("a v0 home appearing during initial assignment wins without aborting sync", async () => {
  const f = fixture();
  f.seed(BOX, "session-race");
  expect(f.global.db.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get("session-race")).toBeUndefined();
  // Insert the competing v0 row after discovery has found no home but before
  // SQLite resolves the legacy insert's conflict, without a timing-dependent sleep.
  const raceTrigger = `CREATE TRIGGER initial_home_race BEFORE INSERT ON session_homes
    WHEN NEW.session_id='session-race' AND NEW.state IS NULL
    BEGIN
      INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination)
      VALUES ('session-race','${HUB}',4,'${moveId}',4321,'moving','${BOX}');
    END`;
  f.global.db.exec(raceTrigger);
  const expected = { session_id: "session-race", machine_id: HUB, epoch: 4, move_id: moveId,
    updated_at: 4321, state: "moving", destination: BOX };
  expect(() => assignInitialHome(f.global.db, "session-race", BOX, HUB)).toThrow("Home lookup failed");
  expect(f.global.db.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get("session-race")).toBeUndefined();
  f.global.db.exec("DROP TRIGGER initial_home_race");

  // Keep the real discovery results and install the race only while sync
  // consumes this origin. Export now checks the entire trigger layout.
  const realOrigins = f.stores.origins.bind(f.stores);
  vi.spyOn(f.stores, "origins").mockImplementation(() => {
    const origins = new Map(realOrigins());
    const entries = origins[Symbol.iterator].bind(origins);
    origins[Symbol.iterator] = function* (): Generator<[string, ReadonlySet<string>], undefined> {
      for (const entry of entries()) {
        if (entry[0] !== "session-race") { yield entry; continue; }
        f.global.db.exec(raceTrigger);
        try { yield entry; }
        finally { f.global.db.exec("DROP TRIGGER initial_home_race"); }
      }
    };
    return origins;
  });
  const results = await sync(f).sync(BOX);
  expect(f.global.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='initial_home_race'").get()).toBeUndefined();
  expect(results.filter(result => result.code !== 0)).toEqual([]);
  expect(f.global.db.prepare("SELECT * FROM session_homes WHERE session_id=?").get("session-race")).toEqual(expected);
  expect(f.remotes.get(BOX)!.global.db.prepare("SELECT * FROM session_homes WHERE session_id=?").get("session-race")).toEqual(expected);
});

it("assigns a homeless session even when another session already has a v0 home", async () => {
  const f = fixture();
  f.seed(BOX, "a-managed");
  f.seed(BOX, "b-homeless");
  f.seed(BOX, "c-legacy");
  const legacy = assignInitialHome(f.global.db, "c-legacy", HUB, HUB);
  f.global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,7,?,1234,'running',NULL)")
    .run("a-managed", HUB, moveId);

  const results = await sync(f).sync(BOX);
  expect(results.filter(result => result.code !== 0)).toEqual([]);
  expect(f.global.db.prepare("SELECT machine_id,epoch,move_id,state,destination FROM session_homes WHERE session_id=?").get("b-homeless"))
    .toEqual({ machine_id: BOX, epoch: 1, move_id: null, state: null, destination: null });
  expect(sessionHome(f.global.db, "c-legacy")).toEqual(legacy);
  expect(f.remotes.get(BOX)!.global.db.prepare("SELECT machine_id,epoch,move_id,state,destination FROM session_homes WHERE session_id=?").get("b-homeless"))
    .toEqual({ machine_id: BOX, epoch: 1, move_id: null, state: null, destination: null });
});
