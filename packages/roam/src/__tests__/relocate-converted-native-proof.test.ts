import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seedSession } from "@spider/db-core/roam/seed";
import { nativeSeedProject, readRelease, readRoot } from "@spider/db-core/roam/upgrade-state";
import { verifySeedHistory } from "@spider/db-core/roam/upgrade-readback";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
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

// Temporary mutation evidence: each child loads an altered copy, never the source file.
const arrivalFrom = "if (release) homeHistory(globalDb, hub, root, release.tip);";
const arrivalTo = "homeHistory(globalDb, hub, root, release?.tip);";
const mutations = [
  { name: "old-agent", file: "packages/roam/src/__tests__/relocate-converted-unplanned-journey.test.ts",
    title: "recovers never-moved after its box is lost", source: "packages/roam/src/relocate/ledger-gate.ts",
    changes: [[arrivalFrom, arrivalTo]], failure: "The Ledger home or store proof is incomplete or changed." },
  { name: "unplanned-agent", file: "packages/roam/src/__tests__/relocate-converted-unplanned-journey.test.ts",
    title: "recovers unplanned-hub after its box is lost", source: "packages/roam/src/relocate/ledger-gate.ts",
    changes: [[arrivalFrom, arrivalTo]], failure: "The Ledger home or store proof is incomplete or changed." },
  { name: "box-born-agent", file: "packages/roam/src/__tests__/relocate-box-origin-onward.test.ts",
    title: "recovers a box-born session when its later destination is lost", source: "packages/roam/src/relocate/ledger-gate.ts",
    changes: [[arrivalFrom, arrivalTo]], failure: "The Ledger home or store proof is incomplete or changed." },
  { name: "old-pair", file: "packages/roam/src/__tests__/relocate-converted-legacy-pair-probe.test.ts",
    title: "moves a sibling through an old pair after another agent was forced away", source: "packages/roam/src/unplanned-join.ts",
    changes: [["import { readLocal, writeLocal }", "import { homeHistory } from \"@spider/db-core/roam/upgrade-history\";\nimport { readLocal, writeLocal }"],
      ["        sessions[row.id] = { rows: 0, ledger: 0 };", "        homeHistory(globalDb, globalDb.prepare(\"SELECT machine_id FROM roam_meta WHERE id=1\").pluck().get() as MachineId, row.id);\n        sessions[row.id] = { rows: 0, ledger: 0 };"]],
    failure: "The session could not be prepared for its first move." },
  { name: "native-describe", file: "packages/roam/src/__tests__/relocate-converted-native-proof.test.ts",
    title: "enrolls and moves a native session with reports but no work", source: "packages/db-core/src/roam/upgrade-readback.ts",
    changes: [["(!native && workCount === 0 && range.ids.length !== 0)", "(workCount === 0 && range.ids.length !== 0)"]],
    failure: "Seed rows do not match range" },
  { name: "native-verify", file: "packages/roam/src/__tests__/relocate-converted-native-proof.test.ts",
    title: "enrolls and moves a native session with reports but no work", source: "packages/db-core/src/roam/upgrade-readback.ts",
    changes: [["if (!result.count && result.ids.length && root.kind !== \"native\")", "if (!result.count && result.ids.length)"]],
    failure: "Native enrollment readback held" },
  { name: "native-authority", file: "packages/roam/src/__tests__/relocate-converted-native-proof.test.ts",
    title: "enrolls and moves a native session with reports but no work", source: "packages/db-core/src/roam/upgrade-state.ts",
    changes: [[": native || value.count > 0;", ": value.count > 0;"]], failure: "Malformed native enrollment authority" },
] as const;

it.each(mutations)("mutation $name is detected", ({ name, file, title, source, changes, failure }) => {
  const scratch = mkdtempSync(join(process.cwd(), ".spider/scratch/forced-mutation-"));
  try {
    let contents = readFileSync(join(process.cwd(), source), "utf8");
    for (const [before, after] of changes) {
      expect(contents.split(before), name).toHaveLength(2);
      contents = contents.replace(before, after);
    }
    const altered = join(scratch, "altered.txt"), config = join(scratch, "vitest.config.mts");
    writeFileSync(altered, contents);
    writeFileSync(config, `import base from ${JSON.stringify(join(process.cwd(), "vitest.config.ts"))};\n` +
      `import { readFileSync } from 'node:fs';\n` +
      `export default { ...base, plugins: [{ name: 'reverted-copy', enforce: 'pre', transform(code, id) {\n` +
      `  if (id.split('?')[0].endsWith(${JSON.stringify("/" + source)})) return readFileSync(${JSON.stringify(altered)}, 'utf8');\n` +
      `} }, ...base.plugins] };\n`);
    const result = spawnSync(process.execPath, [join(process.cwd(), "node_modules/vitest/vitest.mjs"), "run", "--config", config,
      "--maxWorkers=1", file, "-t", title], { encoding: "utf8", timeout: 80_000, maxBuffer: 8 * 1024 * 1024 });
    const output = result.stdout + result.stderr;
    if (result.status !== 1 || !output.includes(failure)) console.log(output);
    expect(result.error, name).toBeUndefined();
    expect(result.status, name).toBe(1);
    expect(output, name).toContain(failure);
    console.log(`Reverted ${name}: expected failure observed`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 90_000);
