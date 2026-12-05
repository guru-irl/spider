import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { sessionHistory } from "./session-history.js";
import { billedAssistant, billingTime, windowedHistory } from "./__tests__/fixtures/windowed-session.js";

const readId = (rows: Iterable<{ id: string }>) => Array.from(rows, row => row.id);
const customRow = (id: string, parentId: string, customType: string): SessionEntry =>
  ({ type: "custom", id, parentId, customType, timestamp: billingTime });

describe("session history adapter", () => {
  it("distinguishes stock from an incomplete history API without reading either", () => {
    const getEntries = vi.fn(() => []);
    const getEntryCount = vi.fn(() => 0); // Also present at runtime on stock Pi.
    const stock = { getEntries, getEntryCount };
    const partial = { ...stock, iterateHistory: vi.fn(() => []) };
    expect(sessionHistory(stock)).toEqual({ kind: "stock" });
    expect(sessionHistory(partial)).toEqual({ kind: "unknown" });
    expect(sessionHistory({ ...partial, iterateHistory: undefined })).toEqual({ kind: "unknown" });
    expect(getEntries).not.toHaveBeenCalled();
    expect(getEntryCount).not.toHaveBeenCalled();
    expect(partial.iterateHistory).not.toHaveBeenCalled();
  });

  it("keeps a captured leaf, physical order, and selector semantics separate", () => {
    const rows = [billedAssistant("root", null, 10), customRow("old", "root", "notice"),
      customRow("sibling", "root", "notice"), customRow("other-type", "sibling", "different")];
    const history = sessionHistory(windowedHistory(() => rows, () => "old"));
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    const select = [{ type: "custom", customType: "notice" }] as const;
    expect(history.entries({ select }, readId)).toEqual({ kind: "known", value: ["old", "sibling"] });
    expect(history.entries({ select, on: { leafId: "old" } }, readId)).toEqual({ kind: "known", value: ["old"] });
    expect(history.metadata({ select, fromOrdinal: 2 }, readId)).toEqual({ kind: "known", value: ["sibling"] });
    expect(history.metadata({ on: { leafId: null } }, readId)).toEqual({ kind: "known", value: [] });
    expect(history.position()).toEqual({ kind: "known", value: { nextOrdinal: 4, lastEntryId: "other-type" } });
    expect(history.ordinal("old")).toEqual({ kind: "known", value: 1 });
    expect(history.ordinal("missing")).toEqual({ kind: "known", value: undefined });
  });

  it("reports unknown after a cold iterator fails mid-scan rather than returning partial evidence", () => {
    const row = customRow("old", "root", "notice");
    const manager = windowedHistory(() => [row], () => row.id);
    const getEntries = vi.fn(() => []);
    const history = sessionHistory({ ...manager, getEntries, iterateHistory: () => ({
      *[Symbol.iterator]() {
        yield { ...row };
        throw Error("cold body unreadable");
      },
    }) });
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    expect(history.entries({ select: [{ type: "custom", customType: "notice" }] }, readId)).toEqual({ kind: "unknown" });
    expect(getEntries).not.toHaveBeenCalled();
  });

  it("does not publish counts when opening a narrow query fails", () => {
    const manager = windowedHistory(() => [], () => null);
    const history = sessionHistory({ ...manager, iterateHistoryMetadata() { throw Error("stale history snapshot"); } });
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    expect(history.metadata({}, readId)).toEqual({ kind: "unknown" });
  });
});
