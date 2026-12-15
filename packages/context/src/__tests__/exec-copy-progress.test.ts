import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteCopyResult, RemoteExecutionPort } from "../../../herdr/src/contracts.js";
import { runExec } from "../actions/exec.js";

function progress(text: string): { transferredBytes: number; totalBytes: number } {
  const match = /^spider-copy-progress:(\d+)\/(\d+)$/.exec(text);
  expect(match, `unexpected progress update: ${text}`).not.toBeNull();
  return { transferredBytes: Number(match![1]), totalBytes: Number(match![2]) };
}

function result(direction: "to" | "from", local: string, remote: string, total: number): RemoteCopyResult {
  return { direction, machine: "copy.example.invalid" as never, source: direction === "to" ? local : remote,
    destination: direction === "to" ? remote : local, bytes: total, mode: 0o644, sha256: "a".repeat(64) };
}

afterEach(() => vi.useRealTimers());

describe("exec copy progress updates", () => {
  it("emits confirmed cumulative bytes with throttled intermediate updates and a final verifying snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const updates: string[] = [];
    const remote: RemoteExecutionPort = {
      execute: vi.fn(),
      copy: async request => {
        request.onProgress?.({ transferredBytes: 0, totalBytes: 1_000 });
        request.onProgress?.({ transferredBytes: 100, totalBytes: 1_000 });
        vi.setSystemTime(10_101);
        request.onProgress?.({ transferredBytes: 200, totalBytes: 1_000 });
        request.onProgress?.({ transferredBytes: 1_000, totalBytes: 1_000 });
        return result("to", request.local, request.remote, 1_000);
      },
    };

    const copyResult = await runExec({
      action: "exec", on: "copy.example.invalid",
      copy: { direction: "to", local: "/source.bin", remote: "/destination.bin" },
    }, { cwd: process.cwd(), remote, owner: {} as never, onPartial: text => updates.push(text) });

    expect(updates.map(progress)).toEqual([
      { transferredBytes: 0, totalBytes: 1_000 },
      { transferredBytes: 200, totalBytes: 1_000 },
      { transferredBytes: 1_000, totalBytes: 1_000 },
    ]);
    expect(copyResult).toMatchObject({ isError: false, details: { bytes: 1_000 }, text: "Copied to /destination.bin" });
  });

  it("does not add a callback when the caller has no Pi update channel", async () => {
    let callbackWasPresent = false;
    const remote: RemoteExecutionPort = {
      execute: vi.fn(),
      copy: async request => {
        callbackWasPresent = request.onProgress !== undefined;
        return result("from", request.local, request.remote, 1);
      },
    };

    const copyResult = await runExec({
      action: "exec", on: "copy.example.invalid",
      copy: { direction: "from", local: "/destination.bin", remote: "/source.bin", onProgress: "not-callable" },
    }, { cwd: process.cwd(), remote, owner: {} as never });

    expect(callbackWasPresent).toBe(false);
    expect(copyResult).toMatchObject({ isError: false, text: "Copied to /destination.bin", details: { bytes: 1 } });
  });

  it("keeps progress local to concurrent copy calls", async () => {
    const left: string[] = [], right: string[] = [];
    const remote: RemoteExecutionPort = {
      execute: vi.fn(),
      copy: async request => {
        const total = request.direction === "to" ? 11 : 23;
        request.onProgress?.({ transferredBytes: 0, totalBytes: total });
        request.onProgress?.({ transferredBytes: total, totalBytes: total });
        return result(request.direction, request.local, request.remote, total);
      },
    };
    const common = { cwd: process.cwd(), remote, owner: {} as never };

    await Promise.all([
      runExec({ on: "copy.example.invalid", copy: { direction: "to", local: "/left", remote: "/left-remote" } },
        { ...common, onPartial: text => left.push(text) }),
      runExec({ on: "copy.example.invalid", copy: { direction: "from", local: "/right", remote: "/right-remote" } },
        { ...common, onPartial: text => right.push(text) }),
    ]);

    expect(left.map(progress)).toEqual([{ transferredBytes: 0, totalBytes: 11 }, { transferredBytes: 11, totalBytes: 11 }]);
    expect(right.map(progress)).toEqual([{ transferredBytes: 0, totalBytes: 23 }, { transferredBytes: 23, totalBytes: 23 }]);
  });
});
