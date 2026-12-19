import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionIdOf } from "../session-context.js";
import type { DecisionSession } from "./session.js";

export const LEDGER_REMINDER = "Check the Ledger for outstanding work. Search by topic or read one page of active items.";
const REMINDER_TYPE = "spider.ledger_reminder";

/** Install with the admission-protected Pi API, after the parent session is registered. */
export function installLedgerReminder(
  pi: Pick<ExtensionAPI, "on" | "sendMessage">,
  ports: { active(): DecisionSession | undefined },
): () => void {
  const handled = new Set<string>();
  const hooks = [
    pi.on("session_start", () => { handled.clear(); }),
    pi.on("session_compact", (_event, ctx) => {
      if (process.env.PI_SUBAGENT_CHILD === "1") return;
      const session = ports.active();
      if (!session || session.sessionId !== sessionIdOf(ctx)) return;
      try {
        const projection = ctx.sessionManager.buildSessionProjection();
        // Identical summaries can cause Pi's event to name an older compaction.
        const compacted = projection.entries[0]?.sourceEntry;
        if (compacted?.type !== "compaction" || handled.has(compacted.id)) return;
        // A previous reminder can be in the kept part of the compacted context.
        const alreadyPresent = projection.messages.some(message =>
          message.role === "custom" && message.customType === REMINDER_TYPE && message.content === LEDGER_REMINDER);
        if (!alreadyPresent) {
          pi.sendMessage({ customType: REMINDER_TYPE, content: LEDGER_REMINDER, display: false }, { triggerTurn: false });
        }
        handled.add(compacted.id);
      } catch {
        // If history or admission is unavailable, do not write into an unverified session.
      }
    }),
  ];
  return () => { handled.clear(); for (const unsubscribe of hooks) unsubscribe(); };
}
