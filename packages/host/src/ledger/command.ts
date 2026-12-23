import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { makeLedgerCommand } from "@spider/ledger";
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
  /** Signal committed data, publication, due-time, selection, permission and shutdown changes. */
  subscribe(refresh: () => false | void, ctx: ExtensionContext, repaint: () => void): () => void;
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
  async function open(ctx: ExtensionContext, initialWork?: string, signal?: AbortSignal): Promise<void> {
    function authorize(): LedgerSelection | undefined {
      try {
        if (ctx.mode !== "tui" || !ctx.hasUI || process.env.PI_SUBAGENT_CHILD === "1") return;
        const sessionId = ctx.sessionManager.getSessionId();
        const grant = options.current(ctx);
        if (!sessionId || !grant || grant.owner.sessionId !== sessionId ||
            grant.reader.kind !== "parent" || !isDeepStrictEqual(grant.reader.owner, grant.owner)) return;
        const { db, owner, reader } = grant;
        const { historyLink } = makeLedgerCommand({ db, reader });
        return {
          db, ownerLabel: "Parent", assertCurrent: grant.assertCanWrite,
          // Read coverage inside the screen's work snapshot.
          get staleReport() { return reportIsStale(db, owner); },
          reader: { kind: "human", readerId: `human:${sessionId}`, project: owner.project, sessionId,
            cursorAuthority: reader.cursorAuthority, indexRevision: reader.indexRevision, incomplete: reader.incomplete },
          historyLink,
        };
      } catch { return; }
    }
    if (!authorize()) return;
    await mountLedgerScreen(ctx.ui, { authorize, subscribe: (refresh, repaint) => options.subscribe(refresh, ctx, repaint),
      iconStyle: options.iconStyle, initialWork, signal });
  }
  const command: LedgerCommand = {
    description: `${icon(options.iconStyle, "spider")} Open the Ledger`,
    handler: (_args, ctx) => open(ctx),
    openWork: open,
  };
  if (process.env.PI_SUBAGENT_CHILD !== "1") pi.registerCommand?.("ledger", command);
  return command;
}
