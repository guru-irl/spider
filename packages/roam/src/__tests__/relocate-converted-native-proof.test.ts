import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { migrate, openDb } from "@spider/db-core";
import { seedSession } from "@spider/db-core/roam/seed";
import { nativeSeedProject, readRelease, readRoot } from "@spider/db-core/roam/upgrade-state";
import { verifySeedHistory } from "@spider/db-core/roam/upgrade-readback";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import type { NativeOrigin } from "../relocate/folder-registry";
import { convertedFixture, LOCAL, sessionData } from "./relocate-converted-fixture";

it("uses a verified native root without a release but refuses held or damaged proof", async () => {
  const f = await convertedFixture();
  const { assertMoveRowRoot } = await import("../relocate/ledger-gate");
  const { inspectNativeMoveSource, bindNativeMoveSource } = await import("../relocate/ordinary-source");
  const native = await inspectNativeMoveSource(LOCAL, f.hub.options);
  expect(native.ok).toBe(true); if (!native.ok) throw new Error("Native source missing");
  const home = { sessionId: LOCAL, machineId: HUB, epoch: 1, state: "running" as const, destination: null, moveId: null, updatedAt: 0 };
  const placement = bindNativeMoveSource(native.value, home, f.hub.options);
  const key = placement.stores[0], db = f.hub.options.ledger!.open(key);
  let seeded;
  do { seeded = seedSession(db, LOCAL, 1, key, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect(readRelease(f.hub.options.globalDb, key, LOCAL)).toBeUndefined();
  expect(() => assertMoveRowRoot(db, key, LOCAL)).not.toThrow();
  db.prepare("INSERT INTO ledger_held_todos(session_id) VALUES (?)").run(LOCAL);
  expect(() => assertMoveRowRoot(db, key, LOCAL)).not.toThrow();
  const project = nativeSeedProject(db)!;
  const proofKey = canonicalScopedJson(["root", project, LOCAL]);
  const before = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(proofKey);
  expect(before).toBeDefined();
  db.prepare("UPDATE roam_ledger_upgrade SET proof='{}' WHERE k=?").run(proofKey);
  expect(() => assertMoveRowRoot(db, key, LOCAL)).toThrow();
}, 90_000);

it("returns and departs again after the Mac renumbered its volume", async () => {
  const f = await convertedFixture({ liveHub: true }), db = f.hub.options.globalDb;
  const move = async (destinationMachine: typeof HUB | typeof BOX) => {
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const result = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: destinationMachine, state: "running" } } });
  };
  // A restart changes the device number of the same folder, so every saved copy holds an older one.
  const renumber = () => {
    const { folder } = readLocal<NativeOrigin>(db, "relocate-native-origin", LOCAL)!;
    const older = `"dev":"${BigInt(folder.dev) + 1n}","ino":"${folder.ino}"`;
    const changed = db.prepare(`UPDATE roam_cursors SET peer_stream=replace(peer_stream,?,?)
      WHERE peer_stream LIKE 'spider-local:relocate-%'`).run(`"dev":"${folder.dev}","ino":"${folder.ino}"`, older).changes;
    expect(changed).toBeGreaterThan(0);
    expect(readLocal<NativeOrigin>(db, "relocate-native-origin", LOCAL)!.folder.dev).not.toBe(folder.dev);
  };
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  await move(BOX);
  renumber();
  Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
  try {
    for (const destination of [HUB, BOX, HUB] as const) await move(destination);
  } finally { Object.defineProperty(process, "platform", descriptor); }
}, 90_000);

it("binds a first move that was interrupted before the Mac renumbered its volume", async () => {
  const f = await convertedFixture(), db = f.hub.options.globalDb;
  const { inspectNativeMoveSource, bindNativeMoveSource } = await import("../relocate/ordinary-source");
  const native = await inspectNativeMoveSource(LOCAL, f.hub.options);
  if (!native.ok) throw new Error("Native source missing");
  const { origin } = native.value, home = { sessionId: LOCAL, machineId: HUB, epoch: 1, state: "running" as const, destination: null, moveId: null, updatedAt: 0 };
  const saved = (folder: object) => ({ ...origin, folder: { ...origin.folder, ...folder } });
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
  try {
    const older = saved({ dev: String(BigInt(origin.folder.dev) + 1n) });
    writeLocal(db, "relocate-native-origin", LOCAL, older);
    expect(bindNativeMoveSource(native.value, home, f.hub.options).nativeOrigin).toEqual(older);
    writeLocal(db, "relocate-native-origin", LOCAL, saved({ ino: String(BigInt(origin.folder.ino) + 1n) }));
    expect(() => bindNativeMoveSource(native.value, home, f.hub.options)).toThrow("no longer matches");
  } finally { Object.defineProperty(process, "platform", descriptor); }
}, 90_000);

