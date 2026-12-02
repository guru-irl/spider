import { openDbAt, openDbReadOnly, paths, type Db } from "@spider/db-core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ConversationEvent, ConversationJob } from "../protocol.js";
import { bootConversationWorker } from "../worker-entry.js";

let root: string;
let dbPath: string;
let channel: MessageChannel;

beforeEach(() => {
  root = mkdtempSync(join(paths.scratch("worktree", process.cwd()), "conversation-worker-"));
  dbPath = join(root, "repo.db");
  channel = new MessageChannel();
});

afterEach(() => {
  channel.port1.close();
  channel.port2.close();
  rmSync(root, { recursive: true, force: true });
});

function catchUp(file: string): ConversationJob {
  return { type: "catch-up", cwd: root, file };
}

function fixtureFile(): string {
  const file = join(root, "fixture.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  writeFileSync(file, [
    { type: "session", id: "fixture", cwd: root, timestamp },
    { type: "message", id: "first", timestamp, message: { role: "user", content: "first message" } },
    { type: "message", id: "second", timestamp, message: { role: "user", content: "second message" } },
  ].map(line => JSON.stringify(line) + "\n").join(""));
  return file;
}

function start(open: () => Db = () => openDbAt(dbPath, "repo")): Promise<ConversationEvent[]> {
  bootConversationWorker(channel.port1, { resolveTarget: () => ({ open, directories: [root] }) });
  return untilIdle();
}

function untilIdle(): Promise<ConversationEvent[]> {
  return new Promise(resolve => {
    const events: ConversationEvent[] = [];
    function receive(event: ConversationEvent) {
      events.push(event);
      if (event.type === "idle") {
        channel.port2.off("message", receive);
        resolve(events);
      }
    }
    channel.port2.on("message", receive);
  });
}

it("catches up a session file, then reports idle", async () => {
  const events = start();
  channel.port2.postMessage(catchUp(fixtureFile()));
  expect(await events).toEqual([{ type: "idle", received: 1 }]);
  const db = openDbReadOnly(dbPath)!;
  try {
    expect(db.prepare("SELECT text FROM conversation_messages ORDER BY seq").all()).toEqual([
      { text: "first message" }, { text: "second message" },
    ]);
  } finally { db.close(); }
});

it("runs a repeated job once more, not once per message", async () => {
  const job = catchUp(fixtureFile());
  const handles: Db[] = [];
  const events = start(() => {
    if (handles.length === 0) {
      // These arrive while the first job is running, not before it starts.
      for (let i = 0; i < 4; i++) channel.port2.postMessage(job);
    }
    const db = openDbAt(dbPath, "repo");
    handles.push(db);
    return db;
  });
  try {
    channel.port2.postMessage(job);
    expect(await events).toEqual([{ type: "idle", received: 5 }]);
    expect(handles).toHaveLength(2);
    expect(handles.every(db => !db.raw.open)).toBe(true);
  } finally {
    for (const db of handles) if (db.raw.open) db.close();
  }
});

it("reports an unreadable file without its path", async () => {
  const file = join(root, "missing.jsonl");
  const events = start();
  channel.port2.postMessage(catchUp(file));
  const received = await events;
  expect(received).toEqual([{ type: "warning", reason: "unreadable session file" }, { type: "idle", received: 1 }]);
  expect(JSON.stringify(received)).not.toContain(file);
});

it("skips a job in an unknown repository without warning", async () => {
  bootConversationWorker(channel.port1, { resolveTarget: () => undefined });
  const events = untilIdle();
  channel.port2.postMessage(catchUp(fixtureFile()));
  expect((await events).filter(event => event.type === "warning")).toEqual([]);
});

it("stops on a read-only database", async () => {
  openDbAt(dbPath, "repo").close();
  const events = start(() => openDbReadOnly(dbPath)!);
  channel.port2.postMessage(catchUp(fixtureFile()));
  expect(await events).toEqual([
    { type: "warning", reason: "database is read-only", stop: true },
    { type: "idle", received: 1 },
  ]);
});
