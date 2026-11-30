import { readFileSync } from "node:fs";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import ts from "typescript";
import { expect, it } from "vitest";

type Operations = {
  patchFollowingSpace(component: Component, suppress: (width: number, rows?: readonly string[]) => boolean): void;
  firstRow(component: Component, width: number, pending: Set<unknown>): string | undefined;
};
const key = Symbol.for("spider.test.copy-seams-dependencies");
const global = globalThis as Record<symbol, unknown>;
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
async function load(text: string): Promise<Operations> {
  const js = ts.transpileModule(`${text}\nexport { patchFollowingSpace, firstRow };`, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
  }).outputText.replace(/^import .*;\s*$/gmu, "");
  const url = `data:text/javascript;base64,${Buffer.from(`const { stripTerminalSequences } = globalThis[Symbol.for("spider.test.copy-seams-dependencies")];\n${js}`).toString("base64")}`;
  return import(/* @vite-ignore */ url) as Promise<Operations>;
}

it("uses new spacing behavior on an already patched component", async () => {
  global[key] = { stripTerminalSequences };
  try {
    const first = await load(source);
    const component: Component = { render: () => ["", "body"], invalidate() {} };
    first.patchFollowingSpace(component, () => true);
    expect(component.render(20)).toEqual(["body"]);
    const marker = "patch.skipped ? lines.slice(1) : lines";
    expect(source).toContain(marker);
    const next = await load(source.replace(marker, 'patch.skipped ? lines.slice(1).map(line => line + " NEW") : lines'));
    next.patchFollowingSpace(component, () => true);
    expect(component.render(20)).toEqual(["body NEW"]);
  } finally { delete global[key]; }
});

it("uses new prefetch behavior on an already patched component", async () => {
  global[key] = { stripTerminalSequences };
  try {
    const first = await load(source);
    const component: Component = { render: () => ["body"], invalidate() {} };
    expect(first.firstRow(component, 20, new Set())).toBe("body");
    expect(component.render(20)).toEqual(["body"]);
    const marker = "if (cached?.width === nextWidth) return cached.lines;";
    expect(source).toContain(marker);
    const next = await load(source.replace(marker, 'if (cached?.width === nextWidth) return cached.lines.map(line => line + " NEW");'));
    expect(next.firstRow(component, 20, new Set())).toBe("body");
    expect(component.render(20)).toEqual(["body NEW"]);
  } finally { delete global[key]; }
});

it("migrates older prefetch without dropping a later wrapper or re-rendering", async () => {
  global[key] = { stripTerminalSequences };
  try {
    const next = await load(source);
    let renders = 0, outerCalls = 0;
    const component: Component = { render: () => { renders++; return ["body"]; }, invalidate() {} };
    const legacy = { render: component.render, pending: undefined as { width: number; lines: string[] } | undefined };
    (component as unknown as Record<symbol, unknown>)[Symbol.for("spider.copy-buttons.prefetch")] = legacy;
    component.render = function (width) {
      const cached = legacy.pending;
      legacy.pending = undefined;
      return cached?.width === width ? cached.lines : legacy.render.call(this, width);
    };
    const previous = component.render;
    component.render = function (width) { outerCalls++; return previous.call(this, width).map(line => line + " EXT"); };
    expect(next.firstRow(component, 20, new Set())).toBe("body");
    expect(component.render(20)).toEqual(["body EXT"]);
    expect(renders).toBe(1);
    expect(outerCalls).toBe(1);
  } finally { delete global[key]; }
});

it("migrates older spacing without translating mouse coordinates twice", async () => {
  global[key] = { stripTerminalSequences };
  try {
    const next = await load(source);
    const received: number[] = [];
    const component: Component = { render: () => ["", "body"], invalidate() {}, handleMouse: event => { received.push(event.y); return undefined; } };
    const legacy = { suppress: () => true, skipped: false };
    (component as unknown as Record<symbol, unknown>)[Symbol.for("spider.copy-buttons.spacing")] = legacy;
    const render = component.render, mouse = component.handleMouse!;
    component.render = function (width) {
      const lines = render.call(this, width);
      legacy.skipped = legacy.suppress() && lines.length > 0 && stripTerminalSequences(lines[0]).trim() === "";
      return legacy.skipped ? lines.slice(1) : lines;
    };
    component.handleMouse = function (event) { return mouse.call(this, legacy.skipped ? { ...event, y: event.y + 1, height: event.height + 1 } : event); };
    next.patchFollowingSpace(component, () => true);
    expect(component.render(20)).toEqual(["body"]);
    expect(component.handleMouse!({ type: "click", button: "left", x: 0, y: 0, screenX: 0, screenY: 0, width: 20, height: 1, shift: false, alt: false, ctrl: false })).toBeUndefined();
    expect(received).toEqual([1]);
  } finally { delete global[key]; }
});
