type LookValue = string | boolean | number;
export interface ProvisionLook {
  readonly theme?: { readonly name: string; readonly files?: Readonly<Record<string, string>> };
  readonly noSettings?: true;
  readonly ui?: Readonly<Record<string, LookValue>>;
}
export type LookWrite = { kind: "theme-setting"; name: string } | { kind: "theme-file"; name: string; file: string }
  | { kind: "ui"; values: Readonly<Record<string, LookValue>> };

export const LOOK_THEME_MAX_BYTES: number = 256 * 1024;
export const lookRefusals = {
  "invalid-look-name": "the theme name is not allowed",
  "invalid-look-theme-file": "the file must be at most 256 KiB and contain a JSON object with the matching name",
  "invalid-look-target-json": "the destination file is not a JSON object",
  "unsafe-look-target": "the destination path, file type, ownership or permissions are unsafe",
} as const;

export function isLookObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function validLookThemeName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) && value !== "system";
}
export function validLookThemeSetting(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const names = value.split("/");
  return names.length <= 2 && names.every(validLookThemeName);
}
export function builtInLookTheme(name: string): boolean { return name === "dark" || name === "light"; }
export function validLookThemeFile(name: string, value: unknown): value is string {
  if (builtInLookTheme(name) || typeof value !== "string" || Buffer.byteLength(value) > LOOK_THEME_MAX_BYTES) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return isLookObject(parsed) && Object.hasOwn(parsed, "name") && parsed.name === name;
  } catch { return false; }
}
function isLookValue(value: unknown): value is LookValue {
  return typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) ||
    typeof value === "string" && value.length <= 128 && [...value].length <= 64;
}
export function filterLookUi(value: Record<string, unknown>): Record<string, LookValue> {
  // Consenting to a look does not depend on the order of its config keys.
  const pairs: [string, LookValue][] = [];
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (key.startsWith("ui.") && isLookValue(item)) pairs.push([key, item]);
  }
  return Object.fromEntries(pairs);
}
