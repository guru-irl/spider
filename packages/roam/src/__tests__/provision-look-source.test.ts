import { expect, it, onTestFinished } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { readProvisionLook } from "../provision-look";

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("roam-look")), "look-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const agentRoot = join(root, "agent"), globalRoot = join(root, "global"), themes = join(agentRoot, "themes");
  mkdirSync(themes, { recursive: true, mode: 0o700 });
  mkdirSync(globalRoot, { mode: 0o700 });
  const settings = (text: string) => writeFileSync(join(agentRoot, "settings.json"), text, { mode: 0o600 });
  const config = (text: string) => writeFileSync(join(globalRoot, "config.json"), text, { mode: 0o600 });
  const theme = (name: string, text: string) => writeFileSync(join(themes, `${name}.json`), text, { mode: 0o600 });
  const read = () => readProvisionLook({ agentRoot, globalRoot, maximum: 1024 * 1024 });
  return { root, settings, config, theme, themes, read };
}

it("selects the theme and short scalar ui entries without taking other configuration", () => {
  const f = fixture(), name = "sample-1.glass_dark", file = '{"name":"sample-1.glass_dark", "colors":{}}\n';
  f.settings(String.raw`{"other":{"theme":"ignored","items":[{"text":"escaped \\"},false,null]},"th\u0065me":"sample-1.glass_dark"}`);
  f.config(`{"ui":"not-a-prefix","ui.icons":"nerd","ui.spiderGlyphs":true,"ui.scale":1.25,"ui.wide":"${"x".repeat(65)}",`
    + `"ui.label":"${"✦".repeat(64)}","ui.nested":{"ui.icons":"ignored"},"ui.null":null,"ui.array":[true],"ui.unbounded":1e309,"defaultModel":"local"}`);
  f.theme(name, file);
  expect(f.read()).toEqual({ look: { theme: { name, files: { [name]: file } }, ui: { "ui.icons": "nerd", "ui.spiderGlyphs": true, "ui.scale": 1.25, "ui.label": "✦".repeat(64) } }, warnings: [] });
});

it.each(["system", "with space", "light/system", "light//dark", "light/dark/third", "/dark", "light/", "n".repeat(65), "line\n", 1, null])("warns and omits the invalid theme name %j", theme => {
  const f = fixture();
  f.settings(JSON.stringify({ theme }));
  f.config('{"ui.icons":"nerd"}');
  expect(f.read()).toEqual({ look: { ui: { "ui.icons": "nerd" } }, warnings: [expect.stringMatching(/theme name/i)] });
});

it.each([
  ["symlink", /regular file/i],
  ["oversized", /256 KiB/i],
  ["different name", /matching name/i],
  ["invalid object", /matching name/i],
] as const)("omits the theme when the theme file is %s", (condition, warning) => {
  const f = fixture();
  f.settings('{"theme":"custom"}');
  if (condition === "symlink") {
    const other = join(f.root, "other.json");
    writeFileSync(other, '{"name":"custom"}', { mode: 0o600 });
    symlinkSync(other, join(f.themes, "custom.json"));
  } else {
    f.theme("custom", condition === "oversized" ? JSON.stringify({ name: "custom", extra: "a".repeat(256 * 1024) })
      : condition === "different name" ? '{"name":"other"}' : '[]');
  }
  expect(f.read()).toEqual({ look: {}, warnings: [expect.stringMatching(warning)] });
});

it.each(["dark", "light", "file-not-installed"])("carries the theme setting alone for %s", name => {
  const f = fixture();
  f.settings(JSON.stringify({ theme: name }));
  if (name !== "file-not-installed") f.theme(name, JSON.stringify({ name }));
  expect(f.read()).toMatchObject({ look: { theme: { name } } });
  expect(f.read().look.theme?.files).toBeUndefined();
  expect(f.read().warnings).toEqual(name === "file-not-installed" ? [expect.stringMatching(/same pi package/i)] : []);
});

it("sends no theme patch if the setting is absent", () => {
  const f = fixture();
  f.settings('{"nested":{"theme":"not-the-setting"}}');
  f.config('{"ui.spiderGlyphs":false}');
  expect(f.read()).toEqual({ look: { ui: { "ui.spiderGlyphs": false } }, warnings: [] });
});

it("does not carry values from invalid JSON even when selected keys appeared before the error", () => {
  const f = fixture();
  f.settings('{"theme":"dark","unrelated":[1,]}');
  f.config('{"ui.icons":"nerd","other":01}');
  expect(f.read()).toEqual({ look: {}, warnings: [expect.stringMatching(/settings\.json/), expect.stringMatching(/config\.json/)] });
});

it("projects selected keys across read boundaries and keeps the last duplicate property", () => {
  const f = fixture();
  f.settings(`{"unrelated":"${"🌑".repeat(9000)}","theme":"light","theme":"dark"}`);
  f.config('{"ui.icons":"nerd","ui.icons":{"nested":true},"ui.spiderGlyphs":true}');
  expect(f.read()).toEqual({ look: { theme: { name: "dark" }, ui: { "ui.spiderGlyphs": true } }, warnings: [] });
});


it("carries both files in a light/dark theme pair", () => {
  const f = fixture(), light = '{"name":"day"}', dark = '{"name":"night"}';
  f.settings('{"theme":"day/night"}');
  f.theme("day", light); f.theme("night", dark);
  expect(f.read()).toEqual({ look: { theme: { name: "day/night", files: { day: light, night: dark } } }, warnings: [] });
});

it.each(["file", "folder"])("does not carry a group-writable hub theme %s", kind => {
  const f = fixture();
  f.settings('{"theme":"custom"}'); f.theme("custom", '{"name":"custom"}');
  chmodSync(kind === "file" ? join(f.themes, "custom.json") : f.themes, 0o770);
  expect(f.read()).toEqual({ look: {}, warnings: [expect.stringMatching(/could not be read safely/)] });
});

it("calls an invalid themes folder unsafe", () => {
  const f = fixture();
  f.settings('{"theme":"custom"}');
  rmdirSync(f.themes); writeFileSync(f.themes, "not a folder", { mode: 0o600 });
  expect(f.read()).toEqual({ look: {}, warnings: [expect.stringMatching(/The themes folder is unsafe/)] });
});
