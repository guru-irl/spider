import { catchUpFile, conversationHits, readAround } from "@spider/context";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { seedConversation } from "./helpers/conversations.js";
import { headerLine, sessionDir, userEntry, writeLines } from "./helpers/sessions.js";
import { makeContentDb } from "./helpers/tmpdb.js";

it("finds a caught-up session by query and reads around its hit", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  const { repoDb, cleanup } = makeContentDb();
  const dir = sessionDir();
  try {
    const timestamp = "2026-10-02T17:27:00.000Z";
    const file = join(dir, "indexed.jsonl");
    const text = "Diagnose the quartz failure";
    writeLines(file, [
      headerLine("indexed", dir, timestamp),
      { type: "session_info", id: "name", timestamp, name: "Fix CI" },
      userEntry("context", "The build failed again", timestamp),
      userEntry("message", text, timestamp),
    ]);
    expect(await catchUpFile(repoDb, file, { isMember: cwd => cwd === dir })).toMatchObject({ status: "indexed", inserted: 2 });
    seedConversation(repoDb, {
      sessionId: "seeded", startedAt: timestamp, name: "Fix CI",
      messages: [{ entryAt: timestamp, entryId: "seed", part: 0, kind: "user", text }],
    });

    const hits = conversationHits(repoDb, { query: "quartz", limit: 3 });
    expect(hits).toHaveLength(2);
    const indexed = hits.find(hit => hit.id.startsWith("conv:indexed:"))!;
    const seeded = hits.find(hit => hit.id.startsWith("conv:seeded:"))!;
    const display = { kind: "conversation", title: "Fix CI · 2026-10-02 10:27 -07:00 · you", snippet: text };
    expect(indexed).toMatchObject(display);
    expect(seeded).toMatchObject(display);
    const around = readAround(repoDb, indexed.id);
    expect(around.text.split("\n")).toEqual([
      "Fix CI · indexed",
      "  2026-10-02 10:27 -07:00 · you: The build failed again",
      `> 2026-10-02 10:27 -07:00 · you: ${text}`,
    ]);
    expect(around.details[1]).toEqual(indexed);
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
