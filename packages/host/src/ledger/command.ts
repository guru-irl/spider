import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Db } from "@spider/db-core";
import { assertOwner, makeLedgerCommand, type LedgerCommand as LedgerReads } from "@spider/ledger";
import { icon, type IconStyle } from "@spider/ui";
import type { LedgerGrant } from "./authority";
import { reportIsStale } from "./summary";
import { mountLedgerScreen, type LedgerSelection } from "./screen";

export interface LedgerCommand {
  description: string;
  openWork(ctx: ExtensionContext, id: string, signal: AbortSignal): Promise<void>;
  handler(args: string, ctx: ExtensionContext): Promise<void>;
}

export interface LedgerCommandOptions {
  /** One host-lifetime resolver. It must return only the trusted live parent grant. */
  current(ctx: ExtensionContext): LedgerGrant | undefined;
  /** An explicit command may explain a retained activation hold. */
  hold?(ctx: ExtensionContext): string | undefined;
  /** Signal committed data, publication, due-time, selection, permission and shutdown changes. */
  subscribe(refresh: () => void, ctx: ExtensionContext): () => void;
  iconStyle?: IconStyle;
}

/**
 * Register once for the live host and pass the returned object as
 * createHerdrViews({ ledger: command, ... }). The same handler serves both
 * entry points. `current` must derive its grant from the active parent, not
 * arguments; `subscribe` must signal permission loss as well as data changes.
 * It returns an unsubscribe function, which is called when the overlay closes.
 * No store is opened, report requested, or message sent by this adapter.
 */
export function registerLedgerCommand(pi: Pick<ExtensionAPI, "registerCommand">, options: LedgerCommandOptions): LedgerCommand {
  async function open(ctx: ExtensionContext, initialWork?: string, signal?: AbortSignal, explain = false): Promise<void> {
    let bound: { db: Db; scope: string; reads: LedgerReads } | undefined;
    function authorize(): LedgerSelection | undefined {
      try {
        if (ctx.mode !== "tui" || !ctx.hasUI || process.env.PI_SUBAGENT_CHILD === "1") {
          bound = undefined;
          return;
        }
        const sessionId = ctx.sessionManager.getSessionId();
        const grant = options.current(ctx);
        if (!sessionId || !grant || grant.owner.sessionId !== sessionId ||
            grant.reader.kind !== "parent" || !isDeepStrictEqual(grant.reader.owner, grant.owner)) {
          bound = undefined;
          return;
        }
        const { db, owner, reader } = grant;
        const scope = JSON.stringify([owner.project, owner.sessionId, owner.home, reader.indexRevision, !!reader.incomplete]);
        if (!bound || bound.db !== db || bound.scope !== scope) {
          bound = { db, scope, reads: makeLedgerCommand({ db, reader }) };
        } else {
          assertOwner(db, owner);
        }
        return {
          db, ownerLabel: "Parent",
          // Read coverage inside the screen's work snapshot.
          get staleReport() { return reportIsStale(db, owner); },
          reader: { kind: "human", readerId: `human:${sessionId}`, project: owner.project, sessionId,
            indexRevision: reader.indexRevision, incomplete: reader.incomplete },
          historyLink: bound.reads.historyLink,
        };
      } catch {
        bound = undefined;
        return;
      }
    }
    if (!authorize()) {
      if (explain && ctx.mode === "tui" && ctx.hasUI && process.env.PI_SUBAGENT_CHILD !== "1") {
        const reason = options.hold?.(ctx);
        if (reason) ctx.ui.notify(reason, "warning");
      }
      return;
    }
    await mountLedgerScreen(ctx.ui, { authorize, subscribe: refresh => options.subscribe(refresh, ctx),
      iconStyle: options.iconStyle, initialWork, signal });
  }
  const command: LedgerCommand = {
    description: `${icon(options.iconStyle, "spider")} Open the Ledger`,
    handler: (_args, ctx) => open(ctx, undefined, undefined, true),
    openWork: open,
  };
  if (process.env.PI_SUBAGENT_CHILD !== "1") pi.registerCommand?.("ledger", command);
  return command;
}
