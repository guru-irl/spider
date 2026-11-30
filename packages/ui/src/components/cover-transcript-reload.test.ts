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

it("migrates an older adapter once without applying both masks", () => {
  const tui = renderer();
  const covering = new WeakSet<Component>();
  Object.defineProperty(tui, Symbol.for("spider.cover-transcript-images"), { value: covering });
  tui.compositeOverlays = lines => covering.has(panel) ? lines.map(line => `${line} OLD`) : lines;
  coverTranscript(tui as unknown as TUI, panel);
  const wrapped = tui.compositeOverlays;
  for (let i = 0; i < 20; i++) {
    coverTranscript(tui as unknown as TUI, panel);
    expect(tui.compositeOverlays).toBe(wrapped);
  }
  expect(tui.compositeOverlays([image])).toEqual(["beforeafter"]);
  tui.overlayStack = [];
  expect(tui.compositeOverlays([image])).toEqual([image]);
});

it("keeps the existing cover when another adapter cannot be replaced", () => {
  const tui = renderer();
  const covering = new WeakSet<Component>();
  Object.defineProperty(tui, Symbol.for("spider.cover-transcript-images"), { value: covering });
  Object.defineProperty(tui, "compositeOverlays", { configurable: false, value: (lines: string[]) =>
    covering.has(panel) ? lines.map(line => line.replace(/\x1b_G[^\x1b]*\x1b\\\\/gu, "")) : lines });
  coverTranscript(tui as unknown as TUI, panel);
  expect(tui.compositeOverlays([image])).toEqual(["beforeafter"]);
});
