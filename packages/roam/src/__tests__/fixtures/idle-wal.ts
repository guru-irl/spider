import { openDbReadOnly } from "@spider/db-core";

// Keep one idle connection to this test's DB to avoid checkpointing on each
// writer close. Writes, transaction boundaries, and roll-forward stay real.
export function openIdleWalReader(file: string) {
  const db = openDbReadOnly(file);
  if (!db) throw new Error("Missing fixture database");
  try {
    db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
