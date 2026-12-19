import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { readFileSync } from "node:fs";
import { migrate, openDb, type Db } from "@spider/db-core";
import { canonicalScopedJson, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import type { CheckedFile, RootProof, Selected, Sha } from "@spider/db-core/roam/upgrade-contracts";
import type { Home } from "@spider/db-core/roam/types";
import { homeHistory } from "@spider/db-core/roam/upgrade-history";
import { describeSeed } from "@spider/db-core/roam/upgrade-readback";
import { confirmNativeReadback, installCheckedProof, putPlan, putRoot, readUpgrade, saveAck, saveBinding, saveRelease } from "@spider/db-core/roam/upgrade-state";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";

function digest(value: unknown): Sha {
  return createHash("sha256").update(canonicalScopedJson(value)).digest("hex") as Sha;
}

const generation = digest("generation"), manifest = digest("manifest");
const evidence = { release: digest("release"), backup: digest("backup"), manifest, dispositions: [] };

/** A hub owns the parent, but the sibling still lacks a verified zero receipt. */
export function installHome(db: Db, global: Db, cwd: string, replica = false): {
  admission: Home & { state: "running"; destination: null }; key: string; release(): void; verifySibling(): void;
} {
  const key = "worktree:example:main", root = "parent", machine = readUpgrade(db).machine;
  const peer = "22222222-2222-4222-8222-222222222222";
  const epoch = replica ? 3 : 1, moveId = replica ? `v0-${machine}` : null;
  const admission = { sessionId: root, machineId: machine, epoch, updatedAt: epoch, moveId, state: "running" as const, destination: null };
  global.exec("UPDATE roam_meta SET store_key='global',capture_enabled=1");
  global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('example','main',?)").run(cwd);
  global.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?, ?,1,1,'running')`).run(root, replica ? peer : machine);
  const history = homeHistory(global, machine, root);
  if (replica) {
    global.prepare(`UPDATE session_homes SET epoch=2,updated_at=2,state='moving',move_id=?,destination=?`).run(moveId, machine);
    global.prepare(`UPDATE session_homes SET epoch=3,updated_at=3,state='running',destination=NULL,machine_id=?`).run(machine);
  }
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('sibling',1,?)").run(peer);
  db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(key);
  db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',?,'active')").run(epoch);
  const receiver = readScopedStoreIdentity(db), initial = readUpgrade(global);
  const pin = { machine, key, instance: receiver.instance, stream: receiver.store.stream } as const;
  const catalog = { machine, key: "global", instance: initial.instance, stream: initial.stream! } as const;
  const home = { ...pin, through: 0, digest: digest([]) };
  const origin = { project: key, root, input: digest("input"), home, epoch: 1, history };
  const local = describeSeed(db, { ...origin, kind: "home", rows: [] }, { after: 0, through: 0, ids: [] });
  const remote = { ...origin, home: { ...home, machine: peer, instance: digest(peer), stream: peer } };
  const sibling = { ...remote, root: "sibling" };
  const { result: _result, ...description } = local;
  const pending = { ...description, ...remote };
  const value = replica ? { ...pending, result: digest(pending) } : local;
  const ready: RootProof = replica ? { kind: "waiting", origin: remote, expected: null } : { kind: "home", value, mapping: [] };
  const waiting: RootProof = { kind: "waiting", origin: sibling, expected: null };
  const expected = { ...description, ...sibling };
  global.raw.transaction(() => {
    const holders = [catalog, pin];
    global.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...initial, ...evidence,
      kind: "upgrade", key: "global", cut: { ...catalog, through: 1, digest: history.sha256 }, inventory: digest(catalog), roots: digest([]) }), '["store"]');
    saveBinding(global, { generation, hub: machine });
    putPlan(global, { digest: digest(holders), hub: machine, holders });
  }).immediate();
  db.raw.transaction(() => {
    db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...readUpgrade(db), ...evidence,
      kind: "upgrade", key, cut: home, inventory: digest(pin), roots: digest([ready, waiting]) }), '["store"]');
    saveBinding(db, { generation, hub: machine });
    putRoot(db, key, root, ready.kind === "waiting" ? { ...ready, expected: value } : ready);
    putRoot(db, key, sibling.root, { ...waiting, expected: { ...expected, result: digest(expected) } });
    saveAck(db, { receiver, manifest, generation, cuts: [value.home], entries: [{ kind: "verified", root, result: value.result, rows: value.rows }] });
  }).immediate();
  function release() {
    for (const store of [global, db]) store.raw.transaction(() => saveRelease(store, key,
      { root, result: value.result, generation, receipts: digest(receiver), tip: homeHistory(global, machine, root) })).immediate();
  }
  function verifySibling() {
    db.raw.transaction(() => saveAck(db, { receiver, manifest, generation, cuts: [sibling.home],
      entries: [{ kind: "verified", root: sibling.root, result: digest(expected), rows: expected.rows }] })).immediate();
  }
  return { admission, key, release, verifySibling };
}

/** Use the v14 conversion transaction, then verify the committed mapping before host startup. */
export function convertNative(db: Db, project: string, root: string, machine: string): void {
  const file = db.raw.name, globalRoot = dirname(project);
  db.close();
  const input = inspectLegacyFile(file, "worktree", { nativeProject: project, scratchRoot: globalRoot });
  if (input.kind !== "present") throw Error("Missing historical worktree");
  const { inventory } = input;
  const source = inventory.tables.todos?.rows[0];
  if (!source) throw Error("Missing historical todo");
  const target = openDb(file);
  try {
    const row = target.prepare(`SELECT id,session_id AS session,seq,uuid,text,created_at AS created,updated_at AS updated
      FROM todos WHERE session_id=?`).get(root) as Omit<Selected, "instance" | "digest">;
    const selected = { ...row, instance: inventory.file.instance };
    const upgrade: CheckedFile = { inventory, globalRoot, machine, manifest, release: evidence.release,
      generation, homes: [], plan: null, roots: [{ kind: "native", project, root, input: digest(selected),
        rows: [{ ...selected, digest: digest(selected) }] }], dispositions: [{ kind: "convert", reason: "open todo",
          id: String(row.id), instance: selected.instance, digest: digest(source) }] };
    migrate(target, "worktree", { machineId: machine, globalRoot, projectKey: project }, {
      upgrade, installUpgrade(store, backup) {
        installCheckedProof(store, upgrade, createHash("sha256").update(readFileSync(backup)).digest("hex") as Sha);
        saveBinding(store, { generation, hub: machine });
      },
    });
    confirmNativeReadback(target);
  } finally { target.close(); }
}
