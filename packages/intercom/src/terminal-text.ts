import { stripVTControlCharacters } from "node:util";

// Node's stripper handles common VT sequences but not the full CSI grammar or
// all OSC/DCS forms. Remove those first, including their 8-bit introducers.
const csi = /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g;
const osc = /(?:\x1b\]|\x9d)[^\x07\x1b\x90\x98\x9b-\x9f]*(?:\x07|\x1b\\|\x9c)/g;
const controlString = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x90\x98\x9b-\x9f]*(?:\x1b\\|\x9c)/g;

/** Remove invisible and bidi controls without changing whitespace or joiners. */
export function stripIntercomInvisibleCharacters(text: string): string {
  return text.replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, "");
}

/** Strip controls from display text before wrapping, truncating, or styling it. */
export function intercomTerminalText(text: string): string {
  const plain = text.replace(osc, "").replace(controlString, "").replace(csi, "");
  return stripIntercomInvisibleCharacters(stripVTControlCharacters(plain)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, "");
}
