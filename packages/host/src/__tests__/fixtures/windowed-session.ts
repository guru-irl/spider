import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { SessionHistoryMetadata, SessionHistoryQuery, SessionUsageFact } from "../../session-history.js";

type Usage = Extract<SessionEntry, { type: "usage" }>["usage"];
type AssistantEntry = SessionMessageEntry & { message: Extract<SessionMessageEntry["message"], { role: "assistant" }> };

export const billingTime = "2026-10-04T12:00:00.000Z";

export function billedTokens(input: number, output = 0): Usage {
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
    cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } };
}

export function billedAssistant(id: string, parentId: string | null, input: number, model = "gpt-6.1-sol", responseModel?: string): AssistantEntry {
  return { id, parentId, type: "message", timestamp: billingTime, message: { role: "assistant", content: [],
    api: "openai-responses", provider: "github-copilot", model, responseModel, timestamp: Date.parse(billingTime),
    stopReason: "stop", usage: billedTokens(input) } };
}

function copyUsage(raw: Usage): SessionUsageFact["usage"] {
  const { input, output, cacheRead, cacheWrite, totalTokens, reasoning, cacheWrite1h } = raw;
  const cost = (raw as Omit<Usage, "cost"> & { cost?: Partial<Usage["cost"]> }).cost;
  return Object.freeze({ input, output, cacheRead, cacheWrite, totalTokens,
    ...(reasoning === undefined ? {} : { reasoning }), ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    cost: Object.freeze({ input: cost?.input ?? 0, output: cost?.output ?? 0, cacheRead: cost?.cacheRead ?? 0,
      cacheWrite: cost?.cacheWrite ?? 0, total: cost?.total ?? 0,
      ...(cost?.totalFromProvider === undefined ? {} : { totalFromProvider: cost.totalFromProvider }) }),
  });
}

function usageFact(row: SessionEntry, ordinal: number): SessionUsageFact | undefined {
  const base = { ordinal, entryId: row.id, timestamp: row.timestamp };
  if (row.type === "message") {
    const message = row.message;
    if (message.role === "assistant" && message.usage) return Object.freeze({ ...base, source: "assistant",
      provider: message.provider, model: message.model, ...(message.responseModel === undefined ? {} : { responseModel: message.responseModel }),
      messageTimestamp: message.timestamp, usage: copyUsage(message.usage) });
    if (message.role === "toolResult" && message.usage) return Object.freeze({ ...base, source: "toolResult", usage: copyUsage(message.usage) });
  } else if (row.type === "usage" && row.usage) {
    return Object.freeze({ ...base, source: "usage", provider: row.provider, model: row.model, kind: row.kind, usage: copyUsage(row.usage) });
  } else if ((row.type === "compaction" || row.type === "branch_summary") && row.usage) {
    return Object.freeze({ ...base, source: row.type, usage: copyUsage(row.usage) });
  }
  return undefined;
}

interface WindowedFixture {
  getLeafId(): string | null;
  getEntry(id: string): SessionEntry | undefined;
  getEntryCount(): number;
  getEntryOrdinal(id: string): number | undefined;
  getEntryIdAt(ordinal: number): string | undefined;
  getContextBranch(): never;
  getBranchSelections(): never;
  getSessionAccounting(): never;
  getUsageRecords(fromOrdinal?: number): Iterable<SessionUsageFact>;
  iterateHistory(query?: SessionHistoryQuery): Iterable<SessionEntry>;
  iterateHistoryMetadata(query?: SessionHistoryQuery): Iterable<SessionHistoryMetadata>;
}

interface HistoryFixtureReads {
  /** Pi checks the snapshot even when the selection is empty. */
  assertSnapshot?(): void;
  /** Opt in to counting or failing selected body reads, not metadata reads. */
  readBody?(row: SessionEntry): void;
}

