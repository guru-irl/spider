import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { builtInLookTheme, filterLookUi, LOOK_THEME_MAX_BYTES, validLookThemeFile, validLookThemeName, type ProvisionLook } from "./look-values";

function readRegular<T>(path: string, maximum: number, read: (fd: number, size: number) => T): T | undefined {
  const link = lstatSync(path, { throwIfNoEntry: false });
  if (!link) return undefined;
  if (!link.isFile()) throw new Error("not a regular file");
  if (link.size > maximum) throw new Error("too large");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== link.dev || stat.ino !== link.ino || stat.size !== link.size) throw new Error("file changed");
    const value = read(fd, stat.size), after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error("file changed");
    return value;
  } finally { closeSync(fd); }
}

// Parse the top-level projection in chunks. Unselected values are checked for
// JSON syntax, but never collected into a string or materialized as objects.
function projectJson(fd: number, size: number, select: (key: string) => boolean): Record<string, unknown> {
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
      case '"': return string(keep ? 64 * 12 + 2 : 0);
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

export function readProvisionLook(input: { agentRoot: string; globalRoot: string; maximum: number }): { look: ProvisionLook; warnings: string[] } {
  const warnings: string[] = [];
  const project = (root: string, file: string, select: (key: string) => boolean) => {
    try { return readRegular(join(root, file), input.maximum, (fd, size) => projectJson(fd, size, select)); }
    catch { warnings.push(`Hub ${file} is unreadable, unsafe or not a JSON object. No look settings taken from it.`); }
  };
  const settings = project(input.agentRoot, "settings.json", key => key === "theme");
  let theme: ProvisionLook["theme"];
  if (settings && Object.hasOwn(settings, "theme")) {
    const name = settings.theme;
    if (!validLookThemeName(name)) warnings.push("Pi theme skipped: invalid theme name. Use 1 to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit. 'system' is not carried.");
    else {
      theme = { name };
      if (!builtInLookTheme(name)) {
        const themes = join(input.agentRoot, "themes");
        try {
          const directory = lstatSync(themes, { throwIfNoEntry: false });
          if (directory && !directory.isDirectory()) throw new Error("not a regular file");
          const file = directory && readRegular(join(themes, `${name}.json`), LOOK_THEME_MAX_BYTES, (fd, size) => {
            const bytes = Buffer.alloc(size);
            let offset = 0;
            while (offset < size) {
              const count = readSync(fd, bytes, offset, size - offset, offset);
              if (!count) throw new Error("file changed");
              offset += count;
            }
            return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          });
          if (file !== undefined) {
            if (!validLookThemeFile(name, file)) throw new Error("invalid theme JSON");
            theme = { name, file };
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : "";
          warnings.push(`Carrying only the Pi theme setting. The theme file ${reason === "too large" ? "exceeds 256 KiB"
            : reason === "not a regular file" ? "is not a regular file"
              : reason === "invalid theme JSON" ? "must be a JSON object with the matching name" : "could not be read safely"}.`);
        }
      }
    }
  }
  const ui = filterLookUi(project(input.globalRoot, "config.json", key => key.startsWith("ui.")) ?? {});
  return { look: { ...(theme ? { theme } : {}), ...(Object.keys(ui).length ? { ui } : {}) }, warnings };
}

/** Bind the exact theme bytes and the canonical UI keys, not either full config file. */
export function provisionLookDigest(look?: ProvisionLook): string | undefined {
  return look?.theme || look?.ui ? createHash("sha256").update(JSON.stringify(look)).digest("hex") : undefined;
}
