import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";
import { builtInLookTheme, filterLookUi, LOOK_THEME_MAX_BYTES, validLookThemeFile, validLookThemeSetting, type ProvisionLook } from "./look-values";

function ownedNonWritable(stat: Stats): boolean {
  return (typeof process.getuid !== "function" || stat.uid === process.getuid()) && (stat.mode & 0o022) === 0;
}

function readRegular<T>(path: string, maximum: number, read: (fd: number, size: number) => T, themeFile = false): T | undefined {
  const link = lstatSync(path, { throwIfNoEntry: false });
  if (!link) return undefined;
  if (!link.isFile()) throw new Error("not a regular file");
  if (themeFile && !ownedNonWritable(link)) throw new Error("unsafe theme file");
  if (link.size > maximum) throw new Error("too large");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== link.dev || stat.ino !== link.ino || stat.size !== link.size ||
        themeFile && (stat.ctimeMs !== link.ctimeMs || !ownedNonWritable(stat))) throw new Error("file changed");
    const value = read(fd, stat.size), after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error("file changed");
    return value;
  } finally { closeSync(fd); }
}

// Parse the top-level projection in chunks. Unselected values are checked for
// JSON syntax, but never collected into a string or materialized as objects.
function projectJson(fd: number, size: number, select: (key: string) => boolean, maxStringLength: number): Record<string, unknown> {
  const buffer = Buffer.alloc(Math.min(size, 16 * 1024));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let chunk = "", offset = 0, position = 0;
  const invalid = (): never => { throw new Error("invalid JSON object"); };
  function peek(): string {
    while (offset === chunk.length && position < size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
      if (!count) invalid();
      position += count;
      chunk = decoder.decode(buffer.subarray(0, count), { stream: position < size });
      offset = 0;
    }
    return chunk[offset] ?? "";
  }
  function take(): string { const char = peek(); if (!char) invalid(); offset++; return char; }
  function eat(char: string): boolean { if (peek() !== char) return false; offset++; return true; }
  function require(char: string): void { if (!eat(char)) invalid(); }
  function space(): void { while (/[ \t\r\n]/.test(peek())) offset++; }

  function string(limit = 0): string | undefined {
    require('"');
    let raw = limit ? '"' : undefined;
    const char = () => {
      const next = take();
      if (raw !== undefined) raw = raw.length === limit ? undefined : raw + next;
      return next;
    };
    for (;;) {
      const next = char();
      if (next === '"') return raw === undefined ? undefined : JSON.parse(raw);
      if (next < " ") invalid();
      if (next !== "\\") continue;
      const escape = char();
      if (escape === "u") {
        for (let i = 0; i < 4; i++) if (!/[0-9a-f]/i.test(char())) invalid();
      } else if (!'"\\/bfnrt'.includes(escape)) invalid();
    }
  }
  function number(keep: boolean): number | undefined {
    let raw = "";
    const char = () => { const next = take(); if (keep) raw += next; };
    const digits = () => {
      if (!/[0-9]/.test(peek())) invalid();
      do { char(); } while (/[0-9]/.test(peek()));
    };
    if (peek() === "-") char();
    if (peek() === "0") char(); else digits();
    if (peek() === ".") { char(); digits(); }
    if (/[eE]/.test(peek())) { char(); if (/[+-]/.test(peek())) char(); digits(); }
    return keep ? Number(raw) : undefined;
  }
  function value(keep: boolean): unknown {
    switch (peek()) {
      case '{': object(); return undefined;
      case '[':
        require('['); space();
        if (!eat(']')) {
          do { space(); value(false); space(); } while (eat(','));
          require(']');
        }
        return undefined;
      // An escaped supplementary character can occupy 12 JSON source characters.
      case '"': return string(keep ? maxStringLength * 12 + 2 : 0);
      case 't': for (const char of "true") require(char); return true;
      case 'f': for (const char of "false") require(char); return false;
      case 'n': for (const char of "null") require(char); return null;
      default: return number(keep);
    }
  }
  const projection: Record<string, unknown> = Object.create(null);
  function object(top = false): void {
    require('{'); space();
    if (eat('}')) return;
    do {
      space();
      const key = string(top ? Infinity : 0);
      space(); require(':'); space();
      const keep = key !== undefined && select(key), item = value(keep);
      if (keep) projection[key] = item;
      space();
    } while (eat(','));
    require('}');
  }
  try {
    space(); object(true); space();
    if (peek()) invalid();
    return projection;
  } finally { buffer.fill(0); }
}

