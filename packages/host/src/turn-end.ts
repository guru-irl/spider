import type { ExtensionAPI, ExtensionHandler, TurnEndEvent, TurnEndEventResult } from "@earendil-works/pi-coding-agent";

type Handler = ExtensionHandler<TurnEndEvent, TurnEndEventResult>;

export function shareTurnEnd<T extends ExtensionAPI>(pi: T): T {
  const handlers: { handler: Handler }[] = [];
  let stop: (() => void) | undefined;
  return new Proxy(pi, { get(target, key, receiver) {
    if (key !== "on") return Reflect.get(target, key, receiver);
    return (name: string, handler: Handler) => {
      if (name !== "turn_end") return Reflect.apply(target.on, target, [name, handler]);
      const item = { handler }; handlers.push(item);
      stop ??= target.on("turn_end", async (event, ctx) => {
        let result: TurnEndEventResult | undefined;
        let failure: { error: unknown } | undefined;
        for (const { handler } of [...handlers]) {
          try {
            // Like Pi: each handler sees what earlier ones returned, and later fields win.
            const next = await handler(result ? { ...event, ...result } : event, ctx);
            if (next) result = { ...result, ...next };
          }
          catch (error) { failure ??= { error }; }
        }
        if (failure) {
          if (result === undefined) throw failure.error;
          const error = failure.error, message = `Spider turn_end: ${error instanceof Error ? error.message : String(error)}`;
          try { if (ctx.hasUI) ctx.ui.notify(message, "error"); else process.stderr.write(`${message}\n`); }
          catch { try { process.stderr.write(`${message}\n`); } catch { /* Preserve the boundary result. */ } }
        }
        return result;
      });
      return () => {
        const index = handlers.indexOf(item); if (index >= 0) handlers.splice(index, 1);
        if (!handlers.length) { stop?.(); stop = undefined; }
      };
    };
  } });
}
