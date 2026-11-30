import { readFileSync } from "node:fs";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import ts from "typescript";
import { expect, it } from "vitest";
import { installQuietCompactionQueue } from "./status.js";
import type { InputBandHost } from "./index.js";

it("uses the new queue filter when another wrapper survives reload", async () => {
  class Mode extends InteractiveMode {}
  const prototype = Mode.prototype as unknown as { showStatus(this: { messages: string[] }, message: string): void };
  prototype.showStatus = function (message) { this.messages.push(message); };
  const host = { InteractiveMode: Mode } as InputBandHost;
  const first = installQuietCompactionQueue(host);
  const previous = prototype.showStatus;
  prototype.showStatus = function (message) { previous.call(this, message); };
  first(); // The intervening wrapper prevents removal of the old patch.

  const source = readFileSync(new URL("./status.ts", import.meta.url), "utf8");
  expect(source).toContain("message === QUEUED_STATUS");
  const changed = source.replace("message === QUEUED_STATUS", '(message === QUEUED_STATUS || message === "New suppressed")');
  const js = ts.transpileModule(changed, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } }).outputText
    .replace(/^import .*;\s*$/gmu, "");
  const url = `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
  const next = await import(/* @vite-ignore */ url) as typeof import("./status.js");
  const stop = next.installQuietCompactionQueue(host);
  try {
    const mode = Object.assign(Object.create(Mode.prototype), { messages: [] as string[] });
    mode.showStatus("New suppressed");
    mode.showStatus("Other");
    expect(mode.messages).toEqual(["Other"]);
  } finally { stop(); }
});
