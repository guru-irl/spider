import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "@spider/db-core";

export function snapshotDatabase(db: Db): { version: unknown; schema: unknown[]; tables: Record<string, string[]> } {
  const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  const tables = Object.fromEntries(names.map(({ name }) => [name,
    (db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as unknown[]).map(row => JSON.stringify(row)).sort()]));
  return { version: db.pragma("user_version"), schema, tables };
}

export function applicationFiles(directory: string): string[] {
  return readdirSync(directory).filter(name => !/(?:-wal|-shm|-journal)$/.test(name)).sort();
}

export function applicationTree(root: string): string[] {
  const result: string[] = [];
  function walk(directory: string, prefix: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() && /(?:-wal|-shm|-journal)$/.test(entry.name)) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      result.push(`${entry.isDirectory() ? "d" : entry.isSymbolicLink() ? "l" : "f"}:${relative}`);
      if (entry.isDirectory()) walk(join(directory, entry.name), relative);
    }
  }
  walk(root, "");
  return result.sort();
}
