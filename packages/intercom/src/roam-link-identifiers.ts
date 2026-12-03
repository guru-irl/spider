/// <reference lib="es2024.string" />
// Extensionless like broker/protocol.ts: roam test children load this source with a resolver that adds .ts.
import { hasIntercomInvisibleCharacters } from "./terminal-text";

// Keep the v0 bounds and add the link's Unicode safety rules.
export function identifier(value: unknown, limit = 256): value is string {
  return typeof value === "string" && value.isWellFormed() && value.length <= limit && value.trim().length > 0
    && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) && !hasIntercomInvisibleCharacters(value);
}
export function label(value: unknown): value is string {
  return identifier(value, 255) && value.trim() === value;
}
