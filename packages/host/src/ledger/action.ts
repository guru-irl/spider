import type { UsageSinkFactory } from "@spider/models";
import {
  makeLedger, parseLedger, isRetryableLedgerError,
  type LedgerAccess,
  type LedgerWrites,
  emptyLedgerReply, fitReply,
  type ToolReply,
  commitPreparedAdd,
  prepareAdd,
} from "@spider/ledger";
import type { ConfigProject } from "../control";
import { ledgerReviewOptions } from "../ledger-reviewer";
import { isLedgerAuthorityError, logLedgerError } from "./error-log";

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
  } catch (error) {
    logLedgerError("ledger", error);
    return { skipReason: "reviewer setup failed" };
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
        return emptyLedgerReply();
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
    const reply = await makeLedger({ db, reader, writes, onError: error => logLedgerError("ledger", error) }).execute(input, toolCallId);
    if (reader.kind === "parent") assertCanWrite?.();
    return reply;
  } catch (error) {
    if (signal?.aborted) return fitReply({ error: "Ledger request cancelled." });
    if (isRetryableLedgerError(error)) return fitReply({ error: "Ledger busy or changed. Refresh and retry." });
    if (isLedgerAuthorityError(error)) {
      return fitReply({ error: "Ledger access unavailable." });
    }
    return fitReply({ error: `Ledger server error. ${logLedgerError("ledger", error)}` });
  }
}
