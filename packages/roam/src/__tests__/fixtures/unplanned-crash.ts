import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { openDb } from "@spider/db-core";
import type { Operation, RoamConfig } from "../../contracts";
import { receiveUnplannedJoin } from "../../unplanned-receive";

const input = JSON.parse(process.argv[2]) as { file: string; config: RoamConfig; operation: Operation; when: "linked" | "before" | "after" };
const db = openDb(input.file, { fileMustExist: true });
if (input.when === "linked") {
  const link = fs.linkSync;
  fs.linkSync = (...args) => { link(...args); process.kill(process.pid, "SIGKILL"); };
  syncBuiltinESMExports();
}
if (input.when === "before") {
  db.raw.function("crash_join", () => { process.kill(process.pid, "SIGKILL"); return 0; });
  db.exec("CREATE TEMP TRIGGER crash_join BEFORE INSERT ON main.roam_store_links BEGIN SELECT crash_join(); END");
}
receiveUnplannedJoin(db, input.config, input.operation);
if (input.when === "after") process.kill(process.pid, "SIGKILL");
throw new Error("Join did not reach the crash point");
