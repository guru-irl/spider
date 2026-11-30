import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { installQuietCompactionQueue } from "./status.js";
import type { InputBandHost } from "./index.js";

it("uses the new queue filter when another wrapper survives reload", async () => {
  class Mode extends InteractiveMode {}
  const prototype = Mode.prototype as unknown as {
    showStatus(this: { messages: string[] }, message: string): void;
    queueCompactionMessage: (...args: unknown[]) => void;
  };
  prototype.showStatus = function (message) { this.messages.push(message); };
  const host = { InteractiveMode: Mode } as InputBandHost;
  const first = installQuietCompactionQueue(host);
  const previous = prototype.showStatus;
  prototype.showStatus = function (message) { previous.call(this, message); };
  first(); // The intervening wrapper prevents removal of the old patch.

  // A fresh host bundle supplies the same queue method with a new identity.
  const queue = prototype.queueCompactionMessage;
  prototype.queueCompactionMessage = Function(`return ({${queue.toString()}}).queueCompactionMessage`)();
  expect(prototype.queueCompactionMessage).not.toBe(queue);
  vi.resetModules();
  const next = await import("./status.js");
  const stop = next.installQuietCompactionQueue(host);
  try {
    const mode = Object.assign(Object.create(Mode.prototype), { messages: [] as string[] });
    mode.showStatus("Queued message for after compaction");
    mode.showStatus("Other");
    expect(mode.messages).toEqual(["Other"]);
  } finally { stop(); }
});
