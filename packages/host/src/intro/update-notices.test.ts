import * as pi from "@earendil-works/pi-coding-agent";
import * as pt from "@earendil-works/pi-tui";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getField } from "@spider/ui";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme.js";
import { testScratchPath } from "../__tests__/testutil.js";
import { controlConfig } from "../control.js";
import { registerIntro } from "./index.js";

type Pi = typeof pi;
type PiTui = typeof pt;
const theme = accentFixtureTheme();
const url = "https://pi.dev/changelog";
const release = { version: "1.7.0", note: "This text belongs in the changelog." };
const packages = ["name-a", "name-b"];
const methods = { release: "showNewVersionNotification", packages: "showPackageUpdateNotification" } as const;
const plain = (row: string) => pt.stripTerminalSequences(row).trimEnd();
type ShellOptions = { admitted?: () => boolean; off?: boolean; mode?: "rpc"; noHeader?: boolean;
  unknown?: keyof typeof methods; style?: "text" | "nerd" };

async function loadPi(build: "module" | "bundle"): Promise<{ pi: Pi; pt: PiTui }> {
  // Allow the same tests to exercise a second installed pi version without changing the lockfile.
  const alternate = process.env.SPIDER_TEST_PI_NODE_MODULES;
  const root = resolve(alternate ?? "node_modules", "@earendil-works");
  const importFile = (file: string) => import(/* @vite-ignore */ pathToFileURL(file).href);
  if (build === "module") return alternate ? {
    pi: await importFile(join(root, "pi-coding-agent/dist/index.js")),
    pt: await importFile(join(root, "pi-tui/dist/index.js")),
  } : { pi, pt };
  const chunks = join(root, "pi-coding-agent/dist/bundle/chunks");
  const name = readdirSync(chunks).find(file => /^virtual-modules-.*\.js$/.test(file))!;
  const { VIRTUAL_MODULES: modules } = await importFile(join(chunks, name));
  return { pi: modules["@earendil-works/pi-coding-agent"], pt: modules["@earendil-works/pi-tui"] };
}

const shutdowns: (() => unknown)[] = [];
afterEach(async () => { for (const stop of shutdowns.splice(0)) await stop(); });

