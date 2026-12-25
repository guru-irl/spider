import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { inspectLiveSession } from "../relocate/live-session";

const reads = vi.hoisted(() => ({ done: null as null | (() => void) }));
vi.mock("node:fs", async load => {
  const real = await load<typeof import("node:fs")>();
  return { ...real, readSync: (...args: unknown[]) => {
    const count = (real.readSync as (...values: unknown[]) => number)(...args);
    reads.done?.();
    return count;
  } };
});

const entry = (id: string, parentId: string | null) => JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z",
  message: { role: "user", content: [{ type: "text", text: id }] } }) + "\n";
function transcript(): string {
  const directory = mkdtempSync(join(tmpdir(), "live-session-")), file = join(directory, "agent.jsonl");
  onTestFinished(() => { reads.done = null; rmSync(directory, { recursive: true, force: true }); });
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "agent", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" })}\n${entry("a", null)}`);
  return file;
}

it("reads a transcript again when its agent added a message meanwhile", () => {
  const file = transcript();
  reads.done = () => { reads.done = null; appendFileSync(file, entry("b", "a")); };
  expect(inspectLiveSession(file, "agent").session).toMatchObject({ cwd: "/work", leaf: "b" });
});

it("says that the agent is busy while its transcript keeps growing", () => {
  const file = transcript();
  let last = "a", count = 0;
  reads.done = () => { const next = `n${count++}`; appendFileSync(file, entry(next, last)); last = next; };
  expect(() => inspectLiveSession(file, "agent")).toThrow(expect.objectContaining({ code: "session-busy", message: expect.stringContaining("Let its turn finish") }));
});

it("still refuses a damaged transcript that nobody writes", () => {
  const file = transcript();
  appendFileSync(file, "{");
  expect(() => inspectLiveSession(file, "agent")).toThrow("Invalid session file");
});
