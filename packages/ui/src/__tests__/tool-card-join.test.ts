import { expect, it } from "vitest";
import { Spacer, type Component } from "@earendil-works/pi-tui";
import { joinToolCards, paintedChildHeights } from "../tool-card-join.js";

it("joins cards and routes clicks on repeated cached pi 1.6 layouts", () => {
  const clicks: string[] = [];
  const card = (name: string): Component => ({
    render: () => ["top", name, "bottom"],
    invalidate() {},
    handleMouse: event => { clicks.push(`${name}:${event.y}`); return { handled: true }; },
  });
  const first = card("first"), second = card("second");
  const children: Component[] = [first, new Spacer(1), second];
  const parts = children.map(child => child.render(10));
  // Pi 1.6 keeps this childLines object and its line array when the children
  // do not change; its mouse dispatch uses the same children and parts.
  const childLines = { width: 10, children: [...children], parts, lines: parts.flatMap(part => [...part]) };
  Object.freeze(childLines.lines);
  const container = {
    children,
    childLines,
    render: () => childLines.lines,
    invalidate() {},
    handleMouse(event: any) {
      let y = 0;
      for (let i = 0; i < this.childLines.children.length; i++) {
        const child = this.childLines.children[i];
        const height = this.childLines.parts[i].length;
        if (event.y >= y && event.y < y + height) return child.handleMouse?.({ ...event, y: event.y - y, height });
        y += height;
      }
    },
  };
  const draw = () => joinToolCards(container, container.render(), 10,
    child => child === first || child === second, (row, edge) => row === edge);
  expect(paintedChildHeights(container, 10, 7)).toEqual([3, 1, 3]);
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  expect(paintedChildHeights(container, 10, 6)).toEqual([3, 0, 3]);
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  expect(container.handleMouse({ type: "click", button: "left", x: 0, y: 4, width: 10, height: 6 })).toEqual({ handled: true });
  expect(clicks).toEqual(["second:1"]);
  expect(childLines.lines).toEqual(["top", "first", "bottom", "", "top", "second", "bottom"]);
  clicks.length = 0;
  container.render(); // A later render can bypass the card decorator after reload.
  container.handleMouse({ type: "click", button: "left", x: 0, y: 4, width: 10, height: 7 });
  expect(clicks).toEqual(["second:0"]);
});

it("preserves child mouse coordinates when a cached card owns its spacer", () => {
  const clicks: number[] = [];
  const first: Component = { render: () => ["top", "first", "bottom"], invalidate() {} };
  const second: Component & { children: Component[] } = {
    children: [new Spacer(1)], render: () => ["", "top", "second", "bottom"], invalidate() {},
    handleMouse: event => { clicks.push(event.y); return { handled: true }; },
  };
  const children: Component[] = [first, second];
  const parts = children.map(child => child.render(10));
  const childLines = { width: 10, children: [...children], parts, lines: parts.flatMap(part => [...part]) };
  Object.freeze(childLines.lines);
  const container = {
    children, childLines, render: () => childLines.lines, invalidate() {},
    handleMouse(event: any) {
      let y = 0;
      for (let i = 0; i < this.childLines.children.length; i++) {
        const child = this.childLines.children[i], height = this.childLines.parts[i].length;
        if (event.y >= y && event.y < y + height) return child.handleMouse?.({ ...event, y: event.y - y, height });
        y += height;
      }
    },
  };
  const draw = () => joinToolCards(container, container.render(), 10,
    child => child === first || child === second, (row, edge) => row === edge);
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  container.handleMouse({ type: "click", button: "left", x: 0, y: 4, width: 10, height: 6 });
  expect(clicks).toEqual([2]);
  expect(container.childLines).toBe(childLines);
});
