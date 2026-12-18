import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import { LedgerInputError, parseLedger, type LedgerRequest } from "./arguments";
import { fitReply, type ToolReply } from "./pages";
import { readPage, type Reader, type ReadRequest } from "./query";
import { replayReviewedAdd } from "./reviewed-add";
import { assertOwner, commitChange } from "./store";
import type { Add, Change, Owner, Receipt } from "./types";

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
}

export interface LedgerActions {
  execute(input: unknown, toolCallId?: string): Promise<ToolReply>;
}

const denied = "Ledger access unavailable.";
const missing = "Ledger item not found in this session. Check the ID.";

function read(db: Db, reader: Reader, request: ReadRequest): ToolReply {
  if (reader.kind !== "parent" && reader.kind !== "human") return fitReply({ error: denied });
  const session = reader.kind === "parent" ? reader.owner.sessionId : reader.sessionId;
  if (request.sessionId !== undefined && request.sessionId !== session) return fitReply({ error: denied });
  if ("since" in request && request.since && request.until && request.since >= request.until) {
    return fitReply({ error: "Use a start time before the end time." });
  }
  const page = readPage(db, reader, request);
  if ("error" in page || page.rows.length || page.incomplete || request.op === "list" || request.op === "search") {
    return fitReply(page);
  }
  if (request.op === "view" || request.op === "field") return fitReply({ error: missing });
  // An empty filtered history or child collection is valid for existing work.
  const work = readPage(db, reader, { op: "view", id: request.id });
  if ("error" in work) return fitReply(work);
  return fitReply(work.rows.length ? page : { error: missing });
}

function transition(db: Db, owner: Owner, command: Exclude<Change, Add>): Receipt {
  if (!/^L[1-9]\d*$/.test(command.id)) return commitChange(db, owner, command);
  return db.transaction(() => {
    assertOwner(db, owner);
    const id = db.prepare("SELECT id FROM ledger_work WHERE project=? AND session_id=? AND display_number=?")
      .pluck().get(owner.project, owner.sessionId, command.id.slice(1));
    if (typeof id !== "string") throw new LedgerInputError(missing);
    return commitChange(db, owner, { ...command, id });
  })();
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
  const row: ToolReply["details"]["rows"][number] = {
    id: result.id, text: `L${result.displayNumber}, revision ${revision}${result.warning ? `. ${warningPreview(result.warning)}` : ""}`,
    info: { revision, ownerRevision, displayNumber: result.displayNumber },
  };
  const reply: ToolReply = { content: [{ type: "text", text: `${row.id}: ${row.text}` }], details: { rows: [row] } };
  if (Buffer.byteLength(JSON.stringify(reply)) > 8192) return fitReply({ error: "Receipt too large. Refresh the Ledger." });
  return reply;
}

function failure(error: unknown): ToolReply {
  if (error instanceof LedgerInputError) return fitReply({ error: error.message });
  // Do not surface database diagnostics or arbitrary reviewer exceptions.
  const message = error instanceof Error ? error.message : "";
  if (/^Work changed\. Refresh at revision \d{1,20}$/.test(message)) return fitReply({ error: message });
  switch (message) {
    case "Work not found": return fitReply({ error: missing });
    case "Cannot verify active Ledger home for this owner": return fitReply({ error: denied });
    case "Operation ID already used for different input":
      return fitReply({ error: "Operation ID already used for different input." });
    case "Resolve every required step before delivery": case "Only ongoing work can be delivered":
    case "Resume work before recording progress": case "Only ongoing work can be blocked":
    case "Only blocked or paused work can resume": case "Only ended work can be reopened":
    case "Already paused": case "No change to record": case "Step already resolved":
    case "Repeated step": case "Unknown step": return fitReply({ error: message });
    default: return fitReply({ error: "Ledger request failed. Check access and refresh before retrying." });
  }
}

async function executeParsed(
  { db, reader, writes }: LedgerAccess, request: LedgerRequest,
): Promise<ToolReply> {
  try {
    switch (request.op) {
      case "list": case "view": case "history": case "steps": case "field": case "evidence":
        return read(db, reader, request);
    }
    if (reader.kind !== "parent") return fitReply({ error: denied });
    const { owner } = reader;
    if (!writes) return fitReply({ error: denied });
    writes.signal?.throwIfAborted();
    const assertCanWrite = writes.assertCanWrite;
    if (!assertCanWrite) return fitReply({ error: denied });
    const grantedOwner = structuredClone(owner);
    assertCanWrite();
    if (!isDeepStrictEqual(grantedOwner, owner) || !isDeepStrictEqual(grantedOwner, reader.owner)) {
      return fitReply({ error: denied });
    }
    if (request.op === "add") {
      const prior = replayReviewedAdd(db, owner, request, assertCanWrite);
      return receipt(prior ?? await writes.reviewedAdd(db, owner, request, writes.signal));
    }
    return receipt(transition(db, owner, request));
  } catch (error) {
    return failure(error);
  }
}

export function makeLedger({ db, reader, writes }: LedgerAccess): LedgerActions {
  return {
    async execute(input, toolCallId) {
      try {
        return executeParsed({ db, reader, writes }, parseLedger(input, toolCallId));
      } catch (error) {
        return failure(error);
      }
    },
  };
}
