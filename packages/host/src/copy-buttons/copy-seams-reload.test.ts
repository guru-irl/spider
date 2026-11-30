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
