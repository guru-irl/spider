import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db";
import { migrate, SCHEMA_VERSION } from "../migrate";
import { paths } from "../paths";
import { openDbAt, openDbReadOnlyAt } from "../registry";
import { validateRoamLayout } from "../roam/layout";
import { cleanupScratch, createReplica, scratchDbPath } from "../testutil";

const OBJECTS = ["conversation_meta", "conversation_sessions", "conversation_messages",
  "conversation_messages_by_session", "conversation_fts", "conversation_progress", "conversation_lease"];
const MACHINE = "11111111-1111-4111-8111-111111111111";

function objectNames(db: Db): string[] {
  return db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").pluck().all() as string[];
}
function columns(db: Db, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
}
function backups(): string[] {
  const dir = join(paths.globalRoot, "roam", "backups");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}
function dropConversations(db: Db): void {
  db.exec(`DROP INDEX IF EXISTS conversation_messages_by_session;
    DROP TABLE IF EXISTS conversation_fts;
    DROP TABLE IF EXISTS conversation_messages;
    DROP TABLE IF EXISTS conversation_sessions;
    DROP TABLE IF EXISTS conversation_progress;
    DROP TABLE IF EXISTS conversation_lease;
    DROP TABLE IF EXISTS conversation_meta;`);
}

afterEach(cleanupScratch);

describe("conversation tables", () => {
  it("creates the conversation tables in a fresh repo store", () => {
    const db = openDbAt(scratchDbPath("conv-fresh"), "repo");
    try {
      expect(objectNames(db)).toEqual(expect.arrayContaining(OBJECTS));
      expect(db.prepare("SELECT next_seq, length(generation) AS g FROM conversation_meta").get()).toEqual({ next_seq: 1, g: 32 });
    } finally { db.close(); }
  });

  it("adds the tables to an existing v14 repo store without a version bump or backup", () => {
    const file = scratchDbPath("conv-existing");
    const original = openDbAt(file, "repo");
    try {
      dropConversations(original);
      original.exec("INSERT INTO memory (uuid, category, content, created_at) VALUES ('old', 'insight', 'retained', 1)");
    } finally { original.close(); }
    const before = backups();
    const reopened = openDbAt(file, "repo");
    try {
      expect(objectNames(reopened)).toEqual(expect.arrayContaining(OBJECTS));
      expect(reopened.raw.pragma("user_version", { simple: true })).toBe(14);
      expect(SCHEMA_VERSION).toBe(14);
      expect(backups()).toEqual(before);
      expect(reopened.prepare("SELECT content FROM memory WHERE uuid = 'old'").pluck().get()).toBe("retained");
      expect(reopened.prepare("SELECT next_seq, length(generation) AS g FROM conversation_meta").get()).toEqual({ next_seq: 1, g: 32 });
    } finally { reopened.close(); }
  });

  it("repairs a missing index without resetting the conversation counter", () => {
    const file = scratchDbPath("conv-partial");
    const original = openDbAt(file, "repo");
    try {
      original.exec("UPDATE conversation_meta SET next_seq = 7; DROP INDEX conversation_messages_by_session");
    } finally { original.close(); }
    const reopened = openDbAt(file, "repo");
    try {
      expect(objectNames(reopened)).toContain("conversation_messages_by_session");
      expect(reopened.prepare("SELECT next_seq FROM conversation_meta").pluck().get()).toBe(7);
      const before = { changes: reopened.prepare("SELECT total_changes() AS n").get(), schema: reopened.pragma("schema_version") };
      migrate(reopened, "repo");
      expect({ changes: reopened.prepare("SELECT total_changes() AS n").get(), schema: reopened.pragma("schema_version") }).toEqual(before);
    } finally { reopened.close(); }
  });

  it("leaves a missing counter row untouched until a writable open", () => {
    const file = scratchDbPath("conv-readonly-counter");
    const original = openDbAt(file, "repo");
    try { original.exec("DELETE FROM conversation_meta"); }
    finally { original.close(); }

    const reader = openDbReadOnlyAt(file);
    expect(reader).toBeDefined();
    try { expect(reader!.prepare("SELECT id FROM conversation_meta").get()).toBeUndefined(); }
    finally { reader?.close(); }

    const writer = openDbAt(file, "repo");
    try { expect(writer.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").pluck().get()).toBe(1); }
    finally { writer.close(); }
  });

  it.each(["worktree", "global"] as const)("keeps %s stores free of conversation tables", scope => {
    const db = openDbAt(scratchDbPath(`conv-${scope}`), scope);
    try { expect(objectNames(db).filter(name => name.startsWith("conversation_"))).toEqual([]); }
    finally { db.close(); }
  });

  it.each([false, true])("adds no triggers and keeps roam capture on (deployed=%s)", deployed => {
    const replica = createReplica("repo", MACHINE);
    try {
      if (deployed) dropConversations(replica.db);
      replica.db.exec("UPDATE roam_meta SET capture_enabled = 1 WHERE id = 1");
      migrate(replica.db, "repo", { machineId: MACHINE, globalRoot: replica.root });
      expect(objectNames(replica.db)).toEqual(expect.arrayContaining(OBJECTS));
      expect(validateRoamLayout(replica.db, "repo", "inspect").triggerDrift).toEqual([]);
      expect(replica.db.prepare("SELECT count(*) FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%conversation%'").pluck().get()).toBe(0);
      expect(replica.db.prepare("SELECT capture_enabled FROM roam_meta WHERE id = 1").pluck().get()).toBe(1);
    } finally { replica.close(); }
  });

  it("keeps only portable columns in the portable tables", () => {
    const db = openDbAt(scratchDbPath("conv-columns"), "repo");
    try {
      expect(columns(db, "conversation_sessions")).toEqual(["session_id", "rev", "started_at", "name", "first_words"]);
      expect(columns(db, "conversation_messages")).toEqual(["id", "seq", "row_key", "session_id", "entry_at", "entry_id", "part", "kind", "label", "text"]);
    } finally { db.close(); }
  });
});
