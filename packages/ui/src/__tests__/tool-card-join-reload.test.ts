import { Spacer, type Component } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";

it("uses the latest mouse translation code on a cached container", async () => {
  const clicks: number[] = [];
  const first: Component = { render: () => ["top", "first", "bottom"], invalidate() {} };
  const second: Component = { render: () => ["top", "second", "bottom"], invalidate() {}, handleMouse: event => { clicks.push(event.x); return { handled: true }; } };
  const children: Component[] = [first, new Spacer(1), second];
  const parts = children.map(child => child.render(10));
  const childLines = { width: 10, children, parts, lines: parts.flatMap(part => [...part]) };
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
  // Model an older release with a distinguishable mouse translation.
  const legacy: { layout?: typeof childLines; mouse?: Component["handleMouse"] } = {};
  Object.defineProperty(container, Symbol.for("spider.tool-card-join.mouse"), { value: legacy });
  const nativeMouse = container.handleMouse;
  container.handleMouse = function (event) {
    const translated = legacy.layout;
    if (!translated) return nativeMouse.call(this, event);
    const previous = this.childLines;
    this.childLines = translated;
    try { return nativeMouse.call(this, { ...event, x: event.x + 5 }); }
    finally { this.childLines = previous; }
  };

  const firstVersion = await import("../tool-card-join.js");
  const draw = (join: typeof firstVersion.joinToolCards) => join(container, container.render(), 10,
    child => child === first || child === second, (row, edge) => row === edge);
  draw(firstVersion.joinToolCards);
  let staleCalls = 0;
  legacy.mouse = () => { staleCalls++; return { handled: true }; };
  vi.resetModules();
  const next = await import("../tool-card-join.js");
  draw(next.joinToolCards);
  container.handleMouse({ type: "click", button: "left", x: 0, y: 4, width: 10, height: 6 });
  expect(clicks).toEqual([0]);
  expect(staleCalls).toBe(0);
});
