import { describe, expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { renderSpiderResult } from "../render-result";
import { accentFixtureTheme } from "./fixtures/accent-theme";

const theme = accentFixtureTheme();
const rows = [
  { kind: "memory", title: "preference", snippet: "Render cache safely. Keep the cache warm for rendering." },
  { kind: "content", title: "Render cache guide", source: "docs/guide.md", snippet: "The render cache stays warm." },
  { kind: "session", title: "Cache investigation", snippet: "Render the results." },
  { kind: "todo", title: "Check the render cache", snippet: "Inspect the cache." },
];
const render = (items: unknown[] = rows, query = "render cache", expanded = false, iconStyle: "nerd" | "text" = "nerd", width = 90) =>
  renderSpiderResult({ details: items }, { expanded }, theme, { args: { action: "search", query }, iconStyle }).render(width);
const plain = (s: string) => stripTerminalSequences(s);
const accent = "\x1b[38;2;130;170;255m";

describe("search result pills", () => {
  it("uses a category pill for memory and neutral kind pills for other results", () => {
    const out = render();
    const memory = out.find(row => plain(row).includes(" preference ")) ?? "";
    const content = out.find(row => plain(row).includes(" content ")) ?? "";
    expect(plain(memory)).toContain(" preference ");
    expect(memory).toContain("\x1b[38;2;199;146;234m");
    expect(memory).toContain("\x1b[48;2;56;45;66m");
    expect(content).toContain("\x1b[38;2;166;166;167m");
    expect(content).toContain("\x1b[48;2;49;49;51m");
    expect(out.map(plain).join("\n")).toContain(" session ");
    expect(out.map(plain).join("\n")).toContain(" todo ");
    expect(out[0]).toContain("\x1b[38;2;155;155;156m");
    expect(content).toContain("\x1b[38;2;155;155;156m");
  });

  it("derives a memory title from its first sentence and keeps the remaining text as a snippet", () => {
    const out = render();
    const header = out.findIndex(row => plain(row).includes(" preference "));
    expect(header).toBeGreaterThanOrEqual(0);
    expect(plain(out[header])).toContain("Render cache safely.");
    expect(plain(out[header])).not.toContain("Memory");
    expect(plain(out[header + 1]).trim()).toBe("Keep the cache warm for rendering.");
    const titleCol = visibleWidth(plain(out[header]).split("Render")[0]);
    expect(visibleWidth(plain(out[header + 1]).split("Keep")[0])).toBe(titleCol);
  });

  it("uses an earlier newline instead of a later sentence end for the memory title", () => {
    const out = render([{ kind: "memory", title: "insight", snippet: "First line\nSecond line ends here. Final part." }]);
    expect(plain(out[1])).toContain("First line");
    expect(plain(out[1])).not.toContain("Second line");
    expect(plain(out[2])).toContain("Second line ends here. Final part.");
  });

  it("highlights whole query words in titles and snippets without regex injection", () => {
    const out = render([{ kind: "content", title: "Render cache and rendering", snippet: "RENDER cached cache render." }], "cache.* (render)");
    const rendered = out.join("\n");
    expect(rendered).toContain(`${accent}\x1b[1mRender\x1b[22m`);
    expect(rendered).toContain(`${accent}\x1b[1mRENDER\x1b[22m`);
    expect(rendered).toContain(`${accent}\x1b[1mcache\x1b[22m`);
    expect(rendered).not.toContain(`${accent}\x1b[1mrendering`);
    expect(rendered).not.toContain(`${accent}\x1b[1mcached`);
  });

  it("matches whole Unicode words case-insensitively", () => {
    const out = render([{ kind: "content", title: "CAFÉ cafeteria", snippet: "café cafeteria" }], "café");
    const text = out.join("\n");
    expect(text).toContain(`${accent}\x1b[1mCAFÉ\x1b[22m`);
    expect(text).toContain(`${accent}\x1b[1mcafé\x1b[22m`);
    expect(text).not.toContain(`${accent}\x1b[1mcafeteria`);
  });

  it("does not highlight a fragment cut from a longer memory word", () => {
    const out = render([{ kind: "memory", title: "preference", snippet: "prefix prerender ends. Rest of the memory." }], "render", true, "nerd", 28);
    expect(out.map(plain).join("\n")).toContain(" preference ");
    expect(out.join("\n")).not.toContain(`${accent}\x1b[1mrender\x1b[22m`);
    expect(out.map(plain).join(" ")).toContain("prerender");
  });

  it("aligns snippets below each title and uses tool output color", () => {
    const out = render([{ kind: "content", title: "Render guide", source: "guide.md", snippet: "Read the cache guide for more details." }]);
    const head = out.findIndex(row => plain(row).includes("Render guide"));
    const titleCol = visibleWidth(plain(out[head]).split("Render")[0]);
    expect(visibleWidth(plain(out[head + 1]).split("Read")[0])).toBe(titleCol);
    expect(out[head + 1]).toContain("\x1b[38;2;166;166;167m");
  });

  it("truncates a collapsed snippet and keeps it all when expanded", () => {
    const snippet = "First render cache segment followed by several additional terms and the final sentinel.";
    const hit = [{ kind: "content", title: "Guide", snippet }];
    const collapsed = render(hit, "render cache", false, "nerd", 36);
    expect(plain(collapsed[1])).toContain(" content ");
    expect(plain(collapsed[2])).toMatch(/…$/u);
    expect(collapsed.map(plain).join(" ")).not.toContain("sentinel");
    const expanded = render(hit, "render cache", true, "nerd", 36);
    expect(expanded.map(plain).join(" ")).toContain("sentinel");
    expect(expanded.every(row => visibleWidth(row) <= 36)).toBe(true);
  });

  it("keeps part of a memory title visible when its source is long", () => {
    const out = render([{ kind: "memory", title: "preference", source: "long-source", snippet: "Render cache clearly. The rest." }], "render", false, "nerd", 30);
    expect(plain(out[1])).toContain(" preference ");
    expect(plain(out[1])).toContain("Render");
    expect(out.every(row => visibleWidth(row) <= 30)).toBe(true);
  });

  it("uses padded text pills and no Powerline glyphs in text style", () => {
    const out = render(rows, "cache", false, "text");
    const text = out.map(plain).join("\n");
    expect(text).toContain(" preference ");
    expect(text).toContain(" content ");
    expect(text).not.toMatch(/[]/);
    expect(out.join("\n")).toContain("\x1b[48;2;");
  });

  it("fits long memory titles while keeping the remaining text in expanded output", () => {
    const sentence = "A long cache description with several words that cannot fit in a narrow title.";
    const out = render([{ kind: "memory", title: "failure", snippet: `${sentence} The following sentence remains.` }], "cache", true, "nerd", 36);
    expect(out.every(row => visibleWidth(row) <= 36)).toBe(true);
    expect(plain(out[1])).toContain("…");
    const words = out.map(plain).join(" ").replace(/…/gu, "").replace(/\s+/gu, " ");
    for (const word of ["several", "words", "cannot", "narrow", "following", "sentence", "remains"]) expect(words).toContain(word);
  });
});
