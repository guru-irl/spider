import type { UsageSinkFactory } from "@spider/models";
import {
  makeLedger, parseLedger,
  type LedgerAccess,
  type LedgerWrites,
  fitReply,
  type ToolReply,
  commitPreparedAdd,
  prepareAdd,
} from "@spider/ledger";
import type { ConfigProject } from "../control";
import { ledgerReviewOptions } from "../ledger-reviewer";

export interface LedgerActionHost {
  /** Select the current store and reader independently of the tool arguments.
   * Omit the synchronous, throwing guard for a read-only grant. */
  authorize(): (Pick<LedgerAccess, "db" | "reader"> & { assertCanWrite?: () => void }) | undefined;
  project?: ConfigProject;
  emptySessionId?: string;
  registry?: unknown;
  usage?: UsageSinkFactory;
}

function reviewPolicy(host: LedgerActionHost): ReturnType<typeof ledgerReviewOptions> {
  try {
    return ledgerReviewOptions(host.project, host.registry, host.usage);
  } catch {
    return { skipReason: "reviewer unavailable" };
  }
}

/** Return directly to Pi: the Ledger reply already budgets text and details together. */
export async function executeLedger(
  host: LedgerActionHost, input: unknown, toolCallId: string, signal?: AbortSignal,
): Promise<ToolReply> {
  try {
    signal?.throwIfAborted();
    const grant = host.authorize();
    if (!grant && host.emptySessionId) {
      const request = parseLedger(input, toolCallId);
      if (request.op === "list" && request.cursor === undefined &&
          (request.sessionId === undefined || request.sessionId === host.emptySessionId)) {
        return { content: [{ type: "text", text: "" }], details: { rows: [] } };
      }
    }
    if (!grant) return fitReply({ error: "Ledger access unavailable." });
    const { db, reader, assertCanWrite } = grant;
    let writes: LedgerWrites | undefined;
    if (reader.kind === "parent" && assertCanWrite) {
      // Transitions and receipt replays run synchronously without preparing an add.
      assertCanWrite();
      const checks = { signal, assertCanWrite };
      writes = {
        ...checks,
        async reviewedAdd(store, owner, command) {
          const prepared = await prepareAdd(store, owner, command, { ...reviewPolicy(host), ...checks });
          return commitPreparedAdd(store, owner, prepared);
        },
      };
    }
    return await makeLedger({ db, reader, writes }).execute(input, toolCallId);
  } catch {
    return fitReply({ error: signal?.aborted ? "Ledger request cancelled." : "Ledger access unavailable." });
  }
}
