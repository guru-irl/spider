import { expect, it, vi } from "vitest";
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
  // A retained adapter stands in for an older bundle with different masking.
  const covering = new WeakSet<Component>([panel]);
  let oldMasks = 0;
  let composites = 0;
  Object.defineProperty(tui, Symbol.for("spider.cover-transcript-images"), { value: covering });
  tui.compositeOverlays = lines => {
    composites++;
    if (!covering.has(panel)) return lines;
    oldMasks++;
    return lines.map(line => `${line} OLD`);
  };
  expect(tui.compositeOverlays([image])).toEqual([`${image} OLD`]);

  coverTranscript(tui as unknown as TUI, panel);
  const slot = covering as WeakSet<Component> & { spiderAdapter?: { run: () => string[] } };
  let staleCalls = 0;
  const stale = () => { staleCalls++; return ["stale"]; };
  if (slot.spiderAdapter) slot.spiderAdapter.run = stale;
  else slot.spiderAdapter = { run: stale };
  vi.resetModules();
  const next = await import("./cover-transcript.js");
  next.coverTranscript(tui as unknown as TUI, panel);
  expect(tui.compositeOverlays([image])).toEqual(["beforeafter"]);
  expect(oldMasks).toBe(1);
  expect(staleCalls).toBe(0);
  expect(composites).toBe(2);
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
    covering.has(panel) ? lines.map(line => line.replace(/\x1b_G[^\x1b]*\x1b\\/gu, "")) : lines });
  coverTranscript(tui as unknown as TUI, panel);
  expect(tui.compositeOverlays([image])).toEqual(["beforeafter"]);
});
