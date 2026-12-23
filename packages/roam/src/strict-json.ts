/** JSON.parse that refuses duplicate keys, a BOM and invalid UTF-8. */
export function strictFleetJson(bytes: Buffer): unknown {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new SyntaxError("BOM");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const result: unknown = JSON.parse(source);
  let i = 0;
  const space = () => { while (i < source.length && /[\t\n\r ]/.test(source[i])) i++; };
  const string = (): string => {
    const start = i++;
    while (i < source.length) {
      if (source[i] === "\\") { i += 2; continue; }
      if (source[i++] === '"') return JSON.parse(source.slice(start, i)) as string;
    }
    throw new SyntaxError("string");
  };
  const value = (): void => {
    space();
    if (source[i] === '"') { string(); return; }
    if (source[i] === "{") {
      i++; space(); const keys = new Set<string>();
      if (source[i] === "}") { i++; return; }
      while (true) {
        space(); const key = string();
        if (keys.has(key)) throw new SyntaxError("duplicate key");
        keys.add(key); space(); i++; value(); space();
        if (source[i++] === "}") return;
      }
    }
    if (source[i] === "[") {
      i++; space(); if (source[i] === "]") { i++; return; }
      while (true) { value(); space(); if (source[i++] === "]") return; }
    }
    while (i < source.length && !/[\t\n\r ,\]}]/.test(source[i])) i++;
  };
  value();
  return result;
}
