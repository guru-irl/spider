import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import { LedgerInputError, parseLedger, type LedgerRequest } from "./arguments";
import { fitReply, type ToolReply } from "./pages";
import { readPage, type Reader, type ReadRequest } from "./query";
import { replayReviewedAdd } from "./reviewed-add";
import { isRetryableLedgerError } from "./retry";
import { commitChange, receiptCard, resolveWorkId } from "./store";
import type { Add, Owner, Receipt } from "./types";

export interface LedgerWrites {
  reviewedAdd(db: Db, owner: Owner, input: Add, signal?: AbortSignal): Promise<Receipt>;
  /** Writes, including replays, require a current assertCanWrite guard. */
  assertCanWrite(): void;
  signal?: AbortSignal;
}

/** Issue for one selected host scope, never from a tool filter. */
export interface LedgerAccess {
  db: Db;
  reader: Reader;
  writes?: LedgerWrites;
  onError?: (error: unknown) => string | void;
}

export interface LedgerActions {
  execute(input: unknown, toolCallId?: string): Promise<ToolReply>;
}

const denied = "Ledger access unavailable.";
const missing = "Ledger item not found in this session. Use its L<number> or full work ID, including any work: prefix.";

function read(db: Db, reader: Reader, request: ReadRequest, onError?: (error: unknown) => void): ToolReply {
  if (reader.kind !== "parent" && reader.kind !== "human") return fitReply({ error: denied });
  const session = reader.kind === "parent" ? reader.owner.sessionId : reader.sessionId;
  if (request.sessionId !== undefined && request.sessionId !== session) return fitReply({ error: denied });
  if ("since" in request && request.since && request.until && request.since >= request.until) {
    return fitReply({ error: `Ledger ${request.op} needs since before until.` });
  }
  const page = readPage(db, reader, request, onError);
  if ("error" in page || page.rows.length || page.incomplete || request.op === "list" || request.op === "search") {
    return fitReply(page);
  }
  if (request.op === "view" || request.op === "field") return fitReply({ error: missing });
  // An empty filtered history or child collection is valid for existing work.
  const work = readPage(db, reader, { op: "view", id: request.id }, onError);
  if ("error" in work) return fitReply(work);
  return fitReply(work.rows.length ? page : { error: missing });
}

// Warnings may contain long text. Keep the reference and revision intact.
function warningPreview(warning: string): string {
  let result = "";
  for (const scalar of warning) {
    if (result.length >= 256) return `${result}…`;
    result += scalar;
  }
  return result;
}

function receipt(result: Receipt): ToolReply {
  const { revision, ownerRevision } = result;
  const info: Record<string, string | number | boolean | null> = { revision, ownerRevision, displayNumber: result.displayNumber };
  for (const [key, value] of Object.entries(receiptCard(result) ?? {})) {
    if (typeof value === "string" || typeof value === "number") info[key] = value;
  }
  const row: ToolReply["details"]["rows"][number] = {
    id: result.id, text: `L${result.displayNumber}, revision ${revision}${result.warning ? `. ${warningPreview(result.warning)}` : ""}`, info,
  };
  const reply: ToolReply = { content: [{ type: "text", text: `${row.id}: ${row.text}` }], details: { rows: [row] } };
  const shortened = new Set<string>();
  while (Buffer.byteLength(JSON.stringify(reply)) > 8192) {
    const largest = Object.entries(info).filter(([key, value]) => key !== "state" && key !== "preview" && typeof value === "string" && value.length > 1)
      .sort((a, b) => String(b[1]).length - String(a[1]).length)[0];
    if (!largest) return fitReply({ error: "Receipt too large. Refresh the Ledger." });
    const scalars = Array.from(largest[1] as string);
    info[largest[0]] = `${scalars.slice(0, Math.floor(scalars.length / 2)).join("")}…`;
    shortened.add(largest[0]);
    info.preview = [...shortened].join(", ");
  }
  return reply;
}

function failure(error: unknown, onError?: (error: unknown) => string | void): ToolReply {
  if (error instanceof LedgerInputError) return fitReply({ error: error.message });
  if (isRetryableLedgerError(error)) return fitReply({ error: "Ledger busy or changed. Refresh and retry." });
  const log = () => { try { return onError?.(error); } catch { /* Diagnostics cannot change the reply. */ } };
  // Do not surface database diagnostics or arbitrary reviewer exceptions.
  const message = error instanceof Error ? error.message : "";
  if (/^Work changed\. Refresh at revision \d{1,20}$/.test(message)) return fitReply({ error: message });
  switch (message) {
    case "Work not found": return fitReply({ error: missing });
    case "Ledger owner unavailable.": case "Ledger authority changed.":
      log(); return fitReply({ error: denied });
    case "Operation ID already used for different input":
      return fitReply({ error: "Operation ID already used for different input." });
    case "Only ongoing work can be delivered":
      return fitReply({ error: "Only ongoing work can be delivered. For Next work, record a checkpoint; for blocked or paused work, resume with reason and next. Then deliver at the new revision with outcome and verification." });
    case "Only blocked or paused work can resume":
      return fitReply({ error: "Only blocked or paused work can resume. For Next work, record a checkpoint instead." });
    case "Resolve every required step before delivery":
    case "Resume work before recording progress": case "Only ongoing work can be blocked":
    case "Only ended work can be reopened":
    case "Already paused": case "No change to record": case "Step already resolved":
    case "Repeated step": case "Unknown step": return fitReply({ error: message });
    default: return fitReply({ error: `Ledger server error. ${log() || "Host diagnostic log unavailable."}` });
  }
}

async function executeParsed(
  { db, reader, writes, onError }: LedgerAccess, request: LedgerRequest,
): Promise<ToolReply> {
  try {
    switch (request.op) {
      case "list": case "view": case "history": case "steps": case "field": case "evidence":
        return read(db, reader, request, onError);
    }
    if (reader.kind !== "parent") return fitReply({ error: denied });
    const { owner } = reader;
    if (!writes) return fitReply({ error: denied });
    writes.signal?.throwIfAborted();
    const assertCanWrite = writes.assertCanWrite;
    if (!assertCanWrite) return fitReply({ error: denied });
    const grantedOwner = structuredClone(owner);
    const recheck = () => {
      assertCanWrite();
      return isDeepStrictEqual(grantedOwner, owner) && isDeepStrictEqual(grantedOwner, reader.owner);
    };
    if (request.op === "add") {
      if (!recheck()) return fitReply({ error: denied });
      const prior = replayReviewedAdd(db, owner, request, assertCanWrite);
      return receipt(prior ?? await writes.reviewedAdd(db, owner, request, writes.signal));
    }
    // Reserve the writer before checking the grant or resolving a display
    // number. A deferred WAL snapshot can go stale before the first write.
    const result = db.transaction(() => {
      if (!recheck()) return;
      return commitChange(db, owner, { ...request, id: resolveWorkId(db, owner, request.id) });
    }, "immediate")();
    return result ? receipt(result) : fitReply({ error: denied });
  } catch (error) {
    if (writes?.signal?.aborted) return fitReply({ error: "Ledger request cancelled." });
    return failure(error, onError);
  }
}

export function makeLedger({ db, reader, writes, onError }: LedgerAccess): LedgerActions {
  return {
    async execute(input, toolCallId) {
      try {
        return executeParsed({ db, reader, writes, onError }, parseLedger(input, toolCallId));
      } catch (error) {
        return failure(error, onError);
      }
    },
  };
}
