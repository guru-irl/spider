import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { portableEnvelope, scopedHomeDigest, type ScopedLedgerRow } from "../roam/scoped-prefix";
import { assertHomeHistory, homeHistory } from "../roam/upgrade-history";
import type { OrdinaryChange } from "../roam/types";
import { A, B, apply, batch, replica } from "./roam-apply-fixture";

function envelopes(db: Db) {
  const rows = db.prepare("SELECT *, coalesce(wire_json,body_json) AS portable_json FROM roam_changes ORDER BY seq").all() as ScopedLedgerRow[];
  return rows.map(row => portableEnvelope(row, "global"));
}

it.each([1, 3])("same winner different history: compare %i archived transitions with a current projection", async count => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "home-history-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL("./fixtures/ledger-v14-process.mjs", import.meta.url));
  const files: { mode: string; file: string; stream: string }[] = JSON.parse(execFileSync(process.execPath,
    [fixture, process.env.LEDGER_V14_SOURCE!, root, "history", "presync"], { encoding: "utf8" }));
  const [sender, receiver] = files.filter(f => f.mode === (count === 1 ? "global" : "chain"));
  const source = openDb(sender.file), target = openDb(receiver.file);
  onTestFinished(() => { source.close(); target.close(); });
  const chain = envelopes(source);
  expect(chain.map(r => r.schema)).toEqual(Array(count).fill(14));
  expect(envelopes(target)).toEqual(chain);
  const current = replica("global", B);
  const changes: OrdinaryChange[] = [];
  // A history comparison, not a snapshot installer. Receipt slots 1 and 2
  // are real unrelated puts so the cursor alone cannot distinguish the pair.
  if (count === 3) {
    const other = replica("global", A);
    other.db.prepare("UPDATE roam_meta SET stream_id=?,capture_enabled=1").run(sender.stream);
    other.db.exec("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('m1','insight','one',1),('m2','insight','two',2)");
    for (const { seq: _, ...put } of envelopes(other.db)) changes.push({ ...put, schema: 15 } as OrdinaryChange);
  }
  const { seq: _, ...winner } = chain.at(-1)!;
  changes.push({ ...winner, schema: 15 } as OrdinaryChange);
  const now = Date.now();
  expect(apply(current, await batch(current, changes, { stream: sender.stream, now }), undefined, undefined, now).through).toBe(count);
  for (const db of [target, current.db]) {
    expect(db.prepare("SELECT * FROM session_homes").all()).toEqual(source.prepare("SELECT * FROM session_homes").all());
    expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(A, sender.stream)).toBe(count);
  }
  const expected = homeHistory(source, A, "parent");
  expect(expected).toEqual(scopedHomeDigest(chain));
  assertHomeHistory(target, A, "parent", expected);
  expect(() => assertHomeHistory(current.db, A, "parent", expected)).toThrow(/history/i);
  target.exec("UPDATE session_homes SET updated_at=999");
  expect(() => assertHomeHistory(target, A, "parent", expected)).toThrow(/history/i);
});
