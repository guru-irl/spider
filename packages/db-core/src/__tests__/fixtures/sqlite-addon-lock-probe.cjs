const assert = require("node:assert/strict");
const { once } = require("node:events");

async function writer(db, firstPackage, secondPackage) {
  const First = require(firstPackage);
  const first = new First(db);
  let second;
  function readRow(connection) {
    connection.exec("BEGIN");
    assert.equal(connection.prepare("SELECT value FROM fixture").pluck().get(), 1);
  }
  async function acknowledge(phase) {
    const reply = once(process, "message");
    process.send({ phase, pid: process.pid, firstOpen: first.open });
    const [message] = await reply;
    assert.deepEqual(message, { ack: phase });
  }
  try {
    assert.equal(first.pragma("journal_mode = WAL", { simple: true }), "wal");
    first.exec("CREATE TABLE fixture(value INTEGER); INSERT INTO fixture VALUES (1)");
    readRow(first);
    await acknowledge("baseline");

    const Second = require(secondPackage);
    // The read-only connection cannot checkpoint and remove A's live WAL on close.
    second = new Second(db, { readonly: true, fileMustExist: true });
    readRow(second);
    await acknowledge("both-open");
    second.close();
    await acknowledge("second-closed");
  } finally {
    if (second?.open) second.close();
    first.close();
  }
}

// The Vitest parent is the observer. Keep every open handle in this writer PID.
writer(...process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => process.disconnect());
