import { expect, it } from "vitest";
import { Spacer, type Component } from "@earendil-works/pi-tui";
import { joinToolCards } from "../tool-card-join.js";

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
  const childLines = { width: 10, children, parts, lines: parts.flatMap(part => [...part]) };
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
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  expect(draw()).toEqual(["top", "first", "bottom", "top", "second", "bottom"]);
  expect(container.handleMouse({ type: "click", button: "left", x: 0, y: 3, width: 10, height: 6 })).toEqual({ handled: true });
  expect(clicks).toEqual(["second:0"]);
  expect(childLines.lines).toEqual(["top", "first", "bottom", "", "top", "second", "bottom"]);
});
