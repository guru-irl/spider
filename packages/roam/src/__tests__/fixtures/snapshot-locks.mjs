import assert from "node:assert/strict";
import { fstatSync, readdirSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createDiagnosticSnapshotReader, openDiagnosticSnapshot } from "../../diagnostic-snapshot.ts";

const [role, file] = process.argv.slice(2);
const db = new DatabaseSync(file);
if (role === "closer") {
  assert.equal(db.prepare("SELECT value FROM fixture").get().value, "committed");
  db.close();
} else if (role === "checkpoint") {
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 1, "the reader's index lock must still hold back a checkpoint");
  db.close();
} else {
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('committed')");
  const identity = ({ dev, ino }) => `${dev}:${ino}`;
  const sidecars = ["-wal", "-shm"].map(suffix => identity(statSync(file + suffix, { bigint: true })));
  const heldSidecars = () => {
    const held = new Map();
    for (const name of readdirSync(process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd")) {
      if (!/^\d+$/.test(name)) continue;
      // The directory listing can include the fd readdirSync itself just closed.
      try {
        const stat = fstatSync(Number(name), { bigint: true });
        held.set(identity(stat), Number(stat.nlink));
      } catch (error) {
        if (error.code !== "EBADF") throw error;
      }
    }
    return sidecars.map(id => held.has(id) ? { id, links: held.get(id) } : null);
  };
  assert(heldSidecars().every(Boolean), "writer must hold both original sidecars");
  if (role === "snapshot") {
    const snapshot = openDiagnosticSnapshot(file);
    assert(snapshot, "the real snapshot must open");
    try {
      assert.equal(snapshot.prepare("SELECT value FROM fixture").get().value, "committed");
    } finally {
      snapshot.close();
    }
  } else if (role === "reuse") {
    db.exec("BEGIN");
    assert.equal(db.prepare("SELECT value FROM fixture").get().value, "committed");
    const now = Date.now;
    Date.now = () => now() + 60_000; // Fresh stamps are never reused.
    let copies = 0;
    const reader = createDiagnosticSnapshotReader();
    const values = reader.memo(copy => { copies++; return copy.prepare("SELECT value FROM fixture").pluck().all(); });
    for (let read = 0; read < 2; read++) assert.deepEqual(values(file), ["committed"]);
    assert.equal(copies, 1, "the second read must take the reuse path");
  } else {
    assert.equal(role, "control");
  }
  process.on("message", message => {
    assert.equal(message, "observe");
    process.send(heldSidecars());
  });
  process.once("disconnect", () => db.close());
  process.send(heldSidecars());
}
