import { afterEach, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import type { Peer } from "../contracts";
import { openJournal, pruneJournal } from "../journal";
import { publishDirectPeerLocked, readDirectPeerIntent } from "../peer-publication";
import { openPeerReservations, type EnrollmentReservation, type FreshEnrollmentRequest, type PeerReservations, type ProvisionAttemptBinding } from "../peer-reservations";
import { prepareOrdinaryPublicationLocked } from "../provision-config";
import { readPeerRevocation, revokeMachine } from "../revocation";

const HUB = "10000000-0000-4000-8000-000000000001";
const BOX = "10000000-0000-4000-8000-000000000002";
const OTHER = "10000000-0000-4000-8000-000000000003";
const HASH = "a".repeat(64);
const PATHS = { node: "/home/demo/bin/node", core: "/home/demo/bin/hc", globalRoot: "/home/demo/spider",
  npmPrefix: "/home/demo/runtime", agentDir: "/home/demo/agent", coreUnit: "herdr-core.service" };
const CORE = { local: "hub-core", remote: "core-a" };
const LEGACY: EnrollmentReservation = { version: 1, hubMachineId: HUB, machineId: BOX, alias: "box-a", core: CORE,
  paths: PATHS, operationId: "trial" };

const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
function fixture(peers: readonly Peer[] = []) {
  const f = createReplica("global", HUB); fixtures.push(f);
  const roam = join(f.root, "roam"), file = join(roam, "journal.db"), legacy = join(roam, "setup-peer.json");
  const journal = openJournal(file), config = join(roam, "config.json"), routes = join(roam, "intercom-v0.json");
  const write = (target: string, value: unknown) => writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  const configure = (roster: readonly Peer[]) => write(config, { enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: roster, coreUnit: "launchd" });
  const route = (sendTo: readonly Peer[]) => write(routes, { version: 1, sendTo, acceptFrom: [] });
  configure(peers); route([]);
  write(join(roam, "machine.json"), { machineId: HUB });
  const store = () => openPeerReservations(f.root);
  function locked<T>(work: (reservations: PeerReservations) => T): Promise<T> {
    return withProcessLock(roam, "roam-configuration", async () => work(store()));
  }
  function stage(id: string) {
    const directory = join(roam, "provision-source", id), release = join(directory, "release.tgz");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(release, "original release", { mode: 0o600 });
    return release;
  }
  return { ...f, file, journal, legacy, config, routes, write, configure, route, store, locked, stage };
}
function fresh(alias = "box-a", operationId?: string, remote = "core-a"): FreshEnrollmentRequest {
  return { alias, paths: PATHS, core: { ...CORE, remote }, operationId };
}
function peer(saved: EnrollmentReservation): Peer {
  return { alias: saved.alias, machineId: saved.machineId, node: saved.paths.node, core: saved.paths.core,
    globalRoot: saved.paths.globalRoot, agentDir: saved.paths.agentDir, coreUnit: saved.paths.coreUnit,
    pi: `${saved.paths.npmPrefix}/bin/pi`, cli: `${saved.paths.npmPrefix}/spider-releases/${HASH}/node_modules/@guru-irl/spider/dist/roam/cli.mjs` };
}
function operation(saved: EnrollmentReservation, child = false) {
  return { id: child ? `${saved.operationId}-install` : saved.operationId, kind: child ? "provision" : "provision-cli",
    machineId: saved.machineId, expectedEpoch: null, args: {} };
}
function consent(journal: ReturnType<typeof openJournal>, saved: EnrollmentReservation, claim: boolean) {
  journal.begin(operation(saved));
  journal.record(saved.operationId, "human-consent", { actor: "fixture-user", at: 123, operationId: saved.operationId,
    target: saved.alias, machineId: saved.machineId, consent: "destination-auth", providers: [], files: [], releaseHash: HASH,
    settingsFingerprint: null, settingsKeys: [] });
  const child = operation(saved, true);
  journal.begin(child);
  journal.record(child.id, "provision-consent", { approved: true, enablesRoaming: true, target: saved.alias,
    machineId: saved.machineId, requestDigest: "b".repeat(64), providers: [], settingsPreview: null });
  if (claim) journal.record(child.id, "provision-identity-claimed", { machineId: saved.machineId });
}
function failedInstall(journal: ReturnType<typeof openJournal>, saved: EnrollmentReservation) {
  const installOperationId = operation(saved, true).id, reason = "npm-install-failed";
  journal.record(installOperationId, "done", { code: 1, reason, operationId: installOperationId, value: null, home: null, epoch: null, repairCommand: null });
  journal.finishProvision(saved.operationId, { code: 1, reason, installOperationId });
}
function ordinary(alias: string, machineId: string, operationId: string): ProvisionAttemptBinding {
  return { alias, machineId, operationId, installOperationId: `${operationId}-install`, mode: "ordinary" };
}

it("imports one literal reservation once, then stores a second independent alias", async () => {
  const f = fixture(); f.write(f.legacy, LEGACY);
  const before = readFileSync(f.legacy), release = f.stage(LEGACY.operationId);
  await f.locked(store => { store.importLegacy(); store.importLegacy(); });
  expect(f.store().get("box-a")).toEqual(LEGACY);
  const second = await f.locked(store => store.reserve(fresh("box-b", undefined, "core-b")));
  expect(second).toMatchObject({ alias: "box-b", hubMachineId: HUB, paths: PATHS });
  expect(second.machineId).not.toBe(BOX);
  expect(second.operationId).not.toBe("trial");
  expect(f.store().list()).toEqual([LEGACY, second]);
  expect(readFileSync(f.legacy)).toEqual(before);
  await expect(f.locked(store => store.abandon("box-a"))).resolves.toBe("trial");
  await f.locked(store => store.importLegacy());
  expect(f.store().get("box-a")).toBeNull();
  expect(f.store().list()).toEqual([second]);
  expect(readFileSync(f.legacy)).toEqual(before);
  expect(readFileSync(release, "utf8")).toBe("original release");
});

it("imports an exact already published peer and route without inventing success", async () => {
  const f = fixture([peer(LEGACY)]); f.route([peer(LEGACY)]); f.write(f.legacy, LEGACY);
  const config = readFileSync(f.config), routes = readFileSync(f.routes);
  await f.locked(store => store.importLegacy());
  expect(f.store().get("box-a")).toEqual(LEGACY);
  expect(f.journal.lookupOperation("trial")).toBeNull();
  expect(readFileSync(f.config)).toEqual(config);
  expect(readFileSync(f.routes)).toEqual(routes);
});

it("lets another alias enroll when the legacy config and route differ only by release", async () => {
  const original = peer(LEGACY), upgraded = { ...original, cli: original.cli.replace(HASH, "b".repeat(64)) };
  const f = fixture([upgraded]); f.route([original]); f.write(f.legacy, LEGACY);
  const before = [f.config, f.routes].map(file => readFileSync(file));
  const added = await f.locked(store => store.reserve(fresh("box-b", "other-op", "core-b")));
  expect(f.store().list()).toEqual([LEGACY, added]);
  expect([f.config, f.routes].map(file => readFileSync(file))).toEqual(before);
});

it("converges a reserved route at another release and records its actual publication preimage", async () => {
  const original = peer(LEGACY), upgraded = { ...original, cli: original.cli.replace(HASH, "b".repeat(64)) };
  const f = fixture([original]); f.route([original]); f.write(f.legacy, LEGACY);
  await f.locked(store => store.importLegacy());
  f.configure([upgraded]);
  const binding = ordinary("box-a", BOX, "converge");
  await f.locked(async store => {
    store.bindAttempt(binding);
    f.journal.begin(operation({ ...LEGACY, operationId: binding.operationId }));
    const intent = prepareOrdinaryPublicationLocked(f.root, upgraded, upgraded, binding.operationId);
    if (!intent) throw new Error("Missing managed publication");
    await publishDirectPeerLocked(f.root, intent);
  });
  expect(JSON.parse(readFileSync(f.routes, "utf8")).sendTo).toEqual([upgraded]);
  expect(readDirectPeerIntent(f.root, binding.operationId)?.before).toEqual({ peer: upgraded, route: original });
  expect(f.store().get("box-a")).toEqual(LEGACY);
});

it.each([
  { node: "/home/demo/other-node" },
  { cli: "/home/demo/other-runtime/bin/spider" },
  { cli: peer(LEGACY).cli.replace(HASH, "x".repeat(64)) },
])("refuses legacy route drift outside the managed release pattern: %j", async change => {
  const original = peer(LEGACY), f = fixture([original]);
  f.route([{ ...original, ...change }]); f.write(f.legacy, LEGACY);
  await expect(f.locked(store => store.importLegacy())).rejects.toThrow("provision-enrollment-conflict");
  expect(f.store().list()).toEqual([]);
});

it("imports a config-only interrupted legacy enrollment with matching consent and claim, leaving it pending", async () => {
  const f = fixture([peer(LEGACY)]); f.write(f.legacy, LEGACY); consent(f.journal, LEGACY, true);
  const actions = f.journal.read("trial-install"), routes = readFileSync(f.routes);
  await f.locked(store => store.importLegacy());
  expect(f.store().get("box-a")).toEqual(LEGACY);
  expect(f.journal.lookupOperation("trial")?.state).toBe("pending");
  expect(f.journal.read("trial-install")).toEqual(actions);
  expect(readFileSync(f.routes)).toEqual(routes);
});

it.each(["malformed", "symlink", "wrong hub", "route only", "unproved config only", "wrong release claim"] as const)(
  "refuses legacy import with %s and preserves existing evidence", async fault => {
    const f = fixture(), sentinel = { id: "existing", kind: "sync", machineId: OTHER, expectedEpoch: null, args: {} };
    f.journal.begin(sentinel); f.journal.record(sentinel.id, "started", { protected: true });
    if (fault === "malformed") writeFileSync(f.legacy, "not-json", { mode: 0o600 });
    else if (fault === "symlink") {
      f.write(join(f.root, "private.json"), LEGACY); symlinkSync(join(f.root, "private.json"), f.legacy);
    } else {
      f.write(f.legacy, fault === "wrong hub" ? { ...LEGACY, hubMachineId: OTHER } : LEGACY);
      if (fault === "route only") f.route([peer(LEGACY)]);
      if (fault === "unproved config only") f.configure([peer(LEGACY)]);
      if (fault === "wrong release claim") {
        f.configure([{ ...peer(LEGACY), cli: peer(LEGACY).cli.replace(HASH, "b".repeat(64)) }]);
        consent(f.journal, LEGACY, true);
      }
    }
    const before = [f.legacy, f.config, f.routes].map(file => readFileSync(file));
    await expect(f.locked(store => store.importLegacy())).rejects.toThrow();
    expect(f.store().list()).toEqual([]);
    expect(f.journal.read("existing")).toEqual([{ action: "started", result: { protected: true } }]);
    expect([f.legacy, f.config, f.routes].map(file => readFileSync(file))).toEqual(before);
  });

it("refuses an initial import that conflicts with an existing alias row", async () => {
  const f = fixture();
  const saved = await f.locked(store => store.reserve(fresh("box-a", "other-op")));
  // Simulate an existing reservation with no import receipt, to test the row
  // conflict independently of the changed-legacy-digest check.
  const db = openDb(f.file);
  try { db.exec("DELETE FROM roam_peer_reservation_import"); } finally { db.close(); }
  f.write(f.legacy, LEGACY);
  await expect(f.locked(store => store.importLegacy())).rejects.toThrow("provision-enrollment-conflict");
  expect(f.store().list()).toEqual([saved]);
});

it("refuses a changed legacy file with an import-specific reason", async () => {
  const f = fixture(); f.write(f.legacy, LEGACY);
  await f.locked(store => store.importLegacy());
  writeFileSync(f.legacy, Buffer.concat([readFileSync(f.legacy), Buffer.from("\n")]));
  await expect(f.locked(store => store.reserve(fresh("box-b", "other-op", "core-b"))))
    .rejects.toThrow("provision-reservation-import-conflict");
  expect(f.store().list()).toEqual([LEGACY]);
});

it("allows another writer after the imported setup file is no longer present", async () => {
  const f = fixture(); f.write(f.legacy, LEGACY);
  await f.locked(store => store.importLegacy());
  unlinkSync(f.legacy);
  const added = await f.locked(store => store.reserve(fresh("box-b", "other-op", "core-b")));
  expect(f.store().list()).toEqual([LEGACY, added]);
  expect(existsSync(f.legacy)).toBe(false);
});

it("refuses a legacy setup file with public read permission", async () => {
  const f = fixture(); f.write(f.legacy, LEGACY); chmodSync(f.legacy, 0o644);
  await expect(f.locked(store => store.importLegacy())).rejects.toThrow("provision-reservation-invalid");
  expect(f.store().list()).toEqual([]);
});

it("records verified absence and refuses a legacy file introduced later", async () => {
  const f = fixture();
  const saved = await f.locked(store => store.reserve(fresh("box-b", "other-op", "core-b")));
  f.write(f.legacy, LEGACY);
  await expect(f.locked(store => store.importLegacy())).rejects.toThrow("provision-reservation-import-conflict");
  expect(f.store().list()).toEqual([saved]);
});

it.each([
  ["trial", "trial-install", false, false], ["trial-install", "trial", false, false],
  ["trial", "trial-install", true, false], ["trial-install", "trial", true, false],
  ["trial", "trial-install", false, true], ["trial-install", "trial", false, true],
] as const)("keeps both IDs owned for %s then %s (ordinary first=%s second=%s)", async (first, next, ordinaryFirst, ordinaryNext) => {
  const old = { ...LEGACY, machineId: OTHER, alias: "ordinary-box", operationId: first };
  const f = fixture(ordinaryFirst || ordinaryNext ? [peer(old)] : []);
  const configuredCores = [{ alias: old.alias, machineId: OTHER, coreId: "ordinary-core" }];
  const firstOwner = await f.locked(store => {
    if (ordinaryFirst) { store.bindAttempt(ordinary(old.alias, OTHER, first)); return old; }
    return store.reserve({ ...fresh("box-a", first), configuredCores });
  });
  f.journal.begin(operation(firstOwner));
  f.journal.record(first, "stage-pinned", { private: true });
  const firstRows = f.journal.read(first), before = f.store().list(), release = f.stage(first);
  await expect(f.locked(store => ordinaryNext ? store.bindAttempt(ordinary(old.alias, OTHER, next))
    : store.reserve({ ...fresh("box-b", next, "core-b"), configuredCores })))
    .rejects.toThrow("provision-operation-arguments-changed");
  expect(f.store().list()).toEqual(before);
  expect(f.journal.read(first)).toEqual(firstRows);
  expect(f.journal.lookupOperation(next)).toBeNull();
  expect(readFileSync(release, "utf8")).toBe("original release");
  expect(existsSync(join(f.root, "roam", "provision-source", next))).toBe(false);
});

it.each(["legacy parent", "legacy child", "staged parent", "staged child", "staged outer"] as const)(
  "does not claim IDs whose %s already exists outside the attempt table", async evidence => {
    const f = fixture(), request = fresh("box-b", evidence.endsWith("parent") ? "trial-install" : "trial", "core-b");
    let release: string | undefined;
    if (evidence === "legacy parent") f.journal.begin(operation(LEGACY));
    if (evidence === "legacy child") f.journal.begin(operation(LEGACY, true));
    if (evidence.startsWith("staged")) release = f.stage(evidence === "staged child" ? "trial-install" : "trial");
    await expect(f.locked(store => store.reserve(request))).rejects.toThrow("provision-operation-arguments-changed");
    expect(f.store().list()).toEqual([]);
    if (release) expect(readFileSync(release, "utf8")).toBe("original release");
  });

it("binds an exact old ordinary attempt with matching consent and leaves its journal and staging alone", async () => {
  const f = fixture([peer(LEGACY)]); consent(f.journal, LEGACY, false);
  const release = f.stage("trial"), before = f.journal.read("trial");
  const binding = ordinary("box-a", BOX, "trial");
  await f.locked(store => { store.bindAttempt(binding); store.bindAttempt(binding); });
  expect(f.journal.read("trial")).toEqual(before);
  expect(readFileSync(release, "utf8")).toBe("original release");
  expect(f.store().list()).toEqual([]);
});

it("replays only exact alias spelling, paths, operation ID and core", async () => {
  const f = fixture(), request = fresh("box-d", "trial", "core-d");
  const saved = await f.locked(store => store.reserve(request));
  expect(await f.locked(store => store.reserve({ ...request, operationId: undefined }))).toEqual(saved);
  for (const mismatch of [{ ...request, alias: "Box-D" }, { ...request, paths: { ...PATHS, node: "/home/demo/other-node" } },
    { ...request, core: { ...request.core, local: "changed-hub" } }, { ...request, core: { ...request.core, remote: "changed-box" } },
    { ...request, operationId: "different" }]) {
    await expect(f.locked(store => store.reserve(mismatch))).rejects.toThrow();
    expect(f.store().list()).toEqual([saved]);
  }
  expect(f.store().get("BOX-D")).toEqual(saved);
});

it.each(["mac", "ALL", BOX])("refuses an enrollment alias reserved for another selector: %s", async alias => {
  const f = fixture();
  await expect(f.locked(store => store.reserve(fresh(alias)))).rejects.toThrow();
  expect(f.store().list()).toEqual([]);
});

it("refuses remote core reuse across both reserved and unreserved configured aliases", async () => {
  const f = fixture([peer({ ...LEGACY, alias: "configured-box" })]);
  const unreserved = [{ alias: "configured-box", machineId: BOX, coreId: "configured-core" }];
  await expect(f.locked(store => store.reserve(fresh("box-b", "second", "core-b")))).rejects.toThrow("provision-core-unverified");
  await expect(f.locked(store => store.reserve({ ...fresh("box-b", "second", "configured-core"), configuredCores: unreserved })))
    .rejects.toThrow("provision-enrollment-conflict");
  const saved = await f.locked(store => store.reserve({ ...fresh("box-b", "second", "core-b"), configuredCores: unreserved }));
  await expect(f.locked(store => store.reserve({ ...fresh("box-c", "third", "core-b"), configuredCores: unreserved })))
    .rejects.toThrow("provision-enrollment-conflict");
  expect(f.store().list()).toEqual([saved]);
});

it("does not require a core observation for a revoked unreserved peer", async () => {
  const retired = peer({ ...LEGACY, alias: "retired-box" }), f = fixture([retired]);
  f.route([retired]);
  const db = openDb(f.file);
  try { revokeMachine(db, retired.machineId); } finally { db.close(); }
  const added = await f.locked(store => store.reserve(fresh("box-b", "next-op", "core-b")));
  expect(f.store().list()).toEqual([added]);
  expect(readPeerRevocation(f.root, retired.machineId)).toBe(true);
});

it("does not record a late yes for an abandoned reservation even when the alias is reserved again", async () => {
  const f = fixture(), saved = await f.locked(store => store.reserve(fresh("box-a", "trial")));
  f.journal.begin(operation(saved));
  await f.locked(store => store.abandon("box-a"));
  const replacement = await f.locked(store => store.reserve(fresh("box-a", "new-id")));
  expect(replacement.machineId).not.toBe(saved.machineId);
  f.journal.begin(operation(replacement));
  const approve = (row: EnrollmentReservation) => () => f.journal.record(row.operationId, "human-consent", { machineId: row.machineId });
  await expect(f.locked(store => store.recordConsent(saved, approve(saved)))).rejects.toThrow("provision-enrollment-conflict");
  expect(f.journal.read("trial").some(row => row.action === "human-consent")).toBe(false);
  await f.locked(store => store.recordConsent(replacement, approve(replacement)));
  expect(f.journal.read("new-id")).toEqual([{ action: "human-consent", result: { machineId: replacement.machineId } }]);
});

it("commits pre-consent abandonment and both journal completions together", async () => {
  const f = fixture(), saved = await f.locked(store => store.reserve(fresh("box-a", "trial")));
  f.journal.begin(operation(saved)); f.journal.begin(operation(saved, true));
  const ids = ["trial", "trial-install"];
  const db = openDb(f.file);
  try {
    db.exec(`CREATE TRIGGER stop_abandon BEFORE DELETE ON roam_peer_reservations BEGIN
      SELECT RAISE(ABORT, 'fixture interrupted reservation removal');
    END`);
    await expect(f.locked(store => store.abandon("box-a"))).rejects.toThrow("fixture interrupted reservation removal");
    expect(f.store().get("box-a")).toEqual(saved);
    expect(ids.map(id => f.journal.lookupOperation(id)?.state)).toEqual(["pending", "pending"]);
    db.exec("DROP TRIGGER stop_abandon");
  } finally { db.close(); }
  await expect(f.locked(store => store.abandon("box-a"))).resolves.toBe("trial");
  expect(f.store().get("box-a")).toBeNull();
  expect(ids.map(id => f.journal.lookupOperation(id)?.state)).toEqual(["done", "done"]);
});

it("does not record consent or abandon when a reservation has lost its attempt owner", async () => {
  const f = fixture(), saved = await f.locked(store => store.reserve(fresh("box-a", "trial")));
  f.journal.begin(operation(saved));
  const db = openDb(f.file);
  try { db.prepare("DELETE FROM roam_provision_attempts WHERE operation_id=?").run(saved.operationId); } finally { db.close(); }
  await expect(f.locked(store => store.recordConsent(saved, () => f.journal.record(saved.operationId, "human-consent", { machineId: saved.machineId }))))
    .rejects.toThrow("provision-operation-arguments-changed");
  await expect(f.locked(store => store.abandon("box-a"))).rejects.toThrow("provision-operation-arguments-changed");
  expect(f.journal.read("trial")).toEqual([]);
  expect(f.store().get("box-a")).toEqual(saved);
});

it("retains the active reservation and both completed receipts across pruning and reopen", async () => {
  const f = fixture(), saved = await f.locked(store => store.reserve(fresh("box-a", "trial")));
  consent(f.journal, saved, true); failedInstall(f.journal, saved);
  const id = "accept-00000000-0000-4000-8000-000000000099";
  f.journal.begin({ id, kind: "sync-accept", machineId: OTHER, expectedEpoch: null, args: {} });
  f.journal.record(id, "done", { ok: true });
  const db = openDb(f.file);
  try { db.prepare("UPDATE roam_operations SET released=1 WHERE operation_id=?").run(id); } finally { db.close(); }
  expect(await pruneJournal(f.file, Date.now() + 1_000, "hub", new Set(), () => false)).toBe(1);
  expect(f.journal.lookupOperation("trial")?.state).toBe("done");
  expect(f.journal.lookupOperation("trial-install")?.state).toBe("done");
  await f.locked(store => store.importLegacy());
  expect(f.store().get("box-a")).toEqual(saved);
});

it.each(["unknown claim", "pending installer", "publication intent", "already routed"] as const)(
  "refuses to abandon after consent while there is %s", async why => {
    const f = fixture(), saved = await f.locked(store => store.reserve(fresh("box-a", "trial")));
    consent(f.journal, saved, why !== "unknown claim");
    if (why === "publication intent") {
      f.journal.record("trial", "peer-publication-intent", { alias: saved.alias });
      failedInstall(f.journal, saved);
    }
    if (why === "already routed") { f.route([peer(saved)]); failedInstall(f.journal, saved); }
    await expect(f.locked(store => store.abandon("box-a"))).rejects.toThrow("provision-abandon-refused");
    expect(f.store().get("box-a")).toEqual(saved);
    expect(readPeerRevocation(f.root, saved.machineId)).toBe(false);
  });

it("can abandon a denied reservation without fencing an unclaimed identity", async () => {
  const f = fixture(), saved = await f.locked(store => store.reserve(fresh("box-a", "trial")));
  f.journal.begin(operation(saved)); f.journal.begin(operation(saved, true));
  f.journal.record("trial-install", "done", { code: 1, reason: "consent-refused", operationId: "trial-install",
    value: null, home: null, epoch: null, repairCommand: null });
  f.journal.record("trial", "provision-terminal-request", { installOperationId: "trial-install", releaseHash: HASH, contextDigest: "b".repeat(64) });
  f.journal.finishProvision("trial", { code: 1, reason: "consent-refused", installOperationId: "trial-install" });
  await expect(f.locked(store => store.abandon("box-a"))).resolves.toBe("trial");
  expect(f.store().get("box-a")).toBeNull();
  expect(readPeerRevocation(f.root, saved.machineId)).toBe(false);
  await expect(f.locked(store => store.reserve(fresh("box-a", "trial")))).rejects.toThrow("provision-operation-arguments-changed");
});

it("fences an exact unpublished failed candidate and leaves its files for inspection", async () => {
  const f = fixture(), globalRoot = join(f.root, "candidate");
  mkdirSync(globalRoot, { mode: 0o700 });
  const original = join(globalRoot, "keep.txt"); writeFileSync(original, "candidate data", { mode: 0o600 });
  const saved = await f.locked(store => store.reserve({ ...fresh("box-a", "trial"), paths: { ...PATHS, globalRoot } }));
  consent(f.journal, saved, true); failedInstall(f.journal, saved);
  await expect(f.locked(store => store.abandon("box-a"))).resolves.toBe("trial");
  expect(readPeerRevocation(f.root, saved.machineId)).toBe(true);
  expect(f.store().get("box-a")).toBeNull();
  expect(readFileSync(original, "utf8")).toBe("candidate data");
  const next = await f.locked(store => store.reserve(fresh("box-a", "new-id")));
  expect(next.machineId).not.toBe(saved.machineId);
  expect(readPeerRevocation(f.root, saved.machineId)).toBe(true);
});

it("can resume an abandon interrupted after fencing the candidate", async () => {
  const f = fixture(), request = fresh("box-a", "trial"), saved = await f.locked(store => store.reserve(request));
  consent(f.journal, saved, true); failedInstall(f.journal, saved);
  const db = openDb(f.file);
  try {
    db.exec(`CREATE TRIGGER stop_abandon BEFORE DELETE ON roam_peer_reservations BEGIN
      SELECT RAISE(ABORT, 'fixture interrupted reservation removal');
    END`);
    await expect(f.locked(store => store.abandon("box-a"))).rejects.toThrow("fixture interrupted reservation removal");
    expect(readPeerRevocation(f.root, saved.machineId)).toBe(true);
    expect(f.store().get("box-a")).toEqual(saved);
    await expect(f.locked(store => store.reserve(request))).rejects.toThrow("machine-revoked");
    db.exec("DROP TRIGGER stop_abandon");
  } finally { db.close(); }
  await expect(f.locked(store => store.abandon("box-a"))).resolves.toBe("trial");
  expect(f.store().get("box-a")).toBeNull();
  expect(readPeerRevocation(f.root, saved.machineId)).toBe(true);
});
