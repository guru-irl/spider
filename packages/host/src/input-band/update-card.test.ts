import * as pi from "@earendil-works/pi-coding-agent";
import * as pt from "@earendil-works/pi-tui";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme.js";
import { registerInputBand, type InputBandHost } from "./index.js";

const theme = accentFixtureTheme();
const url = "https://pi.dev/changelog";
const release = { version: "1.7.0" };
const plain = (rows: readonly string[]) => rows.map(row => pt.stripTerminalSequences(row).trimEnd());
type Release = { version: string; note?: string };
type Notice = (release: Release) => void;

type Pi = typeof pi;
type PiTui = typeof pt;
async function bundled(): Promise<{ pi: Pi; pt: PiTui }> {
  const chunks = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks");
  const name = readdirSync(chunks).find(file => /^virtual-modules-.*\.js$/.test(file))!;
  const { VIRTUAL_MODULES: modules } = await import(/* @vite-ignore */ pathToFileURL(resolve(chunks, name)).href);
  return { pi: modules["@earendil-works/pi-coding-agent"], pt: modules["@earendil-works/pi-tui"] };
}

// Both 1.5.2 and 1.6.0 have the same method source in each distribution.
// Use the original function on a small in-process shell, without starting pi.
function fixture(agent: Pi, tui: PiTui, method?: Notice) {
  agent.initTheme("dark", false);
  const original = method ?? Reflect.get(agent.InteractiveMode.prototype, "showNewVersionNotification") as Notice;
  class Mode {
    chatContainer = new tui.Container();
    ui = { requestRender: vi.fn() };
    createChangelogMarkdown(note: string, x: number, y: number, style: { color: (s: string) => string }) {
      return new tui.Markdown(note, x, y, agent.getMarkdownTheme(), style);
    }
    declare showNewVersionNotification: Notice;
  }
  Object.defineProperty(Mode.prototype, "showNewVersionNotification", { value: original, writable: true, configurable: true });
  function activate(style: "nerd" | "text" = "nerd") {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => void>();
    const ctx = { cwd: "/project", mode: "tui", hasUI: true, ui: { theme } };
    registerInputBand({ on: (name: string, handler: never) => handlers.set(name, handler) } as never,
      { ...agent, ...tui, InteractiveMode: Mode as unknown as InputBandHost["InteractiveMode"] }, () => ({ "ui.icons": style }));
    handlers.get("session_start")?.({ reason: "startup" }, ctx);
    stop = () => handlers.get("session_shutdown")?.({ reason: "reload" }, ctx);
  }
  const mode = new Mode();
  const show = (input: Release = release) => { mode.chatContainer.clear(); mode.showNewVersionNotification(input); };
  const render = (width = 80) => mode.chatContainer.render(width);
  return { original, activate, mode, show, render };
}

let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; pt.resetCapabilitiesCache(); });

it.each(["unbundled", "bundled"])("replaces the known %s pi box and restores it on shutdown", async build => {
  const modules = build === "bundled" ? await bundled() : { pi, pt };
  const { original, activate, mode, show, render } = fixture(modules.pi, modules.pt);
  show();
  const stock = render();
  expect(plain(stock).join("\n")).toContain("Update Available");

  activate();
  expect(mode.showNewVersionNotification).not.toBe(original);
  show();
  const rows = render();
  expect(plain(rows)[0]).toBe("");
  expect(plain(rows)).toContain("▐ \uF0AA   update  · pi 1.7.0");
  expect(plain(rows)).toContain("▐     Run pi update");
  expect(rows.join("\n")).toContain(theme.fg("warning", "▐"));
  expect(rows.join("\n")).toContain("\x1b[48;2;255;203;107m");
  expect(rows.join("\n")).toContain(theme.fg("accent", "pi update"));
  expect(plain(rows).join("\n")).not.toMatch(/─|Update Available|more in the changelog/);
  expect(mode.ui.requestRender).toHaveBeenCalledTimes(2);

  stop?.();
  expect(mode.showNewVersionNotification).toBe(original);
  expect(render()).toEqual(stock);
  show();
  expect(render()).toEqual(stock);
});

it("does not replace a changed method, even if it renders the same pi box", () => {
  const stock = Reflect.get(pi.InteractiveMode.prototype, "showNewVersionNotification") as Notice;
  const changed: Notice = function showNewVersionNotification(this: unknown, release) { stock.call(this, release); };
  const { activate, mode, show, render } = fixture(pi, pt, changed);
  show();
  const before = render();
  activate();
  expect(mode.showNewVersionNotification).toBe(changed);
  show();
  expect(render()).toEqual(before);
});

it.each([40, 80])("wraps the note to four rows at %i columns without wrapping the title", width => {
  const { activate, show, render } = fixture(pi, pt);
  activate("text");
  const sentence = "The release note continues with more terminal changes and another word. ";
  show({ version: "1.7.0-" + "界".repeat(60), note: sentence.repeat(12) + "Never visible." });
  const rows = render(width);
  const text = plain(rows);
  expect(rows.every(row => pt.visibleWidth(row) <= width)).toBe(true);
  expect(text.filter(row => row.includes("update  · pi"))).toHaveLength(1);
  expect(text.find(row => row.includes("update  · pi"))).toMatch(/^▐ ↑ {3}update {2}· pi 1\.7\.0-界+…$/u);
  const note = text.findIndex(row => row.includes("The release note"));
  const more = text.findIndex(row => row.includes("… more in the changelog"));
  expect(note).toBeGreaterThan(0);
  expect(more - note).toBe(4);
  expect(text[more]).toBe("▐     … more in the changelog");
  expect(rows[note]).toContain(theme.fg("muted", text[note].slice(6)));
  expect(text.join("\n")).not.toContain("Never visible.");
});

it("shows a short note without a cut marker", () => {
  const { activate, show, render } = fixture(pi, pt);
  activate();
  show({ ...release, note: "  A short release note.  " });
  expect(plain(render())).toContain("▐     A short release note.");
  expect(plain(render()).join("\n")).not.toContain("more in the changelog");
});

it.each([false, true])("keeps pi's changelog URL at both widths with OSC 8 support %s", hyperlinks => {
  pt.setCapabilities({ images: null, trueColor: true, hyperlinks });
  const { activate, show, render } = fixture(pi, pt);
  activate();
  show();
  for (const width of [40, 80]) {
    const rows = render(width);
    expect(plain(rows).some(row => /^▐ +Changelog:/u.test(row))).toBe(true);
    expect(plain(rows).join("\n")).toContain(url);
    expect(pt.getOsc8LinkAtColumn(rows.find(row => pt.stripTerminalSequences(row).includes(url))!,
      plain(rows).find(row => row.includes(url))!.indexOf(url))).toBe(hyperlinks ? url : undefined);
  }
});