it.each(["a new folder", "a folder another session uses"])("moves a session that never saved anything in %s", async folder => {
  const f = await convertedFixture(), agent = f.freshFolder("unsaved"), db = f.hub.options.globalDb;
  db.prepare("DELETE FROM session_bindings WHERE session_id=?").run(agent.id);
  rmSync(join(agent.project, ".spider"), { recursive: true });
  if (folder === "a new folder") db.prepare("DELETE FROM projects WHERE project_key=?").run(agent.project);
  else for (const [name, scope] of [["project", "worktree"], ["repo", "repo"]] as const) {
    mkdirSync(join(agent.project, ".spider"), { recursive: true, mode: 0o700 });
    const store = openDb(join(agent.project, ".spider", `${name}.db`));
    try {
      migrate(store, scope, { machineId: HUB, globalRoot: f.f.sources[0].globalRoot });
      if (scope === "worktree") store.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('someone-else',1,?)").run(HUB);
    } finally { store.close(); }
  }
  const files = () => existsSync(join(agent.project, ".spider")), before = files();
  const check = await f.hub.services.relocateCheck!({ sessionId: agent.id, destinationMachine: BOX });
  expect(check, JSON.stringify(check)).toMatchObject({ ok: true });
  expect(files()).toBe(before);
  const moved = await f.hub.services.relocate({ sessionId: agent.id, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(agent.id)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);

it("enrolls and moves a native session with reports but no work", async () => {
  const f = await convertedFixture({ nativeReportsOnly: true });
  const { assertMoveRowRoot } = await import("../relocate/ledger-gate");
  const { inspectNativeMoveSource, bindNativeMoveSource } = await import("../relocate/ordinary-source");
  const native = await inspectNativeMoveSource(LOCAL, f.hub.options);
  expect(native.ok).toBe(true);
  if (!native.ok) throw new Error("Native source missing");
  const home = { sessionId: LOCAL, machineId: HUB, epoch: 1, state: "running" as const, destination: null, moveId: null, updatedAt: 0 };
  const placement = bindNativeMoveSource(native.value, home, f.hub.options);
  const key = placement.stores[0], db = f.hub.options.ledger!.open(key);
  expect(db.prepare("SELECT count(*) FROM ledger_work WHERE session_id=?").pluck().get(LOCAL)).toBe(0);
  expect(db.prepare("SELECT headline FROM ledger_publications WHERE session_id=?").pluck().get(LOCAL)).toBe("Published");
  expect(db.prepare("SELECT event_id FROM ledger_report_causes WHERE session_id=?").pluck().get(LOCAL)).toBe("report-cause");
  let seeded;
  do { seeded = seedSession(db, LOCAL, 1, key, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  const proof = readRoot(db, key, LOCAL);
  if (proof.kind !== "native" || !proof.enrollment) throw new Error("Native enrollment missing");
  const enrollment = proof.enrollment;
  expect(enrollment.count).toBe(0);
  expect(enrollment.ids.length).toBeGreaterThan(0);
  expect(() => verifySeedHistory(db, enrollment)).not.toThrow();
  expect(() => assertMoveRowRoot(db, key, LOCAL)).not.toThrow();

  // The same nonempty zero-work completion is not valid for planned roots.
  const proofKey = canonicalScopedJson(["root", key, LOCAL]);
  const saved = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(proofKey) as string;
  const { project, root, input, home: seedHome, epoch, history } = enrollment;
  const origin = { project, root, input, home: seedHome, epoch, history };
  try {
    for (const planned of [{ kind: "home", value: enrollment, mapping: [] }, { kind: "waiting", origin, expected: enrollment }]) {
      db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
        .run(canonicalScopedJson({ version: 1, value: planned }), proofKey);
      expect(() => readRoot(db, key, LOCAL)).toThrow();
      expect(() => verifySeedHistory(db, enrollment)).toThrow();
      expect(() => assertMoveRowRoot(db, key, LOCAL)).toThrow();
    }
  } finally { db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(saved, proofKey); }

  const before = sessionData(db.raw.name, LOCAL);
  const out = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([BOX]);
  const target = f.runtimes.get(BOX)!.options.ledger!.open(key);
  expect(sessionData(target.raw.name, LOCAL)).toEqual(before);
  const back = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: HUB });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(db.raw.name, LOCAL)).toEqual(before);
}, 90_000);
