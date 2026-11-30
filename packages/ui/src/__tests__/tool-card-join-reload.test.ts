import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Spacer, type Component } from "@earendil-works/pi-tui";
import ts from "typescript";
import { expect, it } from "vitest";
import { joinToolCards } from "../tool-card-join.js";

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
  const draw = (join: typeof joinToolCards) => join(container, container.render(), 10,
    child => child === first || child === second, (row, edge) => row === edge);
  const click = () => container.handleMouse({ type: "click", button: "left", x: 0, y: 4, width: 10, height: 6 });
  draw(joinToolCards);
  click();
  expect(clicks).toEqual([0]);

  const source = readFileSync(new URL("../tool-card-join.ts", import.meta.url), "utf8");
  const changed = source.replace("const previous = cached.childLines;", "event = { ...event, x: event.x + 5 }; const previous = cached.childLines;")
    .replace('"@earendil-works/pi-tui"', JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("@earendil-works/pi-tui")).href));
  expect(source).toContain("const previous = cached.childLines;");
  const js = ts.transpileModule(changed, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } }).outputText;
  const url = `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
  const next = await import(/* @vite-ignore */ url) as typeof import("../tool-card-join.js");
  draw(next.joinToolCards);
  click();
  expect(clicks).toEqual([0, 5]);
});
