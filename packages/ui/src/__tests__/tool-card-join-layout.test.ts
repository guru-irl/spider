import { expect, it, vi } from "vitest";
import { Spacer, type Component } from "@earendil-works/pi-tui";
import { joinToolCards, paintedChildHeights } from "../tool-card-join.js";

type Entry = { kind: "lines"; lines: readonly string[] } | { kind: "nested"; childLines: { height: number } };

// Model the 1.11 container's line and nested entries and its mouse dispatch.
function fixture() {
  const clicks: string[] = [];
  const first: Component = { render: () => ["top", "first", "bottom"], invalidate() {}, handleMouse: event => { clicks.push(`first:${event.y}`); return { handled: true }; } };
  const second: Component & { children: Component[] } = {
    children: [new Spacer(1)], render: () => ["", "top", "second", "bottom"], invalidate() {},
    handleMouse: event => { clicks.push(`second:${event.y}`); return { handled: true }; },
  };
  const children: Component[] = [first, new Spacer(1), second];
  const parts = children.map(child => child.render(10));
  const entries: Entry[] = [{ kind: "nested", childLines: { height: 3 } }, { kind: "lines", lines: parts[1] }, { kind: "lines", lines: parts[2] }];
  const rows = parts.flatMap(part => [...part]);
  const childLines = { width: 10, children: [...children], entries, height: rows.length, joinLines: () => rows };
  const container = {
    children, childLines, render: () => rows, invalidate() {},
    handleMouse(event: any) {
      let y = 0;
      for (let i = 0; i < this.childLines.children.length; i++) {
        const entry = this.childLines.entries[i];
        const height = entry.kind === "lines" ? entry.lines.length : entry.childLines.height;
        if (event.y >= y && event.y < y + height) return this.childLines.children[i].handleMouse?.({ ...event, y: event.y - y, height });
        y += height;
      }
    },
  };
  const draw = (join = joinToolCards) => join(container, container.render(), 10,
    child => child === first || child === second, (row, edge) => row === edge);
  const click = (y: number) => container.handleMouse({ type: "click", button: "left", x: 0, y, width: 10, height: 6 });
  return { container, childLines, rows, clicks, draw, click };
}

it("joins 1.11 line and nested entries and sends clicks to both cards", () => {
  const { container, childLines, rows, clicks, draw, click } = fixture();
  expect(paintedChildHeights(container, 10, 8)).toEqual([3, 1, 4]);
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  expect(paintedChildHeights(container, 10, 6)).toEqual([3, 0, 3]);
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  click(1); click(4);
  expect(clicks).toEqual(["first:1", "second:2"]);
  expect(container.childLines).toBe(childLines);
  expect(rows).toEqual(["top", "first", "bottom", "", "", "top", "second", "bottom"]);
});

it("does not translate twice when reloaded over an old wrapper on 1.11", async () => {
  const { container, clicks, draw, click } = fixture();
  const legacy: { layout?: typeof container.childLines } = {};
  Object.defineProperty(container, Symbol.for("spider.tool-card-join.mouse"), { value: legacy });
  const nativeMouse = container.handleMouse;
  container.handleMouse = function (event) {
    const translated = legacy.layout;
    if (!translated) return nativeMouse.call(this, event);
    const previous = this.childLines;
    this.childLines = translated;
    try { return nativeMouse.call(this, { ...event, y: event.y + 1 }); }
    finally { this.childLines = previous; }
  };
  draw();
  vi.resetModules();
  const next = await import("../tool-card-join.js");
  draw(next.joinToolCards);
  click(4);
  expect(clicks).toEqual(["second:2"]);
});

it.each([
  { width: 10, children: [] },
  { width: 10, children: [], entries: [{ kind: "future" }], height: 0 },
  { width: 10, children: [], parts: null, lines: [] },
])("leaves rows and mouse layout alone for an unknown child layout %#", layout => {
  const card: Component = { render: () => ["top", "bottom"], invalidate() {} };
  const rows = ["top", "bottom"];
  const container = { children: [card], childLines: layout, render: () => rows, invalidate() {} };
  expect(joinToolCards(container, rows, 10, () => true, (row, edge) => row === edge)).toBe(rows);
  expect(paintedChildHeights(container, 10, rows.length)).toBeUndefined();
  expect(container.childLines).toBe(layout);
});

it.each([{}, [null]])("leaves rows alone for an unknown alternate mouse layout %#", children => {
  const card: Component = { render: () => ["top", "bottom"], invalidate() {} };
  const rows = ["top", "bottom"];
  const container = { children: [card], mouseLayout: { width: 10, children }, render: () => rows, invalidate() {} };
  expect(joinToolCards(container, rows, 10, () => true, (row, edge) => row === edge)).toBe(rows);
  expect(paintedChildHeights(container, 10, rows.length)).toBeUndefined();
});
