import { createRequire } from "node:module";
import { writeSync } from "node:fs";
import { createServer } from "vite";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const file = process.argv[2];
const execute = Database.prototype.exec;
Database.prototype.exec = function (sql) {
  const result = execute.call(this, sql);
  if (this.name === file && this.inTransaction && sql.includes("CREATE TABLE poll_attempts")) {
    writeSync(1, "migration-started\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  return result;
};
const vite = await createServer({ configFile: false, appType: "custom", logLevel: "silent",
  server: { middlewareMode: true, hmr: false, watch: null }, ssr: { noExternal: ["@spider/db-core"] } });
try {
  const { upgradeUsage } = await vite.ssrLoadModule("/packages/host/src/usage/migrate.ts");
  upgradeUsage(file);
} finally { await vite.close(); }
