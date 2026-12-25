import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import type { SessionId } from "../relocate/types";
import { convertedFixture, LOCAL } from "./relocate-converted-fixture";

type Fixture = Awaited<ReturnType<typeof convertedFixture>>;

/** An agent whose Pi has saved nothing but its transcript: no binding, no registration, no stores. */
function unsaved(f: Fixture) {
  const agent = f.freshFolder("unsaved"), db = f.hub.options.globalDb;
  db.prepare("DELETE FROM session_bindings WHERE session_id=?").run(agent.id);
  db.prepare("DELETE FROM projects WHERE project_key=?").run(agent.project);
  rmSync(join(agent.project, ".spider"), { recursive: true });
  return { id: agent.id, folder: agent.project };
}

/** A second agent whose only trace is a transcript in an existing folder. */
function secondIn(f: Fixture, folder: string, id: string) {
  const from = f.nativeHub.transcript, file = join(dirname(from), `2026-01-02T00-00-00-000Z_${id}.jsonl`);
  const [header, ...rest] = readFileSync(from, "utf8").split("\n");
  writeFileSync(file, [JSON.stringify({ ...JSON.parse(header), id, cwd: folder }), ...rest].join("\n"));
  f.owners.set(id, [{ machine: HUB, pid: 83099, cwd: folder, file, epoch: 1 }]);
  return { id, folder };
}

const request = (id: string) => ({ sessionId: id, destinationMachine: BOX }) as Parameters<Fixture["hub"]["services"]["relocate"]>[0];
const move = (f: Fixture, id: string) => f.hub.services.relocate(request(id));
const check = (f: Fixture, id: string) => f.hub.services.relocateCheck!(request(id));

async function expectMoved(f: Fixture, id: string) {
  const moved = await move(f, id);
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
}

it("moves an agent that never saved anything from a folder another agent already moved from", async () => {
  const f = await convertedFixture();
  await expectMoved(f, LOCAL);
  const agent = secondIn(f, f.nativeHub.project, "unsaved-linked");
  const preview = await check(f, agent.id);
  expect(preview, JSON.stringify(preview)).toMatchObject({ ok: true });
  await expectMoved(f, agent.id);
}, 90_000);

const cases: Record<string, (f: Fixture) => { id: string; folder: string } | Promise<{ id: string; folder: string }>> = {
  "an older record names a box as its home": f => {
    const agent = unsaved(f);
    f.hub.options.globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,NULL)").run(agent.id, BOX);
    return agent;
  },
  "its last known location is on a box": f => {
    const agent = unsaved(f);
    f.hub.options.globalDb.prepare("INSERT INTO roam_locations(session_id,home_json,stores_json) VALUES (?,?,'[]')")
      .run(agent.id, JSON.stringify({ sessionId: agent.id, machineId: BOX, epoch: 1, state: "running" }));
    return agent;
  },
  "the Mac is recorded as its home without a folder": f => {
    const agent = unsaved(f);
    f.hub.options.globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')").run(agent.id, HUB);
    return agent;
  },
  "its saved work is in another project": f => {
    const { id, project, transcript } = f.freshFolder("worked"), folder = join(dirname(project), "elsewhere");
    mkdirSync(folder, { mode: 0o700 });
    f.hub.options.globalDb.prepare("DELETE FROM session_bindings WHERE session_id=?").run(id);
    const [header, ...rest] = readFileSync(transcript, "utf8").split("\n");
    writeFileSync(transcript, [JSON.stringify({ ...JSON.parse(header), cwd: folder }), ...rest].join("\n"));
    f.owners.get(id)![0].cwd = folder;
    return { id, folder };
  },
  "another project's database can't be read": f => {
    const agent = unsaved(f), file = join(agent.folder, "damaged.db");
    writeFileSync(file, "not a database");
    f.hub.options.globalDb.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
      .run("/damaged", "/damaged", file);
    return agent;
  },
  "its folder lost the stores of an earlier move": async f => {
    await expectMoved(f, LOCAL);
    rmSync(join(f.nativeHub.project, ".spider"), { recursive: true });
    return secondIn(f, f.nativeHub.project, "unsaved-stale");
  },
};

it.each(Object.keys(cases))("creates nothing and refuses the check and the move when %s", async name => {
  const f = await convertedFixture(), { id: session, folder } = await cases[name](f), stops = f.stops.length;
  const id = session as SessionId;
  const home = await f.hub.options.homes.read(id);
  expect(await check(f, id)).toMatchObject({ ok: false });
  expect(await move(f, id)).toMatchObject({ ok: false });
  expect(existsSync(join(folder, ".spider"))).toBe(false);
  expect(await f.hub.options.homes.read(id)).toEqual(home);
  expect(f.stops).toHaveLength(stops);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);

it("notices an older or unreachable destination before it creates stores, then moves after the update", async () => {
  const f = await convertedFixture(), { id, folder } = unsaved(f);
  let missing: string | undefined = "contextOnlyMove";
  f.onReply((kind, reply) => { if (missing && kind === "hello") delete (reply as { value: Record<string, unknown> }).value[missing]; });
  expect(await move(f, id)).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required" } });
  missing = "sessionFilterV1";
  expect(await move(f, id)).toMatchObject({ ok: false });
  missing = undefined;
  f.offline.add(BOX);
  expect(await move(f, id)).toMatchObject({ ok: false, refusal: { code: "destination-unreachable" } });
  expect(existsSync(join(folder, ".spider"))).toBe(false);
  f.offline.delete(BOX);
  await expectMoved(f, id);
}, 90_000);