/** A tiny in-memory model of Pi's narrow reads. Query creation captures the scope and end. */
export function windowedHistory(readRows: () => readonly SessionEntry[], getLeafId: () => string | null, reads: HistoryFixtureReads = {}): WindowedFixture {
  function select(query: SessionHistoryQuery = {}) {
    const { on, fromOrdinal = 0, select } = query;
    if (!Number.isSafeInteger(fromOrdinal) || fromOrdinal < 0) throw Error("Invalid history fromOrdinal");
    const entryTypes = new Set(["message", "thinking_level_change", "model_change", "usage", "compaction", "branch_summary",
      "custom", "custom_message", "context_edit", "label", "session_info"]);
    for (const { type, role, customType } of select ?? []) {
      if (!entryTypes.has(type) || (role !== undefined && type !== "message") ||
          (customType !== undefined && type !== "custom" && type !== "custom_message")) throw Error(`Invalid history selector for ${type}`);
    }
    const physical = readRows().map((row, ordinal) => {
      const { id, type, parentId, timestamp } = row;
      const metadata: SessionHistoryMetadata = { ordinal, id, type, parentId, timestamp };
      if (row.type === "message" && row.message?.role !== undefined) metadata.role = row.message.role;
      if (row.type === "custom" || row.type === "custom_message") metadata.customType = row.customType;
      return { row, metadata };
    });
    const path = (leafId: string | null) => {
      const byId = new Map(physical.map(pair => [pair.row.id, pair]));
      const pairs: typeof physical = [];
      for (let pair = leafId === null ? undefined : byId.get(leafId); pair;
        pair = pair.row.parentId === null ? undefined : byId.get(pair.row.parentId)) pairs.push(pair);
      return pairs.reverse();
    };
    return (on ? path(on.leafId) : physical).filter(({ metadata }) => metadata.ordinal >= fromOrdinal
      && (!select || select.some(selector => selector.type === metadata.type
        && (selector.role === undefined || selector.role === metadata.role)
        && (selector.customType === undefined || selector.customType === metadata.customType))));
  }

  return {
    getLeafId,
    getEntry(id: string) {
      const row = readRows().find(entry => entry.id === id);
      if (!row) return undefined;
      reads.assertSnapshot?.();
      reads.readBody?.(row);
      reads.assertSnapshot?.();
      return structuredClone(row);
    },
    getEntryCount: () => readRows().length,
    getEntryOrdinal: (id: string) => {
      const ordinal = readRows().findIndex(row => row.id === id);
      return ordinal < 0 ? undefined : ordinal;
    },
    getEntryIdAt: (ordinal: number) => readRows()[ordinal]?.id,
    // The accounting cases do not call these methods. Keep the capability set
    // intact, and fail the test rather than return an invented answer if used.
    getContextBranch: () => { throw Error("Fixture does not implement context projection"); },
    getBranchSelections: () => { throw Error("Fixture does not implement branch selections"); },
    getSessionAccounting: () => { throw Error("Fixture does not implement Pi aggregate accounting"); },
    getUsageRecords(fromOrdinal = 0): Iterable<SessionUsageFact> {
      if (!Number.isSafeInteger(fromOrdinal) || fromOrdinal < 0) throw Error("Invalid usage fromOrdinal");
      return readRows().slice(fromOrdinal).flatMap((row, i) => usageFact(row, fromOrdinal + i) ?? []);
    },
    iterateHistory(query?: SessionHistoryQuery): Iterable<SessionEntry> {
      const pairs = select(query);
      return { *[Symbol.iterator]() {
        reads.assertSnapshot?.();
        for (const { row } of pairs) {
          reads.readBody?.(row);
          yield structuredClone(row);
        }
        reads.assertSnapshot?.();
      } };
    },
    iterateHistoryMetadata(query?: SessionHistoryQuery): Iterable<SessionHistoryMetadata> {
      const pairs = select(query);
      return { *[Symbol.iterator]() {
        reads.assertSnapshot?.();
        for (const { metadata } of pairs) yield { ...metadata };
        reads.assertSnapshot?.();
      } };
    },
  };
}
