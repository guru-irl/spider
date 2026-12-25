import { openDb } from "@spider/db-core";
import { admitSession } from "../../unplanned-join";
import type { StoreKey } from "@spider/db-core/roam/types";

const input = JSON.parse(process.argv[2]) as { file: string; machine: string; key: StoreKey; stream: string };
const db = openDb(input.file, { fileMustExist: true });
admitSession(db, input.machine, input.key, input.stream, "root", { rows: 4, ledger: 5 });
process.kill(process.pid, "SIGKILL");
throw new Error("Fixture did not stop");