function readThemeFile(fd: number, size: number): string {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, offset);
    if (!count) throw new Error("file changed");
    offset += count;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function readTheme(root: string, name: string, warnings: string[]): ProvisionLook["theme"] {
  const names = [...new Set(name.split("/"))].filter(part => !builtInLookTheme(part));
  if (!names.length) return { name };
  const themes = join(root, "themes");
  let directory: Stats | undefined;
  try {
    directory = lstatSync(themes, { throwIfNoEntry: false });
    if (directory && (!directory.isDirectory() || !ownedNonWritable(directory))) throw new Error("unsafe folder");
  } catch {
    warnings.push("Pi theme skipped: The themes folder is unsafe and could not be read safely.");
    return;
  }
  const files: [string, string][] = [], missing: string[] = [];
  for (const part of names) {
    try {
      const file = directory && readRegular(join(themes, `${part}.json`), LOOK_THEME_MAX_BYTES, readThemeFile, true);
      if (file === undefined) missing.push(part);
      else {
        if (!validLookThemeFile(part, file)) throw new Error("invalid theme JSON");
        files.push([part, file]);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      warnings.push(`Pi theme skipped: the theme file ${reason === "too large" ? "exceeds 256 KiB"
        : reason === "not a regular file" ? "is not a regular file"
          : reason === "invalid theme JSON" ? "must be a JSON object with the matching name" : "could not be read safely"}.`);
      return;
    }
  }
  if (directory) try {
    const current = lstatSync(themes);
    if (current.dev !== directory.dev || current.ino !== directory.ino || current.ctimeMs !== directory.ctimeMs) throw new Error("folder changed");
  } catch {
    warnings.push("Pi theme skipped: The themes folder is unsafe and could not be read safely.");
    return;
  }
  for (const part of missing) warnings.push(`No hub file for Pi theme ${part}. If it comes from a pi package, the box needs the same pi package.`);
  if (name.includes("/") && missing.length) warnings.push("The destination's Pi theme key will stay unchanged because not all theme files in the pair can be copied.");
  return { name, ...(files.length ? { files: Object.fromEntries(files) } : {}) };
}

export function readProvisionLook(input: { agentRoot: string; globalRoot: string; maximum: number; noSettings?: boolean }): { look: ProvisionLook; warnings: string[] } {
  const warnings: string[] = [];
  const project = (root: string, file: string, select: (key: string) => boolean, maxStringLength: number) => {
    try { return readRegular(join(root, file), input.maximum, (fd, size) => projectJson(fd, size, select, maxStringLength)); }
    catch { warnings.push(`Hub ${file} is unreadable, unsafe or not a JSON object. No look settings taken from it.`); }
  };
  const settings = project(input.agentRoot, "settings.json", key => key === "theme", 129);
  let theme: ProvisionLook["theme"];
  if (settings && Object.hasOwn(settings, "theme")) {
    const name = settings.theme;
    if (validLookThemeSetting(name)) theme = readTheme(input.agentRoot, name, warnings);
    else warnings.push("Pi theme skipped: invalid theme name. Use one name or a light/dark pair, each with 1 to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit. 'system' is not carried.");
  }
  const ui = filterLookUi(project(input.globalRoot, "config.json", key => key.startsWith("ui."), 64) ?? {});
  return { look: { ...(input.noSettings ? { noSettings: true } : {}), ...(theme ? { theme } : {}), ...(Object.keys(ui).length ? { ui } : {}) }, warnings };
}

/** A pair with a missing custom file cannot replace the destination's choice. */
export function carriesThemeSetting(look: ProvisionLook): boolean {
  const theme = look.theme;
  return !!theme && !look.noSettings && (!theme.name.includes("/") ||
    theme.name.split("/").every(name => builtInLookTheme(name) || Object.hasOwn(theme.files ?? {}, name)));
}

/** Bind the exact theme bytes and the canonical UI keys, not either full config file. */
export function provisionLookDigest(look: ProvisionLook): string {
  return createHash("sha256").update(JSON.stringify(look)).digest("hex");
}
