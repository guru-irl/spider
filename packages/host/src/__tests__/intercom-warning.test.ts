import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@spider/db-core";
import * as intercom from "@spider/intercom";
import { afterEach, expect, it, vi } from "vitest";
import spiderExtension from "../extension.js";
import { registerWarningFooter, unseenWarnings } from "../warnings/index.js";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events.js";

const notice = "Intercom is disconnected. Spider is reconnecting.";
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

it.each([true, false])("routes the Intercom outage when the footer is visible: %s", async visible => {
  vi.useFakeTimers();
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const id = randomUUID(), notify = vi.fn();
  const f = createHostSessionFixture({ cwd: process.cwd(), sessionId: id, notify });
  const file = join(paths.globalRoot, "logs", "warnings", `${id}.log`);
  const stopFooter = visible ? registerWarningFooter(f.ctx.sessionManager, id, () => true) : () => {};
  const handlers: Array<(event: any, ctx: any) => unknown> = [];
  const shutdown: Array<(event: any, ctx: any) => unknown> = [];
  const register = intercom.registerIntercomOnce;
  vi.spyOn(intercom, "registerIntercomOnce").mockImplementation((pi, ...args) => {
    const observed = new Proxy(pi, { get(target, key, receiver) {
      if (key === "on") return (name: string, handler: (event: any, ctx: any) => unknown) => {
        if (name === "session_start") handlers.push(handler);
        if (name === "session_shutdown") shutdown.push(handler);
        return target.on(name as never, handler as never);
      };
      return Reflect.get(target, key, receiver);
    } });
    return register(observed, ...args);
  });
  try {
    spiderExtension(f.pi as never, { ...hostUnitPorts, intercomBroker: async () => { throw new Error("offline"); } });
    expect(handlers).toHaveLength(1);
    await handlers[0]!({}, f.ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    if (visible) {
      expect(readFileSync(file, "utf8")).toContain(`[intercom] ${notice}`);
      expect(unseenWarnings(id)).toBe(1);
      expect(notify).not.toHaveBeenCalled();
    } else {
      expect(notify).toHaveBeenCalledExactlyOnceWith(notice, "warning");
      expect(unseenWarnings(id)).toBe(0);
      expect(existsSync(file)).toBe(false);
    }
  } finally {
    for (const handler of shutdown) await handler({ reason: "quit" }, f.ctx);
    stopFooter();
  }
});