async function fixture(build: "module" | "bundle", options: ShellOptions = {}) {
  const { pi: agent, pt: tui } = await loadPi(build);
  agent.initTheme("dark", false);
  tui.setCapabilities({ images: null, trueColor: true, hyperlinks: true });
  shutdowns.push(tui.resetCapabilitiesCache);
  const cwd = mkdtempSync(testScratchPath("update-row-"));
  execFileSync("git", ["init", "-q", cwd]);
  if (options.off) controlConfig("set", cwd, "ui.updateNotice", "off");
  const interactive = agent.InteractiveMode.prototype;
  type HeaderFactory = NonNullable<Parameters<pi.ExtensionUIContext["setHeader"]>[0]>;
  class Shell {
    chatContainer = new tui.Container();
    headerContainer = new tui.Container();
    builtInHeader = new tui.Text("Stock header");
    ui = { requestRender: vi.fn(), terminal: { reducedMotion: true } };
    declare [methods.release]: (input: typeof release) => void;
    declare [methods.packages]: (input: string[]) => void;
    createChangelogMarkdown(note: string, x: number, y: number, style: { color: (s: string) => string }) {
      return new tui.Markdown(note, x, y, agent.getMarkdownTheme(), style);
    }
  }
  for (const kind of ["release", "packages"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(interactive, methods[kind])!;
    const original = descriptor.value;
    Object.defineProperty(Shell.prototype, methods[kind], { ...descriptor,
      value: options.unknown === kind ? function (input: unknown) { original.call(this, input); } : original });
  }
  const mode = new Shell();
  mode.headerContainer.addChild(mode.builtInHeader);
  const shellSetHeader = Reflect.get(interactive, "setExtensionHeader");
  const setHeader = (factory?: HeaderFactory) => shellSetHeader.call(mode, factory);
  type Handler = (event: unknown, ctx: pi.ExtensionContext) => unknown;
  const handlers = new Map<string, Handler>();
  const api = { on: (name: string, fn: Handler) => handlers.set(name, fn) } as unknown as pi.ExtensionAPI;
  const ctx = { cwd, mode: options.mode ?? "tui", hasUI: !options.mode,
    sessionManager: agent.SessionManager.inMemory(cwd), getSystemPrompt: () => "Demo system prompt",
    ui: { theme, setHeader: options.noHeader ? undefined : setHeader },
  } as unknown as pi.ExtensionContext;
  const opt = { admitted: options.admitted ?? (() => true), interactiveMode: Shell, iconStyle: () => options.style ?? "nerd" as const };
  registerIntro(api, opt);
  const start = () => handlers.get("session_start")?.({ reason: "startup" }, ctx);
  const stop = () => handlers.get("session_shutdown")?.({ reason: "new" }, ctx);
  shutdowns.push(stop);
  return { mode, start, stop, setHeader,
    header: (width = 80) => mode.headerContainer.render(width),
    transcript: (width = 80) => mode.chatContainer.render(width),
    notify: () => { mode[methods.release](release); mode[methods.packages](packages); },
    capabilities: (hyperlinks: boolean) => tui.setCapabilities({ images: null, trueColor: true, hyperlinks }),
  };
}

describe.each(["module", "bundle"] as const)("pi %s", build => {
  it.each([40, 80, 100])("adds exactly two update rows below the resources band at %i columns", async width => {
    const f = await fixture(build);
    f.start();
    const before = f.header(width);
    const start = before.findIndex(row => plain(row).includes("Loaded resources"));
    expect(start).toBeGreaterThan(0);
    expect(plain(before[start + 1]!)).toMatch(/^▀+$/u);
    f.notify();
    const after = f.header(width);
    expect(after.every(row => pt.visibleWidth(row) <= width)).toBe(true);
    expect(after.slice(0, -2)).toEqual(before);
    const [versionRow, packageRow] = after.slice(-2);
    expect(plain(versionRow!)).toMatch(/^ +\uF0AA +update +pi 1\.7\.0\b/u);
    expect(plain(packageRow!)).toMatch(/^ +\uF0AA +update +2 (?:package updates|pkgs)/u);
    expect(versionRow).toMatch(/\x1b\[48;[^m]+m[^\x1b]*\uF0AA +update/u);
    expect(plain(versionRow!)).toContain("pi update");
    if (width >= 80) {
      expect(plain(versionRow!)).toContain("pi 1.7.0 available · pi update · changelog");
      const column = plain(versionRow!).indexOf("changelog");
      expect(pt.getOsc8LinkAtColumn(versionRow!, column)).toBe(url);
      expect(plain(packageRow!)).toContain("2 package updates: name-a, name-b · pi update --extensions");
    }
    expect(after.map(plain).join("\n")).not.toContain(release.note);
    expect(f.transcript()).toEqual([]);
  });

  it("keeps just the latest notice of each kind even when packages report first", async () => {
    const f = await fixture(build);
    f.start();
    f.mode[methods.packages](["old-package"]);
    f.mode[methods.release](release);
    f.mode[methods.packages](["new-package"]);
    f.mode[methods.release]({ ...release, version: "1.8.0" });
    const updates = f.header(100).map(plain).filter(row => row.includes("update"));
    expect(updates).toHaveLength(2);
    expect(updates[0]).toContain("1.8.0");
    expect(updates[1]).toContain("1 package update: new-package");
    expect(updates.join("\n")).not.toMatch(/1\.7\.0|old-package/u);
    expect(f.transcript()).toEqual([]);
  });

  it("suppresses both notices when the setting is off", async () => {
    const f = await fixture(build, { off: true });
    f.start();
    const before = f.header();
    f.notify();
    expect(f.header()).toEqual(before);
    expect(f.transcript()).toEqual([]);
  });

  it.each(["release", "packages"] as const)("leaves an unknown %s method stock without blocking the other notice", async unknown => {
    const f = await fixture(build, { unknown });
    f.start();
    f.notify();
    const updates = f.header(100).map(plain).filter(row => row.includes("update"));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain(unknown === "release" ? "2 package updates" : "1.7.0 available");
    const transcript = f.transcript().map(plain).join("\n");
    const stockTitle = unknown === "release" ? "Update Available" : "Package Updates Available";
    expect(transcript).toContain(stockTitle);
    expect(transcript).not.toContain(unknown === "release" ? "Package Updates Available" : "Update Available");
  });

  it("does not suppress an unknown method, even when off", async () => {
    const f = await fixture(build, { unknown: "packages", off: true });
    f.start();
    f.notify();
    const transcript = f.transcript().map(plain).join("\n");
    expect(transcript).toContain("Package Updates Available");
    expect(transcript).not.toContain("Update Available");
    expect(f.header().map(plain).join("\n")).not.toContain("pkg updates");
  });
});

it.each(["unadmitted", "revoked", "rpc", "no header", "replaced", "shutdown"])('leaves both notices stock when the intro is unavailable: %s', async why => {
  let admitted = why !== "unadmitted";
  const f = await fixture("module", { admitted: () => admitted, mode: why === "rpc" ? "rpc" : undefined, noHeader: why === "no header" });
  f.start();
  if (why === "revoked") admitted = false;
  if (why === "replaced") f.setHeader();
  if (why === "shutdown") await f.stop();
  const before = f.header();
  f.notify();
  expect(f.header()).toEqual(before);
  expect(f.transcript().map(plain).join("\n")).toMatch(/Update Available[\s\S]+Package Updates Available/u);
});

it("reflows the package summary, counts whole omitted names, and never wraps", async () => {
  const f = await fixture("module", { style: "text" });
  f.start();
  f.mode[methods.packages](["a", "界".repeat(60), "b", "c"]);
  const narrow = f.header(40).map(plain).at(-1);
  const wide = f.header(80).map(plain).at(-1);
  expect(narrow).toMatch(/^ +↑ +update +4 (?:package updates|pkgs): a, \+3 more/u);
  expect(wide).toMatch(/4 package updates: a, \+3 more · pi update --extensions$/u);
  expect(narrow).not.toContain("界");
  expect(wide).not.toContain("界");
});

it("keeps the changelog label without escape codes if the terminal disables hyperlinks", async () => {
  const f = await fixture("module");
  f.capabilities(false);
  pt.setCapabilities({ images: null, trueColor: true, hyperlinks: false });
  f.start();
  f.mode[methods.release](release);
  const row = f.header().at(-1)!;
  expect(plain(row)).toContain("changelog");
  expect(pt.getOsc8LinkAtColumn(row, plain(row).indexOf("changelog"))).toBeUndefined();
});

it("offers and accepts only intro and off, defaulting to intro", () => {
  const key = "ui.updateNotice";
  const cwd = mkdtempSync(testScratchPath("update-config-"));
  execFileSync("git", ["init", "-q", cwd]);
  expect(getField(key)).toMatchObject({ type: "enum", default: "intro", enum: ["intro", "off"] });
  expect(controlConfig("get", cwd, key)).toBe("intro");
  expect(() => controlConfig("set", cwd, key, "typo")).toThrow();
  controlConfig("set", cwd, key, "off");
  expect(controlConfig("get", cwd, key)).toBe("off");
});
