import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { coverTranscript } from "./cover-transcript.js";

const image = "before\x1b_Gf=100;abc\x1b\\after";
const panel: Component = { render: () => [], invalidate() {} };
function renderer() {
  return {
    terminal: { rows: 20 }, overlayStack: [{ component: panel }],
    isOverlayVisible: () => true,
    compositeOverlays: (lines: string[]) => lines,
  };
}

it("uses the new masking code on a renderer that survives reload", async () => {
  const tui = renderer();
  coverTranscript(tui as unknown as TUI, panel);
  expect(tui.compositeOverlays([image])).toEqual(["beforeafter"]);

  // Model a new bundle changing only the mask implementation while preserving its key.
  const source = readFileSync(new URL("./cover-transcript.ts", import.meta.url), "utf8");
  const changed = source.replace("return masked ?? lines;", "return (masked ?? lines).map(line => line + ' NEW');");
  expect(changed).not.toBe(source);
  const js = ts.transpileModule(changed, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } }).outputText;
  const url = `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
  const next = await import(/* @vite-ignore */ url) as typeof import("./cover-transcript.js");
  next.coverTranscript(tui as unknown as TUI, panel);
  expect(tui.compositeOverlays([image])).toEqual(["beforeafter NEW"]);
});
